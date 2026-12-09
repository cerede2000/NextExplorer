import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppSettings } from './appSettings';
import { useAuthStore } from './auth';
import { useFeaturesStore } from './features';
import { useSettingsStore } from './settings';
import { forgetGuestSession, rememberGuestSession } from '@/api/guestSession';

/**
 * The view somebody with no account opens a public share in (#15).
 *
 * The administrator's choice reaches a visitor through the features, and it is
 * theirs only: the discriminant is whether there is an account, not whether the
 * page is a share. Somebody signed in who opens a public link keeps their own
 * preference; an account that never chose one keeps the application's default,
 * the grid — a setting for guests must not move what the accounts see.
 */

const photo = { name: 'a.jpg', kind: 'jpg' };
const clip = { name: 'b.mp4', kind: 'mp4' };
const note = { name: 'notes.txt', kind: 'txt' };
const folder = { name: 'Sub', kind: 'directory' };

const STORAGE_KEY = 'settings:guest:folderViews';
const SHARE_TOKEN = 'tok3n-that-opens-the-share';

let guestView;

/**
 * A fresh window: new stores, whoever is signed in, whatever the server said.
 * Somebody with no account holds a share link, which is a guest session.
 */
const open = ({ user = null, preference = null, guestDefault = guestView } = {}) => {
  setActivePinia(createPinia());
  if (user) forgetGuestSession();
  else rememberGuestSession('session-1', SHARE_TOKEN);
  useAuthStore().currentUser = user;
  const features = useFeaturesStore();
  features.guestDefaultView = guestDefault;
  const appSettings = useAppSettings();
  appSettings.loaded = Boolean(user);
  appSettings.userSettings = { ...appSettings.userSettings, defaultView: preference };
  vi.spyOn(appSettings, 'save').mockResolvedValue(appSettings.state);
  return { settings: useSettingsStore(), features, appSettings };
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetGuestSession();
  guestView = 'grid';
});

describe('the view a visitor with no account starts in', () => {
  it('is what the administrator chose', () => {
    const { settings } = open({ guestDefault: 'list' });

    settings.restoreFolderPreferences('share/abc');

    expect(settings.view).toBe('list');
  });

  it('is the grid when nothing is configured', () => {
    const { settings } = open();

    settings.restoreFolderPreferences('share/abc');

    expect(settings.view).toBe('grid');
  });

  it('follows the choice when it arrives after the folder was opened', async () => {
    const { settings, features } = open();
    settings.restoreFolderPreferences('share/abc');
    expect(settings.view).toBe('grid');

    // The features are asked for in the background while the share opens.
    features.guestDefaultView = 'tab';
    await nextTick();

    expect(settings.view).toBe('tab');
  });

  it('does not take a view away from a folder the visitor already chose one for', async () => {
    const { settings, features } = open();
    settings.restoreFolderPreferences('share/abc');
    settings.listView();

    features.guestDefaultView = 'tab';
    await nextTick();

    expect(settings.view).toBe('list');
  });
});

/**
 * Not "on a share" but "with no account". A signed-in person opening a public
 * link is the same person as in their own folders.
 */
describe('an account is not a visitor', () => {
  it('keeps its own preference over the visitors’ choice', () => {
    const { settings } = open({
      user: { id: 'user-1' },
      preference: 'list',
      guestDefault: 'photos',
    });

    settings.restoreFolderPreferences('Documents');

    expect(settings.view).toBe('list');
  });

  it('keeps its own preference when it opens a public share', () => {
    const { settings } = open({
      user: { id: 'user-1' },
      preference: 'list',
      guestDefault: 'photos',
    });

    settings.restoreFolderPreferences('share/abc/Holidays');

    expect(settings.view).toBe('list');
    expect(settings.defaultView).toBe('list');
  });

  /** "Guests" is not a second default for everybody: nothing chosen is the grid. */
  it('gets the application’s default, not the visitors’, when it never chose', () => {
    const { settings } = open({ user: { id: 'user-1' }, preference: null, guestDefault: 'photos' });

    settings.restoreFolderPreferences('Documents');
    expect(settings.view).toBe('grid');

    settings.restoreFolderPreferences('share/abc');
    expect(settings.view).toBe('grid');
    expect(settings.defaultView).toBe('grid');
  });

  it('is not moved when the visitors’ choice changes', async () => {
    const { settings, features } = open({ user: { id: 'user-1' }, preference: 'list' });
    settings.restoreFolderPreferences('Documents');

    features.guestDefaultView = 'photos';
    await nextTick();

    expect(settings.view).toBe('list');
  });
});

