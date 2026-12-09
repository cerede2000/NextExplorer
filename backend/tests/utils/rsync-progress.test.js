import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RSYNC_PROGRESS_ARGS, parseRsyncProgress } = require('../../src/utils/rsyncProgress');

/**
 * The lines are what two releases really printed for the same 16 MiB copy, not
 * a shape inferred from the documentation. rsync 3.5.2 glued a unit to the
 * byte count; the parser then matched nothing, and every native copy reported
 * 0 bytes until it landed.
 */
describe('parseRsyncProgress', () => {
  it('reads the line rsync 3.4.1 prints, with no unit on the count', () => {
    expect(
      parseRsyncProgress('     16,777,216 100%    1.11GB/s    0:00:00 (xfr#1, to-chk=0/1)')
    ).toEqual({
      copiedBytes: 16777216,
      percent: 100,
    });
  });

  it('reads the line rsync 3.5.2 prints, with a unit glued to the count', () => {
    expect(
      parseRsyncProgress('     16,777,216B 100%   63.2MB/s    0:00:00 (xfr#1, to-chk=0/1)')
    ).toEqual({
      copiedBytes: 16777216,
      percent: 100,
    });
  });

  it('reads rsync 3.5.2 with --no-human-readable, which keeps the unit on the count', () => {
    expect(
      parseRsyncProgress('        4194304B 100% 208076800B/s    0:00:00 (xfr#1, to-chk=0/1)')
    ).toEqual({
      copiedBytes: 4194304,
      percent: 100,
    });
  });

  it('reads a count with no thousands separators, as --no-human-readable prints it', () => {
    expect(parseRsyncProgress('  8388608  50%   40.00MB/s    0:00:00')).toEqual({
      copiedBytes: 8388608,
      percent: 50,
    });
  });

  it('ignores a line that is not a progress report', () => {
    expect(parseRsyncProgress('Album/a.txt')).toBeNull();
    expect(parseRsyncProgress('')).toBeNull();
  });

  it('asks rsync for plain numbers', () => {
    expect(RSYNC_PROGRESS_ARGS).toEqual(['--info=progress2', '--no-human-readable']);
  });
});
