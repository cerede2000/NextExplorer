import { ref, watch } from 'vue';

/**
 * A preference remembered per folder, per user.
 *
 * Sorting and view mode both work this way, and they were about to be written
 * twice: the same reconciliation between what the server holds and what this
 * tab has changed, the same guard against a stale response landing after the
 * user has switched, the same cap on how much is kept. One copy, used twice.
 *
 * Saving sends a single folder rather than the whole map — two tabs open on
 * different folders would otherwise overwrite each other with whichever copy
 * was written last.
 *
 * Somebody holding a share link has no account, so nowhere on the server to keep
 * one. Where the caller names a `guestKey` their choices are kept in this tab's
 * session storage instead, so a visitor who changes how a shared folder is shown
 * finds it that way again rather than back where it started on every move.
 *
 * Session storage and not local storage, for the reason the guest session itself
 * lives there: the paths kept here are `share/<token>/…`, and a share's token is
 * the capability to open it. Kept for good in the browser it would outlive the
 * visit, and the next person at that machine would find every link this one was
 * ever sent. Here it goes when the tab does, and sooner: signing in, or the
 * server ending the guest session, empties it.
 *
 * A visitor is whoever `authStore.isGuest` says: the one holding the session a
 * share hands out, not merely nobody signed in. An account whose session just ran
 * out is signed out too, still looking at its own folders, and its private paths
 * are not a visitor's to keep.
 */

const MAX_ENTRIES = 100;
const MAX_PATH_LENGTH = 1024;

export function createFolderPreference({
  /** Key under `userSettings` holding the stored map. */
  key,
  /** Key the save endpoint expects for a single folder. */
  saveKey,
  /** Field the endpoint expects the entry under, beside `path`. */
  entryKey,
  /** Turn a stored entry into a valid one, or null. Without `updatedAt`. */
  sanitizeEntry,
  /**
   * Browser storage key for somebody with no account. Without one a visitor's
   * choices are not kept, which is what a preference with nowhere to live does.
   */
  guestKey = null,
  appSettings,
  authStore,
}) {
  const entries = ref({});
  let hasLocalChanges = false;
  let saveChain = Promise.resolve();

  // Whether this is kept in the tab: somebody holding a share link, for a
  // preference that has somewhere to be kept. Anything else is the account's.
  const isGuest = () => Boolean(guestKey) && authStore.isGuest === true;

  // Storage a browser can refuse — a private window with site data blocked
  // throws on the first read — and a value somebody else may have written.
  const readGuest = () => {
    if (!guestKey) return {};
    try {
      return normalize(JSON.parse(sessionStorage.getItem(guestKey) || '{}'));
    } catch {
      return {};
    }
  };

  const writeGuest = (value) => {
    try {
      sessionStorage.setItem(guestKey, JSON.stringify(value));
    } catch {
      /* nothing kept, nothing lost: the choice still holds for this page */
    }
  };

  const forgetGuest = () => {
    if (!guestKey) return;
    try {
      sessionStorage.removeItem(guestKey);
    } catch {
      /* nothing kept, nothing to forget */
    }
  };

  /** What this person has stored: their account's, or this tab's if they hold a share link. */
  const stored = () => (isGuest() ? readGuest() : normalize(appSettings.userSettings?.[key]));

  const normalize = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

    return Object.fromEntries(
      Object.entries(value)
        .map(([path, entry]) => {
          const sanitized = sanitizeEntry(entry);
          if (!sanitized || typeof path !== 'string' || !path || path.length > MAX_PATH_LENGTH) {
            return null;
          }
          return [
            path,
            {
              ...sanitized,
              updatedAt: Number.isFinite(entry?.updatedAt) ? Math.floor(entry.updatedAt) : 0,
            },
          ];
        })
        .filter(Boolean)
        .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_ENTRIES)
    );
  };

  // What the server holds, reconciled with anything changed here since. A
  // straight overwrite would lose a preference set while the settings were
  // being fetched.
  watch(
    () => appSettings.userSettings?.[key],
    (value) => {
      const saved = isGuest() ? readGuest() : normalize(value);
      entries.value = hasLocalChanges ? normalize({ ...saved, ...entries.value }) : saved;
    },
    { immediate: true }
  );

  /** Signing in as someone else must not carry the previous account's choices. */
  const reset = () => {
    hasLocalChanges = false;
    entries.value = stored();
  };

  watch(() => authStore.currentUser?.id ?? null, reset, { flush: 'sync' });

  // A visitor's choices belong to the visit: when it ends — signed in, signed
  // out, sent away by the server — the share links they were kept under go
  // with it. Becoming one reads what this tab already holds.
  watch(
    () => authStore.isGuest === true,
    (guest) => {
      if (!guest) forgetGuest();
      reset();
    },
    { flush: 'sync' }
  );

  const get = (folderPath) => entries.value?.[folderPath] ?? null;

  const set = (folderPath, entry) => {
    const userId = authStore.currentUser?.id ?? null;
    const sanitized = sanitizeEntry(entry);
    if (!folderPath || !sanitized) return undefined;

    if (!userId) {
      if (!isGuest()) return undefined;
      entries.value = normalize({
        ...entries.value,
        [folderPath]: { ...sanitized, updatedAt: Date.now() },
      });
      writeGuest(entries.value);
      return Promise.resolve();
    }

    if (!appSettings.loaded) return undefined;

    entries.value = normalize({
      ...entries.value,
      [folderPath]: { ...sanitized, updatedAt: Date.now() },
    });
    hasLocalChanges = true;

    // Chained rather than concurrent: two quick changes would otherwise race,
    // and the server would keep whichever write happened to land second.
    const save = () => {
      if (authStore.currentUser?.id !== userId) return undefined;
      return appSettings.save({
        user: { [saveKey]: { path: folderPath, [entryKey]: sanitized } },
      });
    };

    const result = saveChain.then(save, save);
    saveChain = result.catch(() => undefined);
    return result;
  };

  return { entries, get, set, reset, normalize };
}
