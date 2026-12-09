const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const { spawn } = require('child_process');
const readline = require('readline');

const { normalizeRelativePath } = require('../utils/pathUtils');
const { pathExists } = require('../utils/fsUtils');
const { compareNames } = require('../utils/naturalCompare');
const { excludedFiles, hiddenFiles, search: searchConfig } = require('../config/index');
const { resolvePathWithAccess, getAccessInfo } = require('../services/accessManager');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError, NotFoundError, ForbiddenError } = require('../errors/AppError');
const { createPermissionResolver } = require('../services/accessControlService');
const {
  findDocumentTextMatch,
  findPlainTextMatch,
  isSearchableDocument,
  SEARCHABLE_EXTENSIONS: DOCUMENT_EXTENSIONS,
} = require('../services/documentText');
const searchIndexStore = require('../services/searchIndexStore');
const { collectResults, buildPage } = require('../services/searchCollector');
const { parseSearchTerm } = require('../services/searchTerm');
const { ripgrepIgnoreGlobs, isIgnoredDirectory } = require('../services/searchIgnore');
const { whenClientDisconnects } = require('../utils/clientDisconnect');
const searchIndexExclusions = require('../services/searchIndexExclusions');
const { getIndexDb } = require('../services/indexDb');
const { indexViewFor } = require('../services/searchIndexView');
const logger = require('../utils/logger');
const { getSettings, getUserSettings } = require('../services/settingsService');

const router = express.Router();

// Constants
const DEFAULT_LIMIT = 100;
const MIN_TERM_LENGTH = 3;
const MAX_LIMIT = 500;
// Filenames lead — they are what someone looking for a file expects first —
// but they cannot take the whole page from what is inside the documents.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * The size bound for the JavaScript scan, which runs when ripgrep does not.
 *
 * The ripgrep path bounds the same thing in `streamDocumentMatches`, from the
 * same setting. One engine runs per request, so this is the single enforcement
 * on this path rather than a second copy of that one.
 */
const CONTENT_FALLBACK_MAX_SIZE =
  searchConfig?.maxFileSizeBytes > 0 ? searchConfig.maxFileSizeBytes : 5 * 1024 * 1024;

// Cache ripgrep availability (Optimization #4)
let ripgrepAvailable = null;

// Utilities
const toLimit = (value, def = DEFAULT_LIMIT) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : def;
};

const isDirectory = async (p) => {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
};

// Cached ripgrep check (Optimization #4)
const hasRipgrep = async () => {
  if (ripgrepAvailable !== null) return ripgrepAvailable;

  ripgrepAvailable = await new Promise((resolve) => {
    const child = spawn('rg', ['--version']);
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });

  return ripgrepAvailable;
};

// Search implementations
/**
 * Arguments for a content search.
 *
 * Exported so the `--` separator can be tested without ripgrep on the machine:
 * the route falls back to a JavaScript scan when ripgrep is missing, so an
 * end-to-end test passes there while never exercising this at all.
 */
const buildContentSearchArgs = (term, globArgs = [], maxFileSize = null) => {
  const args = [
    '--json', // Use JSON output for faster parsing (Optimization #2)
    '-n',
    '-H',
    '--hidden',
    '--no-messages',
    '--smart-case',
    '-F',
    '-m',
    '1',
    ...globArgs,
    // Everything after `--` is positional. Without it a search term starting
    // with `-` is parsed as a ripgrep flag, and options such as `--pre=<cmd>`
    // run that command against every scanned file.
    '--',
    term,
    '.',
  ];

  // Spawn arguments are strings; passing the number through and letting the
  // conversion happen somewhere else is how a value stops being checkable.
  if (maxFileSize) args.unshift('--max-filesize', String(maxFileSize));
  return args;
};

/**
 * Everything ripgrep is given for a content search, composed in one place.
 *
 * Exported so the wiring can be tested where ripgrep is not installed — which
 * is where this went wrong: the raw `SEARCH_MAX_FILESIZE` was handed over
 * instead of the parsed byte count, ripgrep refused the flag, and nothing
 * anywhere ran the code that would have shown it.
 */
const contentSearchArgs = (term, includeHiddenFiles = false, relBasePath = '') =>
  buildContentSearchArgs(
    term,
    buildRipgrepArgs(includeHiddenFiles, relBasePath),
    searchConfig?.maxFileSizeBytes
  );

const buildRipgrepArgs = (includeHiddenFiles = false, relBasePath = '') => [
  // A folder excluded from search is excluded from all of it, and not only
  // from the index: walking the Docker overlay by name is what made every
  // filename search run out its budget.
  //
  // That list is the only one. Four names were hard-coded beside it — `.git`,
  // `node_modules`, `dist`, `build` — which made a folder somebody called
  // `build` unsearchable on a file server (#11). Nothing here decides what is
  // not worth finding.
  ...ripgrepIgnoreGlobs(relBasePath, excludedSearchPaths()),
  ...(includeHiddenFiles ? [] : hiddenFiles.ripgrepGlobExcludes.flatMap((glob) => ['-g', glob])),
];

/**
 * Reading the list every time rather than once: an administrator changing it
 * in Settings expects the next search to obey, not the next restart.
 */
const excludedSearchPaths = () => {
  try {
    return searchIndexExclusions.effectivePaths();
  } catch {
    return [];
  }
};

/**
 * Whether a path lies in a folder the administrator excluded from search,
 * below where the search started — standing inside an excluded folder and
 * searching there is asking to look, as `ripgrepIgnoreGlobs` says.
 */
const isUnderExcludedFolder = (rel, relBasePath = '') => {
  const base = relBasePath ? `${relBasePath}/` : '';
  return excludedSearchPaths().some(
    (excluded) =>
      excluded &&
      excluded.startsWith(base) &&
      excluded !== relBasePath &&
      rel.startsWith(`${excluded}/`)
  );
};

const normalizePath = (p, relBasePath) => {
  const normalized = p.replace(/\\/g, '/');
  return relBasePath ? path.posix.join(relBasePath, normalized) : normalized;
};

