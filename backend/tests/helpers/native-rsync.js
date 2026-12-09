const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RSYNC_PROGRESS_ARGS, parseRsyncProgress } = require('../../src/utils/rsyncProgress');

/**
 * What the native copy needs from rsync, measured once, with the arguments the
 * service itself uses (`RSYNC_PROGRESS_ARGS`) and the parser it reads them with:
 *
 *  - `runs`: an rsync that understands `--info=progress2` and copies a file.
 *    The flag arrived in rsync 3.1. macOS ships openrsync, which refuses it, so
 *    a Mac falls back to the in-application copy and the native suites skip
 *    there — honestly, with `skipIf`.
 *  - `reports`: the output carries at least one progress report the service can
 *    read. Running is not enough. rsync 3.5.2 changed the shape of that line,
 *    every copy still succeeded, and the one thing that went quiet was the
 *    progress — with the suites that act from it failing for a reason that
 *    looked like theirs. A release that changes the format again must fail at
 *    the door, naming the format, not somewhere downstream.
 *
 * FILE_TRANSFER_ENGINE is native on Linux, so rsync is what copies in nearly
 * every deployment. CI installs rsync and sets `REQUIRE_NATIVE_RSYNC=1`, which
 * turns an rsync that cannot run, or whose progress cannot be read, into a
 * failure rather than a quiet skip.
 */
const probeNativeRsync = () => {
  const result = { runs: false, reports: false, version: null, sample: '' };
  let directory = null;
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nextexplorer-rsync-probe-'));
    const source = path.join(directory, 'source.bin');
    const copy = path.join(directory, 'copy.bin');
    // Large enough that rsync has something to report besides the last line.
    const content = Buffer.alloc(4 * 1024 * 1024, 'probe');
    fs.writeFileSync(source, content);
    const run = spawnSync('rsync', ['-a', ...RSYNC_PROGRESS_ARGS, source, copy], {
      encoding: 'utf8',
      timeout: 10000,
    });
    result.runs = run.status === 0 && fs.readFileSync(copy).equals(content);
    result.sample = String(run.stdout || '')
      .split(/[\r\n]/)
      .filter((line) => line.trim())
      .slice(-2)
      .join(' | ');
    result.reports = String(run.stdout || '')
      .split(/[\r\n]/)
      .some((line) => parseRsyncProgress(line) !== null);
    const version = spawnSync('rsync', ['--version'], { encoding: 'utf8', timeout: 10000 });
    result.version = String(version.stdout || '').split('\n')[0] || null;
  } catch {
    // Left as measured: nothing ran.
  } finally {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
  return result;
};

const probe = probeNativeRsync();
const NATIVE_RSYNC = probe.runs && probe.reports;

if (process.env.REQUIRE_NATIVE_RSYNC && !probe.runs) {
  throw new Error(
    'REQUIRE_NATIVE_RSYNC is set but no rsync that understands --info=progress2 was found.'
  );
}

if (process.env.REQUIRE_NATIVE_RSYNC && !probe.reports) {
  throw new Error(
    'REQUIRE_NATIVE_RSYNC is set and rsync runs, but its --info=progress2 output has no line ' +
      'parseRsyncProgress can read, so a native copy would report no progress. ' +
      `${probe.version || 'rsync'} printed: ${probe.sample || '(nothing)'}`
  );
}

module.exports = { NATIVE_RSYNC };
