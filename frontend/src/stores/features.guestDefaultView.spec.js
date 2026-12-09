import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

/**
 * The view somebody with no account opens a public share in, as the server says
 * it. It comes with the features — the one answer a visitor is given before
 * they have done anything — and not with the settings, which they never ask for.
 * Anything unclear reads as the grid, the view everybody had first.
 */

const fetchFeatures = vi.fn();

vi.mock('@/api', () => ({
  fetchFeatures: (...args) => fetchFeatures(...args),
}));

import { useFeaturesStore } from './features';

beforeEach(() => {
  setActivePinia(createPinia());
  fetchFeatures.mockReset();
});

describe('features store: the view a visitor starts in', () => {
  it('is the grid until the server has said', () => {
    const store = useFeaturesStore();

    expect(store.guestDefaultView).toBe('grid');
    expect(store.guestDefaultViewLockedBy).toBeNull();
  });

  it('keeps each of the four views the server names', async () => {
    for (const view of ['grid', 'list', 'tab', 'photos']) {
      setActivePinia(createPinia());
      fetchFeatures.mockResolvedValue({ guest: { defaultView: view, lockedBy: null } });

      const store = useFeaturesStore();
      await store.initialize();

      expect(store.guestDefaultView).toBe(view);
    }
  });

  it('keeps which variable decided it', async () => {
    fetchFeatures.mockResolvedValue({
      guest: { defaultView: 'photos', lockedBy: 'GUEST_DEFAULT_VIEW' },
    });

    const store = useFeaturesStore();
    await store.initialize();

    expect(store.guestDefaultViewLockedBy).toBe('GUEST_DEFAULT_VIEW');
  });

  it('reads anything that is not one of the four as the grid', async () => {
    for (const guest of [undefined, {}, { defaultView: 'gallery' }, { defaultView: 3 }]) {
      setActivePinia(createPinia());
      fetchFeatures.mockResolvedValue({ guest });

      const store = useFeaturesStore();
      await store.initialize();

      expect(store.guestDefaultView).toBe('grid');
    }
  });

  /** A server that cannot be reached must not leave the last answer in force. */
  it('goes back to the grid when the server cannot be asked', async () => {
    fetchFeatures.mockResolvedValueOnce({
      guest: { defaultView: 'photos', lockedBy: 'GUEST_DEFAULT_VIEW' },
    });
    const store = useFeaturesStore();
    await store.initialize();
    expect(store.guestDefaultView).toBe('photos');

    store.hasLoaded = false;
    fetchFeatures.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await store.initialize();

    expect(store.guestDefaultView).toBe('grid');
    expect(store.guestDefaultViewLockedBy).toBeNull();
  });
});
