import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { compareNames, NAME_ORDER_LOCALE, sortItems } from './sorting';

const serverSide = createRequire(import.meta.url)(
  '../../../../backend/src/utils/naturalCompare.js'
);

/**
 * The order of a folder, on its own: it used to be a computed inside a store
 * of twelve hundred lines, reachable only by building the store.
 */

const noSizes = () => null;

describe('the order a folder is shown in', () => {
  const entries = [
    { name: 'beta.txt', kind: 'txt', size: 30 },
    { name: 'Alpha', kind: 'directory', size: 4096 },
    { name: 'alpha.txt', kind: 'txt', size: 10 },
    { name: 'gamma', kind: 'directory', size: 64 },
  ];

  it('puts folders first, and orders names without regard to case', () => {
    expect(sortItems(entries, { by: 'name', order: 'asc' }, noSizes).map((e) => e.name)).toEqual([
      'Alpha',
      'gamma',
      'alpha.txt',
      'beta.txt',
    ]);
  });

  it('turns the order round and keeps folders first', () => {
    expect(sortItems(entries, { by: 'name', order: 'desc' }, noSizes).map((e) => e.name)).toEqual([
      'gamma',
      'Alpha',
      'beta.txt',
      'alpha.txt',
    ]);
  });

  // A folder's own size on disk is a few kilobytes whatever it holds; the
  // number shown beside it is what the folder-size index counted.
  it('ranks folders by what they hold when sorting by size', () => {
    const sizes = { Alpha: 5, gamma: 900 };
    const sorted = sortItems(entries, { by: 'size', order: 'desc' }, (full) =>
      sizes[full] != null ? { sizeBytes: sizes[full] } : null
    );
    expect(sorted.map((e) => e.name)).toEqual(['gamma', 'Alpha', 'beta.txt', 'alpha.txt']);
  });

  it('falls back to the size on disk when a folder has not been counted', () => {
    const sorted = sortItems(entries, { by: 'size', order: 'asc' }, noSizes);
    expect(sorted.map((e) => e.name)).toEqual(['gamma', 'Alpha', 'alpha.txt', 'beta.txt']);
  });

  it('leaves the list it was given as it was', () => {
    const before = entries.map((e) => e.name);
    sortItems(entries, { by: 'name', order: 'asc' }, noSizes);
    expect(entries.map((e) => e.name)).toEqual(before);
  });

  const named = (names, kind = 'txt') => names.map((name) => ({ name, kind, size: 1 }));
  const orderOf = (items, order = 'asc', by = 'name') =>
    sortItems(items, { by, order }, noSizes).map((e) => e.name);

  // nxzai#508: dotted versions were ordered as plain text.
  it('orders numbers inside names as numbers', () => {
    const versions = named(['26.10.10', '26.9.5', '26.1.5', '26.10.5', '26.9.30']);
    expect(orderOf(versions)).toEqual(['26.1.5', '26.9.5', '26.9.30', '26.10.5', '26.10.10']);
    expect(orderOf(versions, 'desc')).toEqual([
      '26.10.10',
      '26.10.5',
      '26.9.30',
      '26.9.5',
      '26.1.5',
    ]);
  });

  // numeric+base calls these equal; the order must not depend on input order.
  it('breaks ties between names the collator calls equal, whatever the input order', () => {
    const names = ['f2', 'f02', 'a', 'A', 'e', 'é'];
    const expected = orderOf(named(names));
    const permutations = [names, [...names].reverse(), ['A', 'é', 'f02', 'e', 'f2', 'a']];
    for (const permutation of permutations) {
      expect(orderOf(named(permutation))).toEqual(expected);
    }
    expect(expected.indexOf('f02')).toBeLessThan(expected.indexOf('f2'));
    expect(expected.indexOf('A')).toBeLessThan(expected.indexOf('a'));
  });

  it('gives a total order: only identical names compare as equal', () => {
    expect(compareNames('f02', 'f2')).not.toBe(0);
    expect(compareNames('f2', 'f02')).toBe(-compareNames('f02', 'f2'));
    expect(compareNames('é', 'e')).not.toBe(0);
    expect(compareNames('same', 'same')).toBe(0);
  });

  // The browser and the server must answer in one voice, whatever the language
  // of the machine they run on: an ambient locale would put `ä` after `z` in
  // Swedish, `aa` after `ab` in Danish and `ch` after `d` in Czech.
  it('orders like the server does, with a locale pinned on both sides', () => {
    expect(NAME_ORDER_LOCALE).toBeTypeOf('string');
    expect(NAME_ORDER_LOCALE).toBe(serverSide.NAME_ORDER_LOCALE);

    const names = ['z', 'ä', 'a', 'aa', 'ab', 'ch', 'd', 'cz'];
    const here = [...names].sort(compareNames);
    expect(here).toEqual([...names].sort(serverSide.compareNames));
    expect(here).toEqual(['a', 'ä', 'aa', 'ab', 'ch', 'cz', 'd', 'z']);
  });

  it('uses the same natural order for the kind key', () => {
    const kinds = ['mp10', 'mp3', 'mp4'].map((kind, i) => ({ name: `n${i}`, kind, size: 1 }));
    expect(sortItems(kinds, { by: 'kind', order: 'asc' }, noSizes).map((e) => e.kind)).toEqual([
      'mp3',
      'mp4',
      'mp10',
    ]);
  });
});
