/**
 * The order a folder's entries are shown in: folders first, then by the
 * chosen key and direction — or, when asked to, one list ordered purely by
 * the chosen key and direction (nxzai#495).
 *
 * When sorting by size, directories must be ranked by their pre-computed
 * recursive size (from the folder size index), not by the near-zero directory
 * inode size on `item.size` — otherwise the sort order does not match the
 * sizes shown in the UI.
 *
 * @param {Array} items
 * @param {{ by: string, order: 'asc'|'desc' }} sortBy
 * @param {(fullPath: string) => ({ sizeBytes?: number|null }|null|undefined)} folderSizeFor
 * @param {{ foldersFirst?: boolean }} [options] folders-first unless told otherwise
 * @returns {Array} a new array; `items` is left as it was
 */
import { pathNameOf } from './items';

// The locale names are ordered by, on every screen. It is pinned, not read from
// the browser, and the server pins the same one (backend/src/utils/naturalCompare.js).
// An ambient locale would order the same folder differently per machine: in
// Swedish `ä` sorts after `z`, in Danish `aa` after `ab`, in Czech `ch` after
// `d`, and the server (an image with no LANG) would say `en-US` regardless. For
// a file manager one order that is identical on every screen beats an order that
// is linguistically right but differs between the list and the trash, the
// archive, the volumes and the search. `sensitivity: 'base'` already drops
// accents, so only the letters peculiar to one language are given up.
export const NAME_ORDER_LOCALE = 'en-US';

// One Collator for the module: `localeCompare(b, locale, options)` builds a
// fresh one per pair, which is hundreds of instantiations for a single folder.
// `numeric` makes `9` come before `10` (nxzai#508); `base` ignores case/accents.
const collator = new Intl.Collator(NAME_ORDER_LOCALE, { numeric: true, sensitivity: 'base' });

/**
 * Natural, case- and accent-insensitive order of two strings. With numeric+base
 * the collator calls `f02` and `f2`, `a` and `A`, `e` and `é` equal; a sort
 * left with ties keeps the order the disk returned, which differs between
 * machines. So ties fall back to a plain binary comparison: the order is total
 * and the same everywhere.
 */
export const compareNames = (left, right) => {
  const order = collator.compare(left, right);
  if (order) return order;
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

export const sortItems = (items, sortBy, folderSizeFor, { foldersFirst = true } = {}) => {
  const direction = sortBy?.order === 'asc' ? 1 : -1;
  const sortKey = sortBy?.by;

  const sortValue = (item, key) => {
    if (key === 'size') {
      if (item.kind === 'directory') {
        const full = item.path ? `${item.path}/${pathNameOf(item)}` : pathNameOf(item);
        const entry = folderSizeFor(full);
        if (entry && entry.sizeBytes != null) return entry.sizeBytes;
      }
      return Number(item.size) || 0;
    }
    return item[key];
  };

  return [...items].sort((a, b) => {
    // keep directories first, unless the person asked for one list
    if (foldersFirst) {
      const isDirDiff = (b.kind === 'directory') - (a.kind === 'directory');
      if (isDirDiff) return isDirDiff; // returns -1 or 1
    }

    const aValue = sortValue(a, sortKey);
    const bValue = sortValue(b, sortKey);
    if (aValue === bValue) return 0;

    if (typeof aValue === 'string' && typeof bValue === 'string') {
      // Every string key (`name`, and `kind`, which shares this path) uses the
      // natural order: kinds are extensions like `mp3`/`mp4`/`mp10`, where it
      // is the order a person expects too, and one text order is simpler than
      // a special case for `name` alone.
      return compareNames(aValue, bValue) * direction;
    }
    return (aValue > bValue ? 1 : -1) * direction;
  });
};
