/**
 * What rsync's `--info=progress2` says, and how to read it.
 *
 * The line carries a running byte count and a percentage. Its shape has
 * changed between releases without notice: 3.4.1 prints
 *
 *     16,777,216 100%    1.11GB/s ...
 *
 * and 3.5.2 glues a unit to the count,
 *
 *     16,777,216B 100%   63.2MB/s ...
 *
 * A parser that stops matching does not fail loudly: every copy still lands,
 * only the progress goes quiet. So the format is held from both sides: the
 * flag below fixes what rsync is asked for, and the parser accepts a unit on
 * the count so the next change of that kind does not silence it again.
 */

// `--no-human-readable` removes the thousands separators and the scaled rates
// ("63.2MB/s" becomes bytes per second). Measured on 3.5.2 it does NOT remove
// the unit from the byte count: that still prints `4194304B`. The flag narrows
// what the parser must accept; the optional unit in the pattern is what
// actually reads 3.5.2.
const RSYNC_PROGRESS_ARGS = ['--info=progress2', '--no-human-readable'];

const PROGRESS_LINE = /^\s*([\d,]+)[A-Za-z]{0,2}\s+(\d+)%/;

const parseRsyncProgress = (line) => {
  const match = PROGRESS_LINE.exec(line);
  if (!match) return null;
  return {
    copiedBytes: Number(match[1].replaceAll(',', '')) || 0,
    percent: Math.min(100, Number(match[2]) || 0),
  };
};

module.exports = { RSYNC_PROGRESS_ARGS, parseRsyncProgress };
