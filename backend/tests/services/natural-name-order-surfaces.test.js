import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import fsp from 'node:fs/promises';
import express from 'express';
import request from 'supertest';
import { setupTestEnv } from '../helpers/env-test-utils.js';

/**
 * The same folder, in the same order on every surface (nxzai#508).
 *
 * The file list orders `9` before `10`; the server surfaces below sorted with
 * a bare `localeCompare`, which puts `10` first, so one folder read differently
 * from one screen to the next. Each case here drives one surface with names
 * whose plain-text and natural orders differ.
 */

const NAMES = ['v10', 'v9', 'v2'];
const NATURAL = ['v2', 'v9', 'v10'];

let env;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

describe('an archive listing', () => {
  it('orders files and folders naturally', () => {
    const { levelOf } = require('../../src/services/archiveBrowseService');
    const entries = [
      ...NAMES.map((n) => ({ path: `${n}.txt`, isDirectory: false })),
      ...NAMES.map((n) => ({ path: `d${n}`, isDirectory: true })),
    ];
    const { entries: level } = levelOf(entries, '');
    expect(level.map((e) => e.name)).toEqual([
      ...NATURAL.map((n) => `d${n}`),
      ...NATURAL.map((n) => `${n}.txt`),
    ]);
  });

  it('is the same whichever order the archive stored the entries in', () => {
    const { levelOf } = require('../../src/services/archiveBrowseService');
    const files = ['f02.txt', 'f2.txt', 'F2.txt'].map((n) => ({ path: n, isDirectory: false }));
    const names = (list) => levelOf(list, '').entries.map((e) => e.name);
    expect(names([...files].reverse())).toEqual(names(files));
  });
});

describe('the walk an archive of a folder is built from', () => {
  it('visits a folder naturally', async () => {
    env = await setupTestEnv({
      tag: 'natural-archive-',
      modules: [
        'src/config/env',
        'src/config/index',
        'src/services/accessManager',
        'src/services/archiveTree',
      ],
    });
    const folder = path.join(env.volumeDir, 'Docs');
    await fsp.mkdir(folder, { recursive: true });
    for (const name of NAMES) await fsp.writeFile(path.join(folder, `${name}.txt`), name);

    const { collectArchiveEntries } = env.requireFresh('src/services/archiveTree');
    const stats = await fsp.lstat(folder);
    const { entries } = await collectArchiveEntries({ user: { id: 'admin', roles: ['admin'] } }, [
      { absolutePath: folder, logicalPath: 'Docs', entryName: 'Docs', stats },
    ]);

    expect(entries.map((entry) => entry.name).filter((name) => name.endsWith('.txt'))).toEqual(
      NATURAL.map((n) => `Docs/${n}.txt`)
    );
  });
});

describe('browsing for a folder to assign', () => {
  it('lists folders naturally', async () => {
    env = await setupTestEnv({ tag: 'natural-volumes-', env: { USER_VOLUMES: 'true' } });
    const dir = path.join(env.volumeDir, 'Media');
    for (const name of NAMES) await fsp.mkdir(path.join(dir, name), { recursive: true });

    const routes = env.requireFresh('src/routes/userVolumes');
    const { errorHandler } = env.requireFresh('src/middleware/errorHandler');
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 'admin-1', roles: ['admin'] };
      next();
    });
    app.use('/api', routes);
    app.use(errorHandler);

    const response = await request(app).get('/api/admin/browse-directories').query({ path: dir });

    expect(response.status).toBe(200);
    expect(response.body.directories.map((d) => d.name)).toEqual(NATURAL);
  });
});

describe('search results', () => {
  const searchFor = async (files, term) => {
    env = await setupTestEnv({
      tag: 'natural-search-',
      env: { SEARCH_RIPGREP: 'true', SEARCH_DEEP: 'true' },
    });
    const db = await env.requireFresh('src/services/db').getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (id, email, email_verified, username, display_name, roles, created_at, updated_at)
       VALUES ('u1', 'u@example.com', 1, 'u', 'U', '["admin"]', ?, ?)`
    ).run(now, now);
    const docs = path.join(env.volumeDir, 'Docs');
    for (const file of files) {
      await fsp.mkdir(path.dirname(path.join(docs, file)), { recursive: true });
      await fsp.writeFile(path.join(docs, file), 'plain');
    }
    const searchRoutes = env.requireFresh('src/routes/search');
    const { errorHandler } = env.requireFresh('src/middleware/errorHandler');
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 'u1', email: 'u@example.com', roles: ['admin'] };
      next();
    });
    app.use('/api', searchRoutes);
    app.use(errorHandler);
    const response = await request(app).get('/api/search').query({ q: term });
    expect(response.status).toBe(200);
    return (response.body.items || []).map((item) => `${item.path}/${item.name}`);
  };

  // Same length, same rank: only the name's own order decides.
  it('orders names of one length naturally', async () => {
    const found = await searchFor(['a10b-note.txt', 'a9bb-note.txt'], 'note');
    expect(found.filter((p) => p.includes('-note'))).toEqual([
      'Docs/a9bb-note.txt',
      'Docs/a10b-note.txt',
    ]);
  });

  // Same name in two folders: the path decides, and it is natural too.
  it('orders copies of one name by a natural path', async () => {
    const found = await searchFor(['d10/report.txt', 'd9/report.txt'], 'report');
    expect(found.filter((p) => p.endsWith('report.txt'))).toEqual([
      'Docs/d9/report.txt',
      'Docs/d10/report.txt',
    ]);
  });

  it('orders what was found by its contents by a natural path', async () => {
    const found = await searchFor(['d10/x.txt', 'd9/y.txt', 'd2/z.txt'], 'plain');
    expect(found.filter((p) => p.endsWith('.txt'))).toEqual([
      'Docs/d2/z.txt',
      'Docs/d9/y.txt',
      'Docs/d10/x.txt',
    ]);
  });
});