/**
 * The photos view draws images and videos and nothing else, so a share of
 * documents opened in it is an empty page behind a link somebody was sent.
 */
describe('a default of photos on a folder with none', () => {
  const visit = (listing, path = 'share/abc/Docs') => {
    guestView = 'photos';
    const window = open();
    window.settings.restoreFolderPreferences(path);
    window.settings.settleDefaultView(listing);
    return window;
  };

  it('is the grid when the folder holds no image or video', () => {
    expect(visit([note, folder]).settings.view).toBe('grid');
  });

  it('is the grid when the folder is empty', () => {
    expect(visit([]).settings.view).toBe('grid');
  });

  it('stays photos when the folder holds an image', () => {
    expect(visit([note, photo]).settings.view).toBe('photos');
  });

  it('stays photos when the folder holds a video', () => {
    expect(visit([clip]).settings.view).toBe('photos');
  });

  it('is judged when the choice arrives after the listing', async () => {
    // Started on another view, so that arriving at the grid is the fallback and
    // not merely where the window began.
    const { settings, features } = open({ guestDefault: 'list' });
    settings.restoreFolderPreferences('share/abc/Docs');
    settings.settleDefaultView([note]);
    expect(settings.view).toBe('list');

    features.guestDefaultView = 'photos';
    await nextTick();

    expect(settings.view).toBe('grid');
  });

  /**
   * The listing is whole: what the listing screen draws a few hundred rows at a
   * time is a window over it, so a picture far down is still a picture here.
   */
  it('looks at the whole listing, not at the rows first drawn', () => {
    const many = Array.from({ length: 1200 }, (_, index) => ({
      name: `n${index}.txt`,
      kind: 'txt',
    }));
    many.push(photo);

    expect(visit(many).settings.view).toBe('photos');
  });

  it('is photos for a folder that has some when the choice arrives after the listing', async () => {
    const { settings, features } = open();
    settings.restoreFolderPreferences('share/abc/Holidays');
    settings.settleDefaultView([photo]);

    features.guestDefaultView = 'photos';
    await nextTick();

    expect(settings.view).toBe('photos');
  });

  it('is judged again for the next folder', () => {
    const { settings } = visit([note]);
    expect(settings.view).toBe('grid');

    settings.restoreFolderPreferences('share/abc/Holidays');
    settings.settleDefaultView([photo]);

    expect(settings.view).toBe('photos');
  });

  /** A view somebody picked is theirs: only a default may be given up. */
  it('is left alone when the visitor picked photos for this folder', () => {
    const { settings } = visit([photo]);
    settings.photosView();

    settings.restoreFolderPreferences('share/abc/Docs');
    settings.settleDefaultView([note]);

    expect(settings.view).toBe('photos');
  });

  it('is left alone for an account, whose preference it is', () => {
    const { settings } = open({ user: { id: 'user-1' }, preference: 'photos' });

    settings.restoreFolderPreferences('Documents');
    settings.settleDefaultView([note]);

    expect(settings.view).toBe('photos');
  });
});

/**
 * `folderPreference.set` gave up without an account id, so a visitor's choice
 * was dropped and the view went back to the default at the next folder.
 */