/**
 * Whether a name is one this search never returns.
 *
 * Only the two that are this application's own business: the files it keeps
 * for itself, and hidden ones when the reader has not asked for them. It used
 * to carry `.git`, `node_modules`, `dist` and `build` as well — an editor's
 * habits in a file server, where those are ordinary folder names somebody may
 * have put a year of work in. A folder called `build` was unsearchable, by
 * name and by content, with nothing in the answer to say so (#11).
 *
 * What a folder is worth finding is not ours to decide from here. The
 * administrator's exclusion list is where that is said, it is visible in
 * Settings, and it already applies to filenames as well as to content.
 */
const shouldIgnore = (name, includeHiddenFiles = false) =>
  excludedFiles.includes(name) || (!includeHiddenFiles && hiddenFiles.isHiddenName(name));

/**
 * Whether a path, taken from where the search started, runs through a folder
 * this search never enters.
 *
 * The walk does not go into those folders at all. ripgrep and the index do,
 * and every path either of them hands back has to be asked. The last segment
 * is the entry itself, which `shouldInclude` already judges by its name.
 */
const passesThroughIgnoredFolder = (relFromBase, includeHiddenFiles = false) => {
  const parts = relFromBase.split('/');
  parts.pop();
  return parts.some((part) => part && shouldIgnore(part, includeHiddenFiles));
};

/**
 * The folders on the way to a file that answer the term themselves.
 *
 * Only the folders below where the search started: the base and whatever is
 * above it are where the reader already is, and a search inside `Docs/2026`
 * for `docs` offered `Docs` back. And it stops at the first folder the search
 * does not enter, rather than stepping over its name — stepping over
 * `_users` turned `_users/bob` into a folder called `bob` at the root, which
 * does not exist and named somebody's private folder.
 */
const extractDirMatches = (relFromBase, relBasePath, matcher, includeHiddenFiles = false) => {
  const dirs = new Set();
  const dirPath = path.posix.dirname(relFromBase);

  if (dirPath && dirPath !== '.') {
    let acc = relBasePath || '';

    for (const part of dirPath.split('/')) {
      if (!part) continue;
      if (shouldIgnore(part, includeHiddenFiles)) break;
      acc = acc ? `${acc}/${part}` : part;
      if (matcher.matchesName(part)) dirs.add(acc);
    }
  }

  return dirs;
};

const formatResult = (rel, kind, line, lineNumber) => {
  const parent = path.posix.dirname(rel);
  const item = {
    name: path.posix.basename(rel),
    path: parent === '.' ? '' : parent,
    kind,
  };

  if (line != null) {
    item.matchLine = line;
    if (Number.isFinite(lineNumber)) item.matchLineNumber = lineNumber;
  }

  return item;
};

// Helper to safely parse JSON lines (Optimization #2)
const parseJsonLine = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

// Optimized: Stream file list results (Optimization #1 & #3)
async function* streamFileListMatches(
  baseAbsPath,
  relBasePath,
  matcher,
  seenPaths,
  dirSet,
  shouldInclude,
  includeHiddenFiles = false
) {
  const globArgs = buildRipgrepArgs(includeHiddenFiles, relBasePath);
  const fileListProcess = spawn('rg', ['--files', '--hidden', '--no-messages', ...globArgs], {
    cwd: baseAbsPath,
  });

  const rl = readline.createInterface({
    input: fileListProcess.stdout,
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!includeHiddenFiles && hiddenFiles.isHiddenPath(trimmed)) continue;

      const fromBase = trimmed.replace(/\\/g, '/');
      const fullRel = normalizePath(trimmed, relBasePath);

      // Extract and yield directory matches immediately
      for (const dirPath of extractDirMatches(fromBase, relBasePath, matcher, includeHiddenFiles)) {
        if (!dirSet.has(dirPath) && !seenPaths.has(dirPath)) {
          dirSet.add(dirPath);
          seenPaths.add(dirPath);
          if (await shouldInclude(dirPath)) {
            yield formatResult(dirPath, 'dir');
          }
        }
      }

      // Check filename match and yield immediately
      if (passesThroughIgnoredFolder(fromBase, includeHiddenFiles)) continue;
      if (matcher.matchesRelativePath(fullRel) && !seenPaths.has(fullRel)) {
        seenPaths.add(fullRel);
        if (await shouldInclude(fullRel)) {
          yield formatResult(fullRel, 'file');
        }
      }
    }
  } finally {
    rl.close();
    fileListProcess.kill('SIGTERM');
  }
}

/**
 * The folder in front of the reader, read from the storage.
 *
 * The catalogue is as fresh as the last pass, and a file somebody dropped on a
 * share a minute ago is not in it yet. It is also, almost always, in the
 * folder they are looking at — so that one directory is read directly, which
 * is a single round trip even over SMB, and the rest comes from the
 * catalogue. Without this, searching for what you just put down would answer
 * nothing until the next reconcile.
 */
