const fs = require('fs/promises');
const fss = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');

const { excludedFiles } = require('../config/index');
const { combineRelativePath, isInsidePersonalRoot } = require('../utils/pathUtils');
const { createUnreachableTally } = require('../utils/unreachableEntries');
const bytePath = require('../utils/bytePath');
const { encodeName, displayName } = require('../utils/byteName');
const { compareNames } = require('../utils/naturalCompare');
const { getAccessInfo } = require('./accessManager');
const { createPermissionResolver } = require('./accessControlService');
const { getSettings } = require('./settingsService');

/**
 * What goes into an archive of a folder somebody may download.
 *
 * Handing the folder to the archiver whole took everything under it, including
 * what nobody browsing it can see: a personal root kept inside the volume, the
 * names a listing leaves out, and the paths an access rule hides. A download is
 * a read, so it gets exactly what a listing would show — the same excluded
 * names, the same personal root, and the same per-path access decision.
 *
 * The walk returns the entries rather than writing them, so the same list feeds
 * a zip streamed to the browser and a zip written next to the folder.
 */

/**
 * The whole access section, not the rules alone: whom a rule holds is decided
 * by the rule and by the setting above it together, and an archive that asked
 * with half of it would answer for the wrong caller — which is a hidden folder
 * inside a zip somebody downloaded.
 */
/** A readable name split for suffixing, so "a.tar.gz (1)" keeps its extension. */
const splitArchiveName = (readable) => {
  const at = readable.lastIndexOf('.');
  if (at <= 0) return { base: readable, extension: '' };
  return { base: readable.slice(0, at), extension: readable.slice(at) };
};

const readAccess = async () => {
  const settings = await getSettings();
  return settings?.access && typeof settings.access === 'object' ? settings.access : { rules: [] };
};

/**
 * Walk the given sources and list what an archive of them may hold.
 *
 * Each source is `{ absolutePath, logicalPath, entryName, stats }`, as the
 * caller resolved and authorized it. Returns the entries in archive order, how
 * many were left out, how many could not be read at all, and the bytes of the
 * files kept.
 *
 * `excluded` and `unreadable` are two different things and are never added up.
 * An excluded entry was left out on purpose — a hidden name, a personal root, a
 * path an access rule hides — and saying so would tell the caller what it is
 * not allowed to know. An unreadable one is a defect: the folder holds
 * something this archive does not, and whoever downloads it has to be told.
 */
const collectArchiveEntries = async (context, sources) => {
  const access = await readAccess();
  const rules = Array.isArray(access.rules) ? access.rules : [];
  const accessOptions = {
    permissionResolver: rules.length ? createPermissionResolver(access) : undefined,
    shareCache: new Map(),
    userVolumeCache: new Map(),
  };
  const entries = [];
  const unreachable = createUnreachableTally();
  let excluded = 0;
  let totalBytes = 0;

  const visible = async ({ absolutePath, logicalPath, name, guardPersonalRoot }) => {
    if (excludedFiles.includes(name)) return false;
    if (guardPersonalRoot && isInsidePersonalRoot(absolutePath)) return false;
    // With no rules, nothing below a readable folder is less readable than it:
    // every other decision was made once, for the source.
    if (!rules.length) return true;
    const info = await getAccessInfo(context, logicalPath, accessOptions);
    return Boolean(info?.canAccess && info.canRead);
  };

  const walk = async ({ absoluteDir, logicalDir, entryDir, guardPersonalRoot }) => {
    let children;
    try {
      // Read as bytes, so that a name the disk holds in bytes that do not
      // decode as UTF-8 goes into the archive like any other. Read as text it
      // came back with U+FFFD in it, the path built from that named nothing,
      // and the file was left out of the archive with a note saying so.
      children = await fs.readdir(absoluteDir, { withFileTypes: true, encoding: 'buffer' });
    } catch (error) {
      // The folder itself cannot be opened: everything under it is missing from
      // the archive, so it counts as one entry nobody could read rather than as
      // nothing at all.
      unreachable.noteOrThrow(absoluteDir, error);
      return;
    }
    /**
     * What this entry is called inside the archive.
     *
     * A zip holds names as text, so a name that does not decode goes in as it
     * reads, U+FFFD and all — unpleasant to look at and still the file, which
     * is what somebody opening the archive is after. Two such names in one
     * folder can read the same, though, and two entries of one name in a zip is
     * one file silently overwriting the other on the way out. So the second one
     * takes "name (1)", the same way everything else in this application
     * answers a name already taken.
     */
    const takenHere = new Set();
    const archiveNameFor = (bytes) => {
      const readable = displayName(bytes);
      if (!takenHere.has(readable)) {
        takenHere.add(readable);
        return readable;
      }
      const { base, extension } = splitArchiveName(readable);
      for (let attempt = 1; ; attempt += 1) {
        const candidate = `${base} (${attempt})${extension}`;
        if (!takenHere.has(candidate)) {
          takenHere.add(candidate);
          return candidate;
        }
      }
    };

    children.sort((a, b) => compareNames(displayName(a.name), displayName(b.name)));
    for (const child of children) {
      const childName = encodeName(child.name);
      const absolutePath = bytePath.join(absoluteDir, child.name);
      const logicalPath = combineRelativePath(logicalDir, childName);
      const name = `${entryDir}/${archiveNameFor(child.name)}`;

      if (
        !(await visible({
          absolutePath,
          logicalPath,
          name: displayName(child.name),
          guardPersonalRoot,
        }))
      ) {
        excluded += 1;
        continue;
      }

      let stats;
      try {
        stats = await fs.lstat(absolutePath);
      } catch (error) {
        // A name that leads nowhere, which is what an undecodable one does.
        // One of them used to answer 500 for the whole download.
        unreachable.noteOrThrow(absolutePath, error);
        continue;
      }
      if (stats.isSymbolicLink()) {
        // Kept as the link it is, never followed: its target is text, not content.

        entries.push({ type: 'symlink', name, target: await fs.readlink(absolutePath) });
      } else if (stats.isDirectory()) {
        entries.push({ type: 'directory', name });

        await walk({
          absoluteDir: absolutePath,
          logicalDir: logicalPath,
          entryDir: name,
          guardPersonalRoot,
        });
      } else if (stats.isFile()) {
        entries.push({ type: 'file', name, absolutePath, stats });
        totalBytes += stats.size;
      }
    }
  };

  for (const source of sources) {
    const entryName = String(source.entryName || path.basename(source.absolutePath)).replace(
      /^\/+|\/+$/g,
      ''
    );
    if (source.stats.isDirectory()) {
      entries.push({ type: 'directory', name: entryName });
      // A folder that is itself inside the personal root was reached through the
      // personal space, or a share of it, which already decided whose it is.

      await walk({
        absoluteDir: source.absolutePath,
        logicalDir: source.logicalPath,
        entryDir: entryName,
        guardPersonalRoot: !isInsidePersonalRoot(source.absolutePath),
      });
    } else {
      entries.push({
        type: 'file',
        name: entryName,
        absolutePath: source.absolutePath,
        stats: source.stats,
      });
      totalBytes += source.stats.size;
    }
  }

  return {
    entries,
    excluded,
    totalBytes,
    unreadable: unreachable.count,
    unreadableSample: unreachable.sample,
  };
};

