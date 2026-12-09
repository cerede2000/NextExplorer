import { describe, expect, it } from 'vitest';

const { compareNames, NAME_ORDER_LOCALE } = require('../../src/utils/naturalCompare');

/**
 * The server's name order: natural (nxzai#508), without regard to case or
 * accents, and total — names the collator calls equal are still told apart,
 * so a listing does not depend on the order the disk returned.
 */
describe('the order names are listed in', () => {
  it('puts 9 before 10 inside a name', () => {
    const names = ['26.10.10', '26.9.5', '26.1.5', '26.10.5', '26.9.30'];
    expect([...names].sort(compareNames)).toEqual([
      '26.1.5',
      '26.9.5',
      '26.9.30',
      '26.10.5',
      '26.10.10',
    ]);
  });

  it('ignores case and accents between different names', () => {
    expect(compareNames('Alpha', 'beta')).toBeLessThan(0);
    expect(compareNames('école', 'zèbre')).toBeLessThan(0);
  });

  // Not the machine's language: Swedish would put `ä` after `z`, Danish `aa`
  // after `ab`, Czech `ch` after `d`. The browser pins the same locale.
  it('does not depend on the language of the machine', () => {
    expect(NAME_ORDER_LOCALE).toBeTypeOf('string');
    const names = ['z', 'ä', 'a', 'aa', 'ab', 'ch', 'd', 'cz'];
    expect([...names].sort(compareNames)).toEqual(['a', 'ä', 'aa', 'ab', 'ch', 'cz', 'd', 'z']);
  });

  it('tells apart names the collator calls equal, in one fixed order', () => {
    const names = ['f2', 'f02', 'a', 'A', 'e', 'é'];
    const forward = [...names].sort(compareNames);
    expect([...names].reverse().sort(compareNames)).toEqual(forward);
    expect(forward.indexOf('f02')).toBeLessThan(forward.indexOf('f2'));
    expect(compareNames('f02', 'f2')).not.toBe(0);
    expect(compareNames('f2', 'f02')).toBe(-compareNames('f02', 'f2'));
    expect(compareNames('same', 'same')).toBe(0);
  });
});