async function* streamShallowNameMatches(
  baseAbsPath,
  relBasePath,
  matcher,
  seenPaths,
  shouldInclude,
  includeHiddenFiles
) {
  let entries;
  try {
    entries = await fs.readdir(baseAbsPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (shouldIgnore(entry.name, includeHiddenFiles)) continue;

    const rel = relBasePath ? `${relBasePath}/${entry.name}` : entry.name;
    // Asked the way the walk asks it: a folder answers for its own name, a
    // file for its path, which is the difference a pattern spanning folders
    // depends on.
    const isDirectory = entry.isDirectory();
    if (!(isDirectory ? matcher.matchesName(entry.name) : matcher.matchesRelativePath(rel))) {
      continue;
    }

    if (seenPaths.has(rel)) continue;
    seenPaths.add(rel);
    if (await shouldInclude(rel)) {
      yield formatResult(rel, isDirectory ? 'dir' : 'file');
    }
  }
}

/**
 * Names, from the catalogue instead of from a walk.
 *
 * This is the half of search the index never answered. Content stopped being
 * read from the storage the day the index arrived; names went on enumerating
 * the whole tree on every keystroke, which is free on a local disk and is the
 * entire cost on a network share — one round trip per directory, a budget
 * spent before the answer.
 *
 * Two queries rather than one, because a folder called `build` is a match for
 * `build` while nothing inside it is, and the rows for its files would narrow
 * it away.
 *
 * Neither loop keeps the statement open across a permission check: the rows
 * are read to the end first, bounded by what a page could possibly need, and
 * only then handed out. Holding a read open across an await is how a scan
 * keeps a checkpoint waiting.
 */
/**
 * Whether a row the catalogue offers is still a file on the disk.
 *
 * The catalogue is what the last pass saw. A file deleted outside the
 * application — or moved, or on a volume that has gone — is still in it until
 * the next one, and a search result that opens nothing is worse than a search
 * that missed something. Asked only of what is about to be handed out, which
 * is at most a page of results: the cost an index exists to avoid is walking
 * the tree, not confirming the handful of rows that survived it.
 */
const stillThere = async (baseAbsPath, relBasePath, rel) => {
  const inside =
    relBasePath && rel.startsWith(`${relBasePath}/`) ? rel.slice(relBasePath.length + 1) : rel;
  return fs.lstat(path.join(baseAbsPath, inside)).then(
    () => true,
    () => false
  );
};

async function* streamIndexNameMatches(
  baseAbsPath,
  relBasePath,
  matcher,
  seenPaths,
  dirSet,
  shouldInclude,
  includeHiddenFiles,
  limit,
  view
) {
  yield* streamShallowNameMatches(
    baseAbsPath,
    relBasePath,
    matcher,
    seenPaths,
    shouldInclude,
    includeHiddenFiles
  );

  let db;
  try {
    db = await getIndexDb();
  } catch (error) {
    logger.debug({ err: error }, 'Name catalogue unavailable; nothing more to add');
    return;
  }

  // Over-fetch, as the content side does: the catalogue does not know who may
  // read what, so permissions take some of this away afterwards.
  const ceiling = Math.max(limit * 3, 50);
  const literal = matcher.literal || '';

  // Folders have rows of their own, so this is the same question as the one
  // below rather than an inference from the paths of the files inside them —
  // which is what made a folder nobody had filled yet impossible to find.
  //
  // Asked about the folder where it sits in the volume, and answered in the
  // reader's words: see `searchIndexView`.
  const folders = [];
  for (const row of searchIndexStore.iterateNameCandidates(db, {
    base: view.base,
    literal,
    folders: true,
  })) {
    const rel = view.toLogical(row);
    if (!rel) continue;
    if (seenPaths.has(rel) || dirSet.has(rel)) continue;
    if (!matcher.matchesName(rel.slice(rel.lastIndexOf('/') + 1))) continue;
    if (shouldIgnore(rel.slice(rel.lastIndexOf('/') + 1), includeHiddenFiles)) continue;
    dirSet.add(rel);
    seenPaths.add(rel);
    folders.push(rel);
    if (folders.length >= ceiling) break;
  }
  for (const dirPath of folders) {
    if (!(await stillThere(baseAbsPath, relBasePath, dirPath))) continue;
    if (await shouldInclude(dirPath)) yield formatResult(dirPath, 'dir');
  }

  const files = [];
  for (const row of searchIndexStore.iterateNameCandidates(db, { base: view.base, literal })) {
    const rel = view.toLogical(row);
    if (!rel) continue;
    if (seenPaths.has(rel)) continue;
    if (!matcher.matchesRelativePath(rel)) continue;
    seenPaths.add(rel);
    files.push(rel);
    if (files.length >= ceiling) break;
  }
  for (const rel of files) {
    if (!(await stillThere(baseAbsPath, relBasePath, rel))) continue;
    if (await shouldInclude(rel)) yield formatResult(rel, 'file');
  }
}

// Optimized: Stream content matches with JSON output (Optimization #1 & #2)
async function* streamContentMatches(
  baseAbsPath,
  relBasePath,
  term,
  seenPaths,
  shouldInclude,
  includeHiddenFiles = false
) {
  const contentArgs = contentSearchArgs(term, includeHiddenFiles, relBasePath);

  // The parsed byte count, never the raw setting. `SEARCH_MAX_FILESIZE=5MB` —
  // the form our own README suggests — went to ripgrep verbatim, and ripgrep
  // only accepts `K`, `M` or `G`. It answered `invalid format for size '5MB'`,
  // exited, and searched nothing: content search returned no results at all
  // while filename search, a separate invocation without this flag, went on
  // working. With --no-messages set and stderr unread, it did it in silence.

  const contentProcess = spawn('rg', contentArgs, { cwd: baseAbsPath });

  // Whatever ripgrep has to say about how it was called. `--no-messages`
  // silences per-file errors, not usage ones, and nothing was reading this: a
  // refused flag looked exactly like a search that found nothing.
  let stderr = '';
  contentProcess.stderr?.on('data', (chunk) => {
    if (stderr.length < 2000) stderr += String(chunk);
  });
  contentProcess.on('close', (code) => {
    // 1 is ripgrep's "no matches", which is an answer rather than a failure.
    if (code !== null && code > 1) {
      logger.warn({ code, stderr: stderr.trim() }, 'Content search failed to run');
    }
  });

  const rl = readline.createInterface({
    input: contentProcess.stdout,
    crlfDelay: Infinity,
  });

  // The consumer stops as soon as it has enough results. Without this the
  // process would keep scanning the whole tree in the background.
  try {
    for await (const line of rl) {
      const data = parseJsonLine(line);
      if (!data || data.type !== 'match') continue;

      const filePath = data.data?.path?.text;
      if (!filePath) continue;
      // `rg` reports content-search paths as `./file`, unlike `rg --files`.
      // That prefix is not a hidden-file marker; checking it first made every
      // content match look hidden and in particular hid literal terms such as
      // `--pre=...` even though the arguments were safely protected by `--`.
      const normalizedFilePath = filePath.replace(/^(?:\.\/|\.\\)+/, '');
      if (!includeHiddenFiles && hiddenFiles.isHiddenPath(normalizedFilePath)) continue;
      if (passesThroughIgnoredFolder(normalizedFilePath.replace(/\\/g, '/'), includeHiddenFiles)) {
        continue;
      }

      const lineNum = data.data?.line_number;
      const lineText = data.data?.lines?.text;

      const rel = normalizePath(normalizedFilePath, relBasePath);
      if (seenPaths.has(rel)) continue;

      seenPaths.add(rel);
      if (await shouldInclude(rel)) {
        yield formatResult(rel, 'file', lineText, lineNum);
      }
    }
  } finally {
    rl.close();
    contentProcess.kill('SIGTERM');
  }
}

/**
 * Yield from several generators as their results arrive.
 *
 * The two passes used to be drained one after the other despite the comment
 * that said they ran in parallel, and the route stops at its result limit. So
 * a term that matched a hundred filenames spent the whole budget before the
 * content search had produced anything — and content matches, the ones people
 * come to a deep search for, never appeared at all. The content search did not
 * even start until the entire file listing had been walked.
 */
/**
 * Wrap a generator so that its exhaustion is observable.
 *
 * The merged stream hides which source produced what and, more to the point,
 * which one has finished — and "no content can arrive any more" is exactly the
 * fact the collector needs to stop waiting for a reserve that will never fill.
 */
const announceWhenDone = (generator, onDone) =>
  (async function* watched() {
    try {
      yield* generator;
    } finally {
      onDone();
    }
  })();

const resultIdentity = (item) =>
  item?.path ? `${item.path}/${item.name}` : String(item?.name ?? '');

async function* mergeResults(...generators) {
  const next = new Map();
  // The last word on whether a file has already been listed.
  //
  // Each pass carries a shared `seenPaths` and consults it, which stops it
  // doing work another pass has done — but it cannot stop a duplicate, because
  // the check and the claim are not adjacent. The document pass tests the path,
  // then stats the file, extracts its text and asks permission, and only then
  // records it: three awaits wide. The file-list pass claims a path on the line
  // after it tests one, so it fits inside that window, and a `.docx` whose name
  // and contents both match the term came back twice.
  //
  // It showed up as one CI run in some number, because losing the race needs a
  // machine slow enough to finish the walk while a document is being unzipped.
  // Moving the claim earlier in that pass would trade the duplicate for a
  // worse bug: a document that turns out not to match would have reserved a
  // path the name pass then skips, and the file would vanish from the results.
  //
  // Here there is no window. Everything converges on this loop, so a path that
  // has been emitted is known to have been emitted, whatever order the passes
  // finished in.
  const emitted = new Set();

  for (const generator of generators) {
    next.set(
      generator,
      generator.next().then((result) => ({ generator, result }))
    );
  }

  try {
    while (next.size > 0) {
      const { generator, result } = await Promise.race(next.values());
      if (result.done) {
        next.delete(generator);
        continue;
      }

      next.set(
        generator,
        generator.next().then((value) => ({ generator, result: value }))
      );

      const identity = resultIdentity(result.value);
      if (emitted.has(identity)) continue;
      emitted.add(identity);

      yield result.value;
    }
  } finally {
    // The consumer stops as soon as it has enough. Each generator closes its
    // own ripgrep process in its `finally`; this is what gets them there.
    for (const generator of next.keys()) {
      generator.return?.();
    }
  }
}

/** How many files are read at once for the lines under content results. */
const LINE_READERS = 4;

/**
 * How long those lines may be waited for: half the search's own budget, and
 * never more than two seconds. A line is a courtesy; the result is the answer.
 */
const lineBudgetMs = () => Math.min(2000, Math.floor((searchConfig?.timeoutMs ?? 5000) / 2));

const OUT_OF_TIME = Symbol('out of time');

/**
 * Matches the index already knows about.
 *
 * It stores terms and not text, so the line to show is read back from the
 * file. That was meant to be one read per result returned, and it was one read
 * per candidate, one after the other, for up to three pages of them — the
 * over-fetch is there for permissions, and every row of it was opened before
 * permissions were asked. A PDF is read whole and converted again for its
 * line. On a local disk a hundred of them took three seconds; on a network
 * share every search ran to the end of its budget (#11), while the index had
 * answered in milliseconds.
 *
 * So permissions come first, reading stops at what a page can show, a few
 * files are read at once, and past a deadline the rest are given without their
 * line: the index says they hold the term, which is what was asked, and the
 * page says so beside each one. A file whose line was read and does not hold
 * the term changed since it was indexed, and is left out as before. One whose
 * line was not read is as fresh as the index — as a name from the catalogue is.
 *
 * It covers whatever the view places in the volume — a share, a personal
 * folder or an assigned volume as much as the volume itself — and nothing it
 * cannot: the route reads the storage there instead.
 */
async function* streamIndexMatches(
  view,
  term,
  seenPaths,
  shouldInclude,
  limit,
  { lineBudget = lineBudgetMs(), readers = LINE_READERS } = {}
) {
  let rows;
  try {
    const db = await getIndexDb();
    // Over-fetch: permissions are applied after the query, since the index
    // does not know who may read what.
    rows = searchIndexStore.searchRanked(db, term, Math.max(limit * 3, 50), { base: view.base });
  } catch (error) {
    logger.debug({ err: error }, 'Search index query failed; falling back to reading as we go');
    return;
  }

  const needle = term.toLowerCase();
  const readLine = (absolutePath) =>
    (isSearchableDocument(absolutePath)
      ? findDocumentTextMatch(absolutePath, needle)
      : findPlainTextMatch(absolutePath, needle)
    ).catch(() => null);

  let timer = null;
  let expired = false;
  const outOfTime = new Promise((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(OUT_OF_TIME);
    }, lineBudget);
    timer.unref?.();
  });

  // Candidates in the order the index ranked them, each with its line being
  // read; results leave in that same order, whichever read finishes first.
  const reading = [];
  let nextRow = 0;
  let given = 0;

  const refill = async () => {
    while (reading.length < readers && nextRow < rows.length) {
      const { path: row, score } = rows[nextRow];
      nextRow += 1;
      const rel = view.toLogical(row);
      if (!rel || seenPaths.has(rel)) continue;
      // Asked before anything is opened: a file this reader may not see is
      // not worth reading across a network to find out what it says.
      if (!(await shouldInclude(rel))) continue;
      const line = expired
        ? Promise.resolve(OUT_OF_TIME)
        : Promise.race([readLine(view.toAbsolute(row)), outOfTime]);
      reading.push({ rel, score, line });
    }
  };

  try {
    while (given < limit) {
      await refill();
      if (reading.length === 0) return;
      const { rel, score, line } = reading.shift();
      const match = await line;
      // Found by its name in the meantime, and already given.
      if (seenPaths.has(rel)) continue;

      if (match === OUT_OF_TIME) {
        seenPaths.add(rel);
        given += 1;
        // `inContents` and the score are carried so the page can place it,
        // and dropped before it is sent.
        yield { ...formatResult(rel, 'file'), score, inContents: true };
        continue;
      }

      // The file changed since it was indexed and no longer says this. The
      // next pass will notice; this one simply does not offer it.
      if (!match?.lineNumber) continue;

      seenPaths.add(rel);
      given += 1;
      yield { ...formatResult(rel, 'file', match.line, match.lineNumber), score };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Matches inside documents whose text has to be extracted first.
 *
 * Office files are zip archives and PDFs are compressed streams, so ripgrep
 * reads both as binary and finds nothing in them however the search is
 * configured. Reading them costs an unzip or a `pdftotext` per document, so
 * this is bounded three ways: only these extensions, only files under the
 * configured size, and only so many documents per search.
 *
 * The extension check is an optimisation and not a rule: `findDocumentTextMatch`
 * tests it again and returns null, so deleting it here changes only the number
 * of files opened. The other two decide what is searched.
 */
const OFFICE_DOCUMENT_LIMIT = 500;

async function* streamDocumentMatches(
  baseAbsPath,
  relBasePath,
  term,
  seenPaths,
  shouldInclude,
  includeHiddenFiles = false
) {
  const needle = term.toLowerCase();
  const maxBytes = searchConfig?.maxFileSizeBytes > 0 ? searchConfig.maxFileSizeBytes : null;
  let examined = 0;

  let entries;
  try {
    entries = await fs.readdir(baseAbsPath, { withFileTypes: true, recursive: true });
  } catch (err) {
    logger.debug({ err }, 'Could not list documents for the content search');
    return;
  }

  for (const entry of entries) {
    if (examined >= OFFICE_DOCUMENT_LIMIT) return;
    if (!entry.isFile()) continue;

    const extension = path.extname(entry.name).slice(1).toLowerCase();
    if (!DOCUMENT_EXTENSIONS.includes(extension)) continue;

    const parent = path.relative(baseAbsPath, entry.parentPath || entry.path || baseAbsPath);
    const relFromBase = parent
      ? path.posix.join(parent.split(path.sep).join('/'), entry.name)
      : entry.name;
    if (!includeHiddenFiles && hiddenFiles.isHiddenPath(relFromBase)) continue;
    // A recursive listing enters every folder, including the ones the other
    // passes are kept out of — personal folders among them, and the folders
    // the administrator excluded from search.
    if (passesThroughIgnoredFolder(relFromBase, includeHiddenFiles)) continue;

    const rel = normalizePath(relFromBase, relBasePath);
    if (seenPaths.has(rel)) continue;
    if (isUnderExcludedFolder(rel, relBasePath)) continue;

    const absolutePath = path.join(baseAbsPath, relFromBase);
    // The same bound `generateFallbackResults` applies through
    // CONTENT_FALLBACK_MAX_SIZE. Not a duplicate: a request runs one content
    // engine or the other, never both, so each path enforces it once. Deleting
    // either looks harmless on a machine that does not take that path — which
    // is why the bound tests name their engine and run on both.
    if (maxBytes) {
      const stats = await fs.stat(absolutePath).catch(() => null);
      if (!stats || stats.size > maxBytes) continue;
    }

    examined += 1;
    const match = await findDocumentTextMatch(absolutePath, needle);
    if (!match) continue;

    seenPaths.add(rel);
    if (await shouldInclude(rel)) {
      yield formatResult(rel, 'file', match.line, match.lineNumber);
    }
  }
}

// Optimized ripgrep with parallel execution (Optimization #1, #2, #3)
async function* generateRipgrepResults(
  baseAbsPath,
  relBasePath,
  term,
  shouldInclude,
  deep = true,
  includeHiddenFiles = false,
  {
    useIndex = false,
    useNameIndex = false,
    indexView = null,
    limit = 100,
    onContentSources,
    onContentSourceDone,
  } = {}
) {
  const matcher = parseSearchTerm(term);
  const seenPaths = new Set();
  const dirSet = new Set();

  const names = () =>
    useNameIndex
      ? streamIndexNameMatches(
          baseAbsPath,
          relBasePath,
          matcher,
          seenPaths,
          dirSet,
          shouldInclude,
          includeHiddenFiles,
          limit,
          indexView
        )
      : streamFileListMatches(
          baseAbsPath,
          relBasePath,
          matcher,
          seenPaths,
          dirSet,
          shouldInclude,
          includeHiddenFiles
        );

  if (!deep) {
    // If no deep search, only run file list matches
    yield* names();
    return;
  }

  const fileListGen = names();
  // With an index in place the live content scan is not run at all: doing both
  // would be exactly the cost an index exists to remove.
  const contentGen = useIndex
    ? streamIndexMatches(indexView, term, seenPaths, shouldInclude, limit)
    : streamContentMatches(
        baseAbsPath,
        relBasePath,
        term,
        seenPaths,
        shouldInclude,
        includeHiddenFiles
      );

  const documentGen = streamDocumentMatches(
    baseAbsPath,
    relBasePath,
    term,
    seenPaths,
    shouldInclude,
    includeHiddenFiles
  );

  // The document pass reads Office files and PDFs one by one; the index has
  // already read them.
  //
  // The content sources announce their own exhaustion, because the collector
  // has to know when a reserve it is holding the page open for can no longer
  // be filled. Without it, every search that finds few content matches waits
  // out the whole time budget for content that had already run out.
  // A wildcard term describes filenames and nothing else: no file contains
  // the characters `*.ps1`, so reading the tree for them costs the whole
  // budget to return files that merely mention the pattern in their text.
  const contentSources = !matcher.readsFileContents
    ? []
    : useIndex
      ? [contentGen]
      : [contentGen, documentGen];
  if (!matcher.readsFileContents) {
    await contentGen.return?.();
    await documentGen.return?.();
  }
  onContentSources?.(contentSources.length);
  const watched = contentSources.map((source) =>
    announceWhenDone(source, () => onContentSourceDone?.())
  );

  yield* mergeResults(fileListGen, ...watched);
}

// Optimized fallback with streaming (Optimization #1)
async function* generateFallbackResults(
  baseAbsPath,
  relBasePath,
  term,
  shouldInclude,
  deep = true,
  includeHiddenFiles = false,
  { useIndex = false, useNameIndex = false, indexView = null, limit = 100 } = {}
) {
  const seenPaths = new Set();
  const dirSet = new Set();
  const matcher = parseSearchTerm(term);
  const needle = matcher.needle;
  const readsFileContents = deep && matcher.readsFileContents;

  // Yield results immediately as we find them
  const walk = async function* (dirAbs, dirRel) {
    let dirents;
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return; // Skip directories we can't read
    }

    for (const d of dirents) {
      if (shouldIgnore(d.name, includeHiddenFiles)) continue;

      const abs = path.join(dirAbs, d.name);
      const rel = dirRel ? path.posix.join(dirRel, d.name) : d.name;

      if (d.isDirectory()) {
        // The same folders ripgrep is told to skip, skipped here too — the
        // fallback answering a different question is how this went unnoticed.
        if (isIgnoredDirectory(rel, excludedSearchPaths())) continue;
        if (matcher.matchesName(d.name) && !seenPaths.has(rel)) {
          seenPaths.add(rel);
          if (await shouldInclude(rel)) {
            yield formatResult(rel, 'dir');
          }
        }
        yield* walk(abs, rel);
      } else if (d.isFile()) {
        if (matcher.matchesRelativePath(rel) && !seenPaths.has(rel)) {
          seenPaths.add(rel);
          if (await shouldInclude(rel)) {
            yield formatResult(rel, 'file');
          }
        } else if (readsFileContents && !seenPaths.has(rel)) {
          try {
            const st = await fs.stat(abs);
            if (st.size <= CONTENT_FALLBACK_MAX_SIZE && isSearchableDocument(abs)) {
              // A .docx or a .pdf read as text is compressed bytes. Their words
              // have to be extracted before there is anything to search.
              const match = await findDocumentTextMatch(abs, needle);
              if (match) {
                seenPaths.add(rel);
                if (await shouldInclude(rel)) {
                  yield formatResult(rel, 'file', match.line, match.lineNumber);
                }
              }
            } else if (st.size <= CONTENT_FALLBACK_MAX_SIZE) {
              const match = await findPlainTextMatch(abs, needle, CONTENT_FALLBACK_MAX_SIZE);
              if (match) {
                seenPaths.add(rel);
                if (await shouldInclude(rel)) {
                  yield formatResult(rel, 'file', match.line, match.lineNumber);
                }
              }
            }
          } catch {
            // Ignore read/encoding errors
          }
        }
      }
    }
  };

  // With an index in place the walk stops reading files: it looks at names,
  // and the index answers for what is inside them.
  // Where the walk would only be reading names — because contents come from
  // the index, or because a pattern describes names and nothing else — the
  // catalogue answers instead and the storage is left alone. Where contents
  // have to be read the tree is walked anyway, so names ride along with it as
  // they always have.
  const names = () =>
    useNameIndex && !readsFileContents
      ? streamIndexNameMatches(
          baseAbsPath,
          relBasePath,
          matcher,
          seenPaths,
          dirSet,
          shouldInclude,
          includeHiddenFiles,
          limit,
          indexView
        )
      : walk(baseAbsPath, relBasePath);

  if (useIndex && !matcher.isGlob) {
    yield* mergeResults(
      names(),
      streamIndexMatches(indexView, term, seenPaths, shouldInclude, limit)
    );
    return;
  }

  yield* names();
}

router.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = (req.query.q || '').trim();
    if (!q) {
      throw new ValidationError('Search term (q) is required.');
    }
    // One or two characters describe most of a volume. The catalogue answers
    // them — a scan is a scan — but the answer is the first hundred rows that
    // happen to hold the letter, which is not something anybody asked. The
    // walk is worse: it reads the whole storage to say the same.
    if (q.length < MIN_TERM_LENGTH) {
      throw new ValidationError(`Search term must be at least ${MIN_TERM_LENGTH} characters.`);
    }

    const relBaseInput = normalizeRelativePath(req.query.path || '');

    const context = { user: req.user, guestSession: req.guestSession };
    let accessInfo;
    let resolvedBase;
    try {
      ({ accessInfo, resolved: resolvedBase } = await resolvePathWithAccess(context, relBaseInput));
    } catch (_) {
      throw new NotFoundError('Base path not found.');
    }

    if (!accessInfo || !accessInfo.canAccess || !accessInfo.canRead) {
      throw new ForbiddenError(accessInfo?.denialReason || 'Search base is not accessible.');
    }

    const baseAbs = resolvedBase.absolutePath;
    const relBase = resolvedBase.relativePath;

    if (!(await pathExists(baseAbs))) {
      throw new NotFoundError('Base path not found.');
    }
    if (!(await isDirectory(baseAbs))) {
      throw new ValidationError('Search base path must be a directory.');
    }

    const limit = toLimit(req.query.limit);
    const ripgrepAllowed = searchConfig?.ripgrep !== false;
    const useRipgrep = ripgrepAllowed && (await hasRipgrep());
    const deepEnabled = searchConfig?.deep !== false;

    const settings = await getSettings();
    const userSettings = req.user?.id ? await getUserSettings(req.user.id) : {};
    const includeHiddenFiles = userSettings?.showHiddenFiles === true;
    const permissionRules = Array.isArray(settings?.access?.rules) ? settings.access.rules : [];
    const permissionResolver = permissionRules.length
      ? createPermissionResolver(settings.access)
      : null;
    const shareCache = new Map();
    const userVolumeCache = new Map();

    const includeCache = new Map();
    const shouldInclude = async (rel) => {
      const name = path.posix.basename(rel);
      if (excludedFiles.includes(name)) return false;
      if (!includeHiddenFiles && hiddenFiles.isHiddenName(name)) return false;

      if (includeCache.has(rel)) return includeCache.get(rel);

      const info = await getAccessInfo(context, rel, {
        ...(permissionResolver ? { permissionResolver } : null),
        shareCache,
        userVolumeCache,
      });
      const ok = Boolean(info?.canAccess && info?.canRead);
      includeCache.set(rel, ok);
      return ok;
    };

    // The index is only used once a pass has finished. The index replaces the live
    // content scan rather than adding to it, so an index still being built
    // answers with the part of the volume it happens to have read — a term
    // found yesterday goes missing today, with nothing in the answer to say
    // why. Reading the tree meanwhile is slower and right.
    //
    // Content and names are asked separately, because they are not the same
    // question. Reading inside files is what `SEARCH_DEEP` turns off, and a
    // name search has never been deep — so the catalogue answers names whether
    // that setting is on or not. Hidden entries are the one thing it cannot
    // answer for: the pass does not walk into dot-folders, so a reader who has
    // asked to see hidden files is served by the walk, as before.
    const indexState = await (async () => {
      const off = { content: false, names: false };
      if (searchConfig?.index?.enabled !== true) return off;
      try {
        const db = await getIndexDb();
        if (!searchIndexStore.isReady(db)) return off;
        return {
          content: deepEnabled,
          names: searchIndexStore.hasNameCatalogue(db) && !includeHiddenFiles,
        };
      } catch {
        return off;
      }
    })();

    // The index speaks volume paths; a search speaks the reader's.
    //
    // A share resolves to a folder inside the volume and is described by a
    // different name — `share/<token>/…` — which is the name every result and
    // every permission check uses. The same holds for a personal folder and an
    // assigned volume. Asking the index in those words matched nothing, and
    // for a while a search inside a share answered with nothing at all; then
    // those bases were sent back to reading the storage, which is the cost the
    // index exists to remove. The view asks about the folder where it really
    // sits and hands each row back under the reader's name, or not at all.
    //
    // Where the index cannot answer — outside the volume, a folder it has no
    // row for — the storage answers, as it did before there was an index.
    const indexView = await (async () => {
      if (!indexState.content && !indexState.names) return null;
      try {
        return await indexViewFor({
          db: await getIndexDb(),
          baseAbs,
          logicalBase: relBase,
          isIgnoredName: (name) => shouldIgnore(name, includeHiddenFiles),
        });
      } catch (error) {
        logger.debug({ err: error }, 'Could not place the search base in the index');
        return null;
      }
    })();

    const useIndex = indexState.content && Boolean(indexView);
    const useNameIndex = indexState.names && Boolean(indexView);

    // Nothing can produce a content match once every content source has
    // finished, and that is the moment a reserve stops being worth waiting for.
    let contentSourcesLeft = Number.POSITIVE_INFINITY;

    const generator = useRipgrep
      ? generateRipgrepResults(
          baseAbs,
          relBase,
          q,
          shouldInclude,
          deepEnabled,
          includeHiddenFiles,
          {
            useIndex,
            useNameIndex,
            indexView,
            limit,
            onContentSources: (count) => {
              contentSourcesLeft = count;
            },
            onContentSourceDone: () => {
              contentSourcesLeft -= 1;
            },
          }
        )
      : generateFallbackResults(
          baseAbs,
          relBase,
          q,
          // With an index the walk does not read files; the index answers for
          // their contents.
          shouldInclude,
          deepEnabled && !useIndex,
          includeHiddenFiles,
          { useIndex, useNameIndex, indexView, limit }
        );

    // Counted apart and only put together at the end: sharing one running
    // total let filenames spend it all, and a term matching a hundred of them
    // returned a hundred names and not one line of content — the half people
    // open a deep search for.
    const items = [];
    const contentItems = [];

    // Filled as they are found rather than handed back at the end: when the
    // budget wins the race, what has been collected so far is the answer, and
    // waiting for the collector to hand it over is the one thing there is no
    // time left for.
    const collect = collectResults({
      results: generator,
      limit,
      contentExhausted: () => contentSourcesLeft === 0,
      names: items,
      contents: contentItems,
    });

    let truncated;
    let abandoned;
    {
      // Guaranteeing content a share means looking for it until the reserve is
      // full or the tree runs out — and on a large one that is a long time to
      // hold someone waiting. The budget ends it: whatever has been found by
      // then is the answer, which is a better one than a spinner.
      //
      // Which of the two won has to be read from the race itself. Ending the
      // generator below makes the loop exit normally, so anything the
      // collector sets on its way out would say it finished either way.
      const outcome = await Promise.race([
        collect.then(() => 'complete'),
        delay(searchConfig?.timeoutMs ?? 5000).then(() => 'timeout'),
        // Typing sends one search per pause and the panel keeps only the last.
        // Without this the abandoned ones each ran their full budget, with
        // their own subprocesses, for answers nobody would read.
        whenClientDisconnects(res).then(() => 'abandoned'),
      ]);
      abandoned = outcome === 'abandoned';
      truncated = outcome === 'timeout';
    }

    // Breaking out of a for-await leaves the generator suspended, and with it
    // the ripgrep processes it spawned — which keep scanning the whole tree.
    // Returning runs their cleanup so they are killed.
    //
    // It is not awaited before answering, and that is the point: cleanup means
    // resuming every source at whatever it was in the middle of, which on a
    // busy tree took six seconds. A budget of five that answers in eleven is
    // not a budget — the wait it was written to cap simply moved.
    const cleanup = Promise.resolve(generator.return?.())
      .catch(() => {})
      .then(() => collect)
      .catch(() => {});

    if (abandoned) {
      await cleanup;
      return;
    }

    // Closest first, which the sources cannot do for themselves: the
    // catalogue hands back rows in the order the indexing pass met them, and a
    // walk in the order the storage lists them. Neither is an order anybody
    // asked for. Sorting what was collected rather than everything that could
    // match is the honest bound — a page is a page — and it is the difference
    // between `rapport.pdf` first and `vieux-rapport-2019-annexe.pdf` first.
    const matcher = parseSearchTerm(q);
    const fullPath = (item) => (item.path ? `${item.path}/${item.name}` : item.name);

    items.sort((a, b) => {
      const byRank = matcher.rank(a.name) - matcher.rank(b.name);
      if (byRank) return byRank;
      // Shorter names carry less that was not asked for, then the name itself —
      // and the path last, because two copies of one document in two folders
      // are equal on every earlier test and would otherwise land in whatever
      // order the catalogue happened to hold them.
      const byLength = a.name.length - b.name.length;
      return byLength || compareNames(a.name, b.name) || compareNames(fullPath(a), fullPath(b));
    });

    // The same ladder for what was found by its contents, with relevance at the
    // top of it instead of the name.
    //
    // FTS5 scores by BM25, which separates a document that really is about the
    // term from one that mentions it — and says nothing at all about a folder
    // of exports sharing one boilerplate line, where every score is identical
    // to the last digit. That was most of what a search returned, ordered by
    // whatever the index felt like. Equal scores are now separated by the path,
    // so a folder's files arrive together and the same question is answered the
    // same way twice. Where there is no score — ripgrep and the walk do not
    // produce one — the path is the whole order, which is what those two were
    // already roughly doing.
    contentItems.sort((a, b) => {
      const scored = typeof a.score === 'number' && typeof b.score === 'number';
      if (scored && a.score !== b.score) return a.score - b.score;
      return compareNames(fullPath(a), fullPath(b));
    });

    const combined = buildPage({ names: items, contents: contentItems, limit });

    // Which half of the search answered, said rather than left to be inferred.
    //
    // A result carrying a matched line was found by its contents, and one
    // without it by its name — which a reader could only tell by noticing that
    // something was missing, and only by comparing two results with each other.
    //
    // The name is asked of the matcher, here, for every result alike, so the
    // answer does not depend on which pass reserved the path first. The
    // contents half claims only what is being shown: a file listed for its
    // name is not read to find out whether its text would have matched too —
    // that reading is the cost the index exists to avoid.
    // Which documents hold the term, so that a file listed for its name can
    // say its text matches as well.
    //
    // A file is listed once, by whichever pass reserved the path first, and the
    // name pass almost always wins — so `nom et contenu` was a label nothing
    // could earn. Opening the file to find out is the cost the index exists to
    // avoid; asking the index is one query and it already knows.
    const alsoInContents = new Set();
    if (useIndex) {
      try {
        const db = await getIndexDb();
        const rows = searchIndexStore.searchRanked(db, q, Math.max(limit * 3, 50), {
          base: indexView.base,
        });
        for (const row of rows) {
          const rel = indexView.toLogical(row.path);
          if (rel) alsoInContents.add(rel);
        }
      } catch (error) {
        // A label is a courtesy; the answer above stands without it.
        logger.debug({ err: error }, 'Could not ask the index what else holds the term');
      }
    }

    const answered = combined.map((entry) => {
      // The relevance score ordered the page and has no business leaving the
      // building: it is an FTS5 internal, and it means nothing without the
      // query that produced it.
      // Nor does the mark of a content match given without its line: the
      // label below says the same thing in the words the page uses.
      const { score, inContents, ...item } = entry;
      void score;
      const rel = fullPath(item);
      const byName =
        item.kind === 'dir' ? matcher.matchesName(item.name) : matcher.matchesRelativePath(rel);
      return {
        ...item,
        matchedName: byName,
        matchedContent: Boolean(item.matchLine) || inContents === true || alsoInContents.has(rel),
      };
    });

    // Said out loud rather than left to look like a complete answer: a search
    // the budget ended has not seen everything, and whoever is reading the
    // results deserves to know which of the two they are looking at.
    if (truncated) {
      logger.info(
        { term: q, names: items.length, contents: contentItems.length },
        'Search stopped at its time budget'
      );
    }

    // Two different ways an answer can be short of the whole truth, and a
    // reader cannot act on either without being told which: a search the
    // budget ended has not looked everywhere, and a full page has looked but
    // is only showing the first hundred. Both were known here and neither left
    // the building — which is how a search that ran out of time read as a file
    // that does not exist (#11).
    res.json({ items: answered, truncated, limit, complete: answered.length < limit });
    await cleanup;
  })
);

module.exports = router;
module.exports.buildContentSearchArgs = buildContentSearchArgs;
module.exports.contentSearchArgs = contentSearchArgs;
// Exported for the test that drives it directly: the duplicate it prevents
// depends on which pass wins a race, which a test cannot arrange from outside.
module.exports.mergeResults = mergeResults;
