import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestEnv } from '../helpers/env-test-utils.js';

/**
 * The administrator's choice of how many tabs a row may hold, written through
 * the route the settings page uses.
 *
 * The setting shipped with a page, a sanitiser and a reader — and no way in:
 * `PATCH /api/settings` answered 200 to `{ tabs: { maxOpen: 6 } }` and dropped
 * it, so the page saved nothing and `/api/features` went on saying ten. The
 * sanitiser's own tests could not see it, because the gap was in the route.
 *
 * So each case goes through the real routes and reads back what the browser
 * reads: the reply to the save, and `/api/features`.
 *
 * A value nobody offers is not refused: it is left out, as the sanitiser has
 * always done, and what was stored stays.
 */

let currentEnv;

afterEach(async () => {
  if (currentEnv) {
    await currentEnv.cleanup();
    currentEnv = null;
  }
});

const seed = async () => {
  currentEnv = await setupTestEnv({ tag: 'settings-tabs-' });
  const db = await currentEnv.requireFresh('src/services/db').getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, email_verified, username, display_name, roles, created_at, updated_at)
     VALUES ('u1','u@example.com',1,'u','U','["user"]', ?, ?)`
  ).run(now, now);
};

const buildApp = (roles) => {
  const settingsRoutes = currentEnv.requireFresh('src/routes/settings');
  const featuresRoutes = currentEnv.requireFresh('src/routes/features');
  const { errorHandler } = currentEnv.requireFresh('src/middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'u1', email: 'u@example.com', roles };
    next();
  });
  app.use('/api', settingsRoutes);
  app.use('/api', featuresRoutes);
  app.use(errorHandler);
  return app;
};

const maxOpen = async (app) => (await request(app).get('/api/features')).body.tabs.maxOpen;

describe('saving how many tabs a row may hold', () => {
  it('is stored, answered, and read back by the features the page loads', async () => {
    await seed();
    const app = buildApp(['admin']);
    expect(await maxOpen(app)).toBe(10);

    const saved = await request(app)
      .patch('/api/settings')
      .send({ tabs: { maxOpen: 15 } });

    expect(saved.status).toBe(200);
    expect(saved.body.tabs).toEqual({ maxOpen: 15 });
    expect(await maxOpen(app)).toBe(15);
    // Still there for a later request, which is what "saved" means.
    expect((await request(buildApp(['admin'])).get('/api/settings')).body.tabs).toEqual({
      maxOpen: 15,
    });
    expect(await maxOpen(buildApp(['user']))).toBe(15);
  });

  it('is refused to an account that is not an administrator, and changes nothing', async () => {
    await seed();
    const app = buildApp(['user']);

    const refused = await request(app)
      .patch('/api/settings')
      .send({ tabs: { maxOpen: 5 } });

    expect(refused.status).toBe(403);
    expect(await maxOpen(app)).toBe(10);
  });

  it('answers a value nobody offers with a save that leaves the default in place', async () => {
    await seed();
    const app = buildApp(['admin']);

    for (const asked of [7, 0, -5, 1000, 'lots', null]) {
      const response = await request(app)
        .patch('/api/settings')
        .send({ tabs: { maxOpen: asked } });
      expect(response.status).toBe(200);
      expect(response.body.tabs).toEqual({ maxOpen: 10 });
      expect(await maxOpen(app)).toBe(10);
    }
  });

  /** Left out, not stored: a drifted client must not undo what was chosen. */
  it('leaves a stored choice alone when the next value is one nobody offers', async () => {
    await seed();
    const app = buildApp(['admin']);
    await request(app)
      .patch('/api/settings')
      .send({ tabs: { maxOpen: 20 } });

    const response = await request(app)
      .patch('/api/settings')
      .send({ tabs: { maxOpen: 7 } });

    expect(response.status).toBe(200);
    expect(response.body.tabs).toEqual({ maxOpen: 20 });
    expect(await maxOpen(app)).toBe(20);
  });
});