/** Queue the entries on an archiver instance. */
const appendEntries = (archive, entries) => {
  for (const entry of entries) {
    if (entry.type === 'directory') {
      archive.append(null, { name: `${entry.name}/`, type: 'directory' });
    } else if (entry.type === 'symlink') {
      archive.symlink(entry.name, entry.target);
    } else {
      archive.file(entry.absolutePath, { name: entry.name, stats: entry.stats });
    }
  }
};

const NOTICE_BASE_NAME = 'UNREADABLE-ENTRIES';

/**
 * The note an archive carries when it is not the whole folder, or null when it
 * is.
 *
 * It goes inside the archive because that is the only channel every way of
 * downloading one has. The zip of a folder is taken by submitting a form, which
 * is a navigation: nothing in the page sees the response, so a header or a
 * JSON field would reach no one. Whoever opens the archive — today, or in a
 * year looking for a file that was supposed to be in it — reads the note.
 *
 * The name is the first one nothing in the archive already answers to, so a
 * folder that happens to hold a file of that name does not end up with two
 * entries spelled the same.
 */
const unreadableNotice = ({ unreadable, unreadableSample = [], entries = [] }) => {
  if (!unreadable) return null;

  const taken = new Set(entries.map((entry) => entry.name));
  let name = `${NOTICE_BASE_NAME}.txt`;
  for (let attempt = 1; taken.has(name); attempt += 1) {
    name = `${NOTICE_BASE_NAME} (${attempt}).txt`;
  }

  const lines = [
    `${unreadable} ${unreadable === 1 ? 'entry' : 'entries'} could not be read and ` +
      `${unreadable === 1 ? 'is' : 'are'} missing from this archive.`,
    '',
    'Their names are stored on the volume in bytes that are not valid UTF-8 —',
    'usually a name written by Windows — so the server cannot open them by name.',
    'Renaming them on the volume makes them readable again; on Linux,',
    '`convmv -f cp1252 -t utf8 -r <folder>` does it.',
  ];
  if (unreadableSample.length) {
    lines.push(
      '',
      unreadableSample.length < unreadable
        ? `The first ${unreadableSample.length}, as the server read them:`
        : 'As the server read them:',
      ...unreadableSample.map((entry) => `  ${entry}`)
    );
  }

  return { name, body: `${lines.join('\n')}\n` };
};

/** Put the note inside the archive, when there is one to put. */
const appendUnreadableNotice = (archive, collected) => {
  const notice = unreadableNotice(collected);
  if (notice) archive.append(notice.body, { name: notice.name });
  return notice;
};

/**
 * Write the entries to a zip file on disk, streamed, reporting progress through
 * `onPercent(0-100)` and stopping when `signal` aborts.
 */
const writeZipFile = (
  entries,
  destinationPath,
  { totalBytes = 0, onPercent, signal, unreadable = 0, unreadableSample = [] } = {}
) =>
  new Promise((resolve, reject) => {
    const cancelled = () => {
      const error = new Error('Operation cancelled.');
      error.code = 'OPERATION_CANCELLED';
      return error;
    };
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }

    const output = fss.createWriteStream(destinationPath);
    const archive = new ZipArchive({ zlib: { level: 1 } });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      archive.abort();
      output.destroy();
      finish(cancelled());
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    archive.on('progress', (progress) => {
      if (totalBytes > 0 && typeof onPercent === 'function') {
        onPercent(Math.min(100, Math.round((progress.fs.processedBytes / totalBytes) * 100)));
      }
    });
    archive.on('warning', (warning) => finish(warning));
    archive.on('error', (error) => {
      output.destroy();
      finish(error);
    });
    output.on('error', finish);
    output.on('close', () => finish());

    archive.pipe(output);
    appendEntries(archive, entries);
    appendUnreadableNotice(archive, { unreadable, unreadableSample, entries });
    archive.finalize().catch(finish);
  });

module.exports = {
  collectArchiveEntries,
  appendEntries,
  appendUnreadableNotice,
  unreadableNotice,
  writeZipFile,
};
