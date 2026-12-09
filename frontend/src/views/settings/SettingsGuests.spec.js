import { reactive } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import en from '@/i18n/locales/en.json';

/**
 * What somebody with no account sees when they open a public share.
 *
 * One choice, the view a shared folder opens in. `GUEST_DEFAULT_VIEW` decides it
 * for everybody when it is set, and the page then shows it and says which
 * variable is in the way instead of offering a control that does nothing.
 */

const features = { guestDefaultView: 'grid', guestDefaultViewLockedBy: null };
// What the server stored, which is what the page shows when nothing decides.
const appSettings = reactive({ systemSettings: { guest: { defaultView: null } } });
const saved = async (partial) => {
  appSettings.systemSettings.guest = { defaultView: partial.guest.defaultView };
};
const save = vi.fn(saved);
appSettings.save = save;

vi.mock('@/stores/features', () => ({ useFeaturesStore: () => features }));
vi.mock('@/stores/appSettings', () => ({ useAppSettings: () => appSettings }));

import SettingsGuests from './SettingsGuests.vue';

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } });

let wrapper = null;

const show = () => {
  wrapper = mount(SettingsGuests, { global: { plugins: [i18n] } });
  return wrapper;
};

const chooser = () => wrapper.get('[data-testid="guests-default-view"]');

beforeEach(() => {
  features.guestDefaultView = 'grid';
  features.guestDefaultViewLockedBy = null;
  appSettings.systemSettings.guest = { defaultView: null };
  save.mockReset();
  save.mockImplementation(saved);
});

describe('the view a shared folder opens in for visitors', () => {
  it('offers nothing chosen and the four views, and shows the one stored', () => {
    appSettings.systemSettings.guest = { defaultView: 'photos' };
    features.guestDefaultView = 'photos';
    show();

    expect(
      chooser()
        .findAll('option')
        .map((option) => option.attributes('value'))
    ).toEqual(['', 'grid', 'list', 'tab', 'photos']);
    expect(chooser().element.value).toBe('photos');
  });

  it('shows nothing chosen when nothing is stored, whatever view is in force', () => {
    show();

    expect(chooser().element.value).toBe('');
  });

  it('saves the one chosen, and shows it straight away', async () => {
    show();

    await chooser().setValue('list');
    await flushPromises();

    expect(save).toHaveBeenCalledWith({ guest: { defaultView: 'list' } });
    expect(features.guestDefaultView).toBe('list');
  });

  /** A choice somebody made is one they can take back: the server accepts null. */
  it('takes a choice back, which sends null and puts the grid in force', async () => {
    appSettings.systemSettings.guest = { defaultView: 'photos' };
    features.guestDefaultView = 'photos';
    show();

    await chooser().setValue('');
    await flushPromises();

    expect(save).toHaveBeenCalledWith({ guest: { defaultView: null } });
    expect(features.guestDefaultView).toBe('grid');
    expect(chooser().element.value).toBe('');
  });

  it('does not offer to take back what the environment decided', () => {
    features.guestDefaultViewLockedBy = 'GUEST_DEFAULT_VIEW';
    show();

    expect(chooser().find('option[value=""]').exists()).toBe(false);
  });

  it('saves nothing when the same view is chosen again', async () => {
    appSettings.systemSettings.guest = { defaultView: 'grid' };
    show();

    await chooser().setValue('grid');
    await flushPromises();

    expect(save).not.toHaveBeenCalled();
  });

  it('saves nothing when nothing is chosen again', async () => {
    show();

    await chooser().setValue('');
    await flushPromises();

    expect(save).not.toHaveBeenCalled();
  });

  /** A page that shows a value the server never took is a page that lies. */
  it('leaves the view alone when the server refuses', async () => {
    save.mockRejectedValue(new Error('nope'));
    show();

    await chooser().setValue('photos');
    await flushPromises();

    expect(features.guestDefaultView).toBe('grid');
  });

  it('is shown and locked when the environment decided, naming the variable', async () => {
    features.guestDefaultView = 'tab';
    features.guestDefaultViewLockedBy = 'GUEST_DEFAULT_VIEW';
    show();

    expect(chooser().element.disabled).toBe(true);
    expect(chooser().element.value).toBe('tab');
    expect(wrapper.get('[data-testid="guests-default-view-locked"]').text()).toContain(
      'GUEST_DEFAULT_VIEW'
    );

    // A disabled control sends nothing by itself; what is asked is that a change
    // that gets through anyway is still not saved.
    chooser().element.value = 'list';
    chooser().element.dispatchEvent(new Event('change'));
    await flushPromises();
    expect(save).not.toHaveBeenCalled();
    expect(features.guestDefaultView).toBe('tab');
  });

  it('says nothing about a variable when none decided', () => {
    show();

    expect(chooser().element.disabled).toBe(false);
    expect(wrapper.find('[data-testid="guests-default-view-locked"]').exists()).toBe(false);
  });
});
