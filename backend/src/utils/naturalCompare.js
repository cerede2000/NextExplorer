/**
 * The order names are listed in on the server: natural, so `9` comes before
 * `10`, and without regard to case or accents — the same order the file list
 * shows (frontend/src/stores/files/sorting.js), so one folder is not ordered
 * differently from one screen to the next (nxzai#508).
 *
 * The locale is pinned, and pinned to the same value as the browser's. An
 * ambient one would order the same folder differently per machine: in Swedish
 * `ä` sorts after `z`, in Danish `aa` after `ab`, in Czech `ch` after `d`; the
 * server would answer `en-US` and a browser its user's language. For a file
 * manager one order that is identical on every screen beats an order that is
 * linguistically right but differs between the list and the trash, the archive,
 * the volumes and the search. `sensitivity: 'base'` already drops accents, so
 * only the letters peculiar to one language are given up.
 *
 * One Collator for the module: building one per comparison costs hundreds of
 * instantiations for a single folder.
 *
 * With `numeric` + `base` the collator calls `f02` and `f2`, `a` and `A`,
 * `e` and `é` equal. Equal is not an order, and a sort left with ties keeps
 * the order the disk handed back, which differs from one machine to the next.
 * So ties are broken by a plain binary comparison of the two strings.
 */
const NAME_ORDER_LOCALE = 'en-US';
const collator = new Intl.Collator(NAME_ORDER_LOCALE, { numeric: true, sensitivity: 'base' });

const compareNames = (left, right) => {
  const order = collator.compare(left, right);
  if (order) return order;
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

module.exports = { compareNames, NAME_ORDER_LOCALE };
