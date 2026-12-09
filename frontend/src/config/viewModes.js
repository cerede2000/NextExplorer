/**
 * The views a folder can be shown in, and the one it starts in.
 *
 * One list for everything that has to agree on it: the store that holds the
 * view in force, the one that learns what a visitor with no account starts in,
 * and the administrator's page that chooses it. Mirrors the server's own list.
 */
export const VIEW_MODES = ['grid', 'list', 'tab', 'photos'];

/** What nobody has said anything about opens as: the view every folder had first. */
export const FALLBACK_VIEW = 'grid';
