import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestEnv } from '../helpers/env-test-utils.js';

/**
 * The view somebody with no account opens a public share in (#15).
 *
 * `defaultView` was only ever an account's preference, read through
 * `/api/settings` — a request a visitor holding a share link never makes — so
 * an administrator had no way to say what a shared folder should look like.
 *
 * It reaches the visitor through `/api/features`, which is public and is
 * already answered under a share's own prefix. The environment's
 * `GUEST_DEFAULT_VIEW` is the floor and locks the setting, Settings decides when
 * the environment did not, and an installation that said nothing gets the grid.
 */

let envContext;

afterEach(async () => {
  if (envContext) await envContext.cleanup();
  envContext = null;
});

const seed = async (env = {}, stored = null) => {
  envContext = await setupTestEnv({ tag: 'guest-default-view-', env });
  const dbService = envContext.requireFresh('src/services/db');
  await dbService.getDb();
  if (stored) {
    // What Settings held before the environment spoke, written beneath the route.
    await envContext
      .requireFresh('src/services/settingsService')
      .setSystemSetting('system', 'guest', stored);
  }
  await envContext.requireFresh('src/services/featureSwitches').load();
};

const buildApp = (user = { id: 'admin-1', email: 'a@example.com', roles: ['admin'] }) => {
  const settingsRoutes = envContext.requireFresh('src/routes/settings');
  const featuresRoutes = envContext.requireFresh('src/routes/features');
  const { errorHandler } = envContext.requireFresh('src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.use('/api', settingsRoutes);
  app.use('/api', featuresRoutes);
  // A share's own prefix, which a visitor with no account is held to.
  app.use('/api/share/:shareToken', featuresRoutes);
  app.use(errorHandler);
  return app;
};

const guest = async (app, prefix = '/api') =>
  (await request(app).get(`${prefix}/features`)).body.guest;
const patch = (app, body) => request(app).patch('/api/settings').send(body);

describe('what a visitor with no account opens a share in', () => {
  it('is the grid when nothing is configured', async () => {
    await seed();

    expect(await guest(buildApp())).toEqual({ defaultView: 'grid', lockedBy: null });
  });

  it('follows the setting when the environment said nothing', async () => {
    await seed();
    const app = buildApp();

    const response = await patch(app, { guest: { defaultView: 'photos' } });
    expect(response.status).toBe(200);
    expect(response.body.guest).toEqual({ defaultView: 'photos' });

    expect(await guest(app)).toEqual({ defaultView: 'photos', lockedBy: null });
  });

  it('is answered under a share’s own prefix, which a visitor reaches', async () => {
    await seed();
    const app = buildApp();
    await patch(app, { guest: { defaultView: 'list' } });

    expect(await guest(app, '/api/share/abc123')).toEqual({ defaultView: 'list', lockedBy: null });
  });

  it('goes back to the grid when the choice is cleared', async () => {
    await seed();
    const app = buildApp();
    await patch(app, { guest: { defaultView: 'tab' } });

    expect((await patch(app, { guest: { defaultView: null } })).status).toBe(200);

    expect(await guest(app)).toEqual({ defaultView: 'grid', lockedBy: null });
  });

  it('is decided by GUEST_DEFAULT_VIEW over what Settings holds, and says which', async () => {
    await seed({ GUEST_DEFAULT_VIEW: 'photos' }, { defaultView: 'list' });

    expect(await guest(buildApp())).toEqual({
      defaultView: 'photos',
      lockedBy: 'GUEST_DEFAULT_VIEW',
    });
  });

  it('is decided by the environment even when Settings holds nothing', async () => {
    await seed({ GUEST_DEFAULT_VIEW: ' List ' });

    expect(await guest(buildApp())).toEqual({
      defaultView: 'list',
      lockedBy: 'GUEST_DEFAULT_VIEW',
    });
  });

  it('refuses to be moved while the environment decides, and names the variable', async () => {
    await seed({ GUEST_DEFAULT_VIEW: 'photos' }, { defaultView: 'list' });
    const app = buildApp();

    const response = await patch(app, { guest: { defaultView: 'grid' } });

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain('GUEST_DEFAULT_VIEW');
    expect((await guest(app)).defaultView).toBe('photos');
    // Nor was it stored behind the environment's back: the setting still holds
    // what it did, for the day the variable is removed.
    const stored = await envContext
      .requireFresh('src/services/settingsService')
      .getSystemSettings();
    expect(stored.guest.defaultView).toBe('list');
  });

  it('leaves the choice to Settings when the variable is not one of the four views', async () => {
    // Not a decision: a typo must not quietly decide the grid for everybody.
    await seed({ GUEST_DEFAULT_VIEW: 'gallery' });
    const app = buildApp();

    expect(await guest(app)).toEqual({ defaultView: 'grid', lockedBy: null });
    expect((await patch(app, { guest: { defaultView: 'list' } })).status).toBe(200);
    expect((await guest(app)).defaultView).toBe('list');
  });

  it('refuses a view it does not have, rather than reading it as the grid', async () => {
    await seed();
    const app = buildApp();
    await patch(app, { guest: { defaultView: 'list' } });

    for (const asked of ['gallery', 'GRID', '', 7, true, {}, []]) {
      const response = await patch(app, { guest: { defaultView: asked } });
      expect(response.status, JSON.stringify(asked)).toBe(400);
    }

    // The one before the mistakes is still the one in force.
    expect((await guest(app)).defaultView).toBe('list');
  });

  it('is an administrator’s to set', async () => {
    await seed();
    const app = buildApp({ id: 'user-1', email: 'u@example.com', roles: ['user'] });

    const response = await patch(app, { guest: { defaultView: 'photos' } });

    expect(response.status).toBe(403);
    expect((await guest(app)).defaultView).toBe('grid');
  });

  it('is shown to an administrator and not to an account', async () => {
    await seed({}, { defaultView: 'tab' });

    const asAdmin = await request(buildApp()).get('/api/settings');
    expect(asAdmin.body.guest).toEqual({ defaultView: 'tab' });

    const asUser = await request(
      buildApp({ id: 'user-1', email: 'u@example.com', roles: ['user'] })
    ).get('/api/settings');
    expect(asUser.body.guest).toBeUndefined();
  });
});

describe('what Settings holds for visitors', () => {
  it('keeps one of the four views and nothing else', async () => {
    envContext = await setupTestEnv({ tag: 'guest-default-view-service-' });
    const { sanitizeGuest, VIEW_MODES } = envContext.requireFresh('src/services/settingsService');

    for (const view of VIEW_MODES)
      expect(sanitizeGuest({ defaultView: view })).toEqual({ defaultView: view });
    for (const nothing of [undefined, null, {}, 'grid', 7, { defaultView: 'gallery' }]) {
      expect(sanitizeGuest(nothing)).toEqual({ defaultView: null });
    }
    expect(() => sanitizeGuest({ defaultView: 'gallery' }, { strict: true })).toThrow();
    expect(sanitizeGuest({ defaultView: null }, { strict: true })).toEqual({ defaultView: null });
  });
});

describe('how the environment is read', () => {
  const read = async (value) => {
    envContext = await setupTestEnv({
      tag: 'guest-default-view-env-',
      env: { GUEST_DEFAULT_VIEW: value },
    });
    return {
      env: envContext.requireFresh('src/config/env'),
      config: envContext.requireFresh('src/config/index'),
    };
  };

  it('counts only one of the four views as a decision, however it is written', async () => {
    const { env, config } = await read(' Photos ');
    expect(env.GUEST_DEFAULT_VIEW_SET).toBe(true);
    expect(config.guest.defaultView).toBe('photos');
  });

  it('does not count anything else, so a typo decides nothing', async () => {
    for (const value of ['gallery', 'columns', '', '   ']) {
      const { env, config } = await read(value);
      expect(env.GUEST_DEFAULT_VIEW_SET, JSON.stringify(value)).toBe(false);
      expect(config.guest.defaultView, JSON.stringify(value)).toBeNull();
      await envContext.cleanup();
      envContext = null;
    }
  });
});

/**
 * `/api/features` is the one public door, asked on every page load, and what it
 * says about tabs, uploads and the visitors' view all comes from one set of
 * settings: read once, however many answers are made of it.
 */
describe('the settings behind /api/features', () => {
  const askWith = async (env, read) => {
    await seed(env);
    const service = envContext.requireFresh('src/services/settingsService');
    const real = service.getSystemSettings;
    const calls = { count: 0 };
    service.getSystemSettings = (...args) => {
      calls.count += 1;
      return read ? read(real, ...args) : real(...args);
    };
    const routes = envContext.requireFresh('src/routes/features');
    const app = express();
    app.use('/api', routes);
    const response = await request(app).get('/api/features');
    return { response, calls };
  };

  it('are read once for the whole answer', async () => {
    const { response, calls } = await askWith({});

    expect(response.status).toBe(200);
    // One for the route — tabs, uploads and the visitors' view — and one each
    // for the trash and the versions, which read the section that is theirs.
    expect(calls.count).toBe(3);
  });

  it('are fallen back from together when they cannot be read', async () => {
    const { response } = await askWith({}, async () => {
      throw new Error('database is locked');
    });

    expect(response.status).toBe(200);
    expect(response.body.tabs).toEqual({ maxOpen: 10 });
    expect(response.body.uploads.chunkedEnabled).toBe(false);
    expect(response.body.guest).toEqual({ defaultView: 'grid', lockedBy: null });
  });

  it('leave the environment’s answer standing when they cannot be read', async () => {
    const { response } = await askWith({ GUEST_DEFAULT_VIEW: 'photos' }, async () => {
      throw new Error('database is locked');
    });

    expect(response.body.guest).toEqual({ defaultView: 'photos', lockedBy: 'GUEST_DEFAULT_VIEW' });
  });
});