describe('what a visitor chose for a folder', () => {
  it('is still there at the next move', async () => {
    const { settings } = open();
    settings.restoreFolderPreferences('share/abc/Docs');

    await settings.listView();

    settings.restoreFolderPreferences('share/abc/Other');
    expect(settings.view).toBe('grid');
    settings.restoreFolderPreferences('share/abc/Docs');
    expect(settings.view).toBe('list');
  });

  it('is still there when the page is opened again', async () => {
    const first = open();
    first.settings.restoreFolderPreferences('share/abc/Docs');
    await first.settings.tabView();

    const second = open();
    second.settings.restoreFolderPreferences('share/abc/Docs');

    expect(second.settings.view).toBe('tab');
  });

  it('is kept in this tab and nowhere else', async () => {
    const { settings, appSettings } = open();
    settings.restoreFolderPreferences('share/abc/Docs');

    await settings.photosView();

    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY))['share/abc/Docs']).toMatchObject({
      mode: 'photos',
    });
    expect(appSettings.save).not.toHaveBeenCalled();
  });

  it('beats the default for that folder and for that one only', async () => {
    const { settings } = open({ guestDefault: 'list' });
    settings.restoreFolderPreferences('share/abc/Docs');
    await settings.gridView();

    settings.restoreFolderPreferences('share/abc/Docs');
    expect(settings.view).toBe('grid');
    settings.restoreFolderPreferences('share/abc/Other');
    expect(settings.view).toBe('list');
  });

  it('is not kept when it is not a view', async () => {
    const { settings } = open();
    settings.restoreFolderPreferences('share/abc/Docs');

    await settings.setView('gallery-of-the-mind');

    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(settings.view).toBe('grid');
  });

  it('is not read as anything when the browser holds something else under its name', () => {
    sessionStorage.setItem(STORAGE_KEY, '{"share/abc/Docs":{"mode":"gallery"}, "x": 3}');
    const { settings } = open();

    settings.restoreFolderPreferences('share/abc/Docs');

    expect(settings.view).toBe('grid');
  });

  it('is nobody’s once an account signs in on this browser', async () => {
    const { settings } = open();
    settings.restoreFolderPreferences('share/abc/Docs');
    await settings.listView();

    useAuthStore().currentUser = { id: 'user-1' };
    useAppSettings().loaded = true;
    await nextTick();
    settings.restoreFolderPreferences('share/abc/Docs');

    expect(settings.view).toBe('grid');
  });

  it('is not what an account writes: its choices go to its settings', async () => {
    const { settings, appSettings } = open({ user: { id: 'user-1' } });
    settings.restoreFolderPreferences('Documents');

    await settings.listView();

    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(appSettings.save).toHaveBeenCalledWith({
      user: { folderView: { path: 'Documents', view: { mode: 'list' } } },
    });
  });
});

/**
 * A share's token is the capability to open it, and the paths kept here carry it.
 * They belong to the visit, not to the browser.
 */
describe('what a visit leaves behind', () => {
  const visitorChooses = async () => {
    const window = open();
    window.settings.restoreFolderPreferences(`share/${SHARE_TOKEN}/Docs`);
    await window.settings.listView();
    return window;
  };

  // Everything the browser holds, except the guest session itself — which is
  // the visit, in session storage, and goes with it.
  const everythingKept = () =>
    [localStorage, sessionStorage].flatMap((storage) =>
      Object.keys(storage)
        .filter((key) => !key.startsWith('guestSession'))
        .map((key) => `${key}=${storage.getItem(key)}`)
    );

  it('keeps no share token in anything that outlives the tab', async () => {
    await visitorChooses();

    expect(Object.keys(localStorage).map((key) => localStorage.getItem(key))).not.toEqual(
      expect.arrayContaining([expect.stringContaining(SHARE_TOKEN)])
    );
    expect(sessionStorage.getItem(STORAGE_KEY)).toContain(SHARE_TOKEN);
  });

  it('keeps no share token once the tab is gone', async () => {
    await visitorChooses();

    // A closed tab takes its session storage with it.
    sessionStorage.clear();
    const next = open();
    next.settings.restoreFolderPreferences(`share/${SHARE_TOKEN}/Docs`);

    expect(next.settings.view).toBe('grid');
    expect(everythingKept().filter((line) => line.includes(SHARE_TOKEN))).toEqual([]);
  });

  it('keeps no share token once an account has signed in', async () => {
    await visitorChooses();

    forgetGuestSession();
    useAuthStore().currentUser = { id: 'user-1' };
    await nextTick();

    expect(everythingKept().filter((line) => line.includes(SHARE_TOKEN))).toEqual([]);
  });

  it('keeps no share token once the server ended the guest session', async () => {
    await visitorChooses();

    forgetGuestSession();
    await nextTick();

    expect(everythingKept().filter((line) => line.includes(SHARE_TOKEN))).toEqual([]);
  });
});

/**
 * Signed out is not a visitor. An account whose session ran out is still looking
 * at its own folders, and what it chooses there is not the guest's to keep.
 */
describe('an account whose session ran out', () => {
  it('writes its private paths nowhere a visitor’s choices go', async () => {
    const { settings } = open({ user: { id: 'user-1' } });

    useAuthStore().currentUser = null;
    await nextTick();
    // Still on its own folder, which is where the page keeps it until it is told.
    settings.restoreFolderPreferences('Private/Payroll');
    await settings.listView();

    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('is not taken for a visitor when it looks at a share while signed out', async () => {
    const { settings } = open({ user: { id: 'user-1' } });
    useAuthStore().currentUser = null;
    await nextTick();
    settings.restoreFolderPreferences('share/abc/Docs');

    await settings.tabView();

    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
