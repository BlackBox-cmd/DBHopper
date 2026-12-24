import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import { initializeDatabase } from '../src/lib/database.js';
import replicationRouter from '../src/routes/replication.js';
import express from 'express';

let db;
let app;
const testDbPath = path.join(process.cwd(), 'test-replication-routes.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { user: { id: 1, role: 'admin' } }; next(); });
  app.use(replicationRouter);
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

describe('Replication management routes', () => {
  let sourceProfileId;
  let targetProfileId;
  let groupId;

  beforeAll(() => {
    const insert = db.prepare(`INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password) VALUES (?, ?, ?, ?, ?, ?)`);
    const suffix = Date.now();
    sourceProfileId = insert.run(`route-source-${suffix}`, 'source', 3306, 'user', 'source_db', 'encrypted').lastInsertRowid;
    targetProfileId = insert.run(`route-target-${suffix}`, 'target', 3306, 'user', 'target_db', 'encrypted').lastInsertRowid;
  });

  test('creates a group and rejects using its source as target', async () => {
    const created = await request(app)
      .post('/replication/groups')
      .set('X-CSRF-Token', 'ignored')
      .send({ name: `Route group ${Date.now()}`, sourceProfileId, mode: 'scheduled', conflictPolicy: 'source_wins' });
    expect(created.status).toBe(201);
    groupId = created.body.group.id;

    const rejected = await request(app)
      .post(`/replication/groups/${groupId}/targets`)
      .set('X-CSRF-Token', 'ignored')
      .send({ targetName: 'Invalid target', profileId: sourceProfileId });
    expect(rejected.status).toBe(400);
  });

  test('adds a target and lists it with health', async () => {
    const response = await request(app)
      .post(`/replication/groups/${groupId}/targets`)
      .set('X-CSRF-Token', 'ignored')
      .send({ targetName: 'Reporting', profileId: targetProfileId, priority: 1 });
    expect(response.status).toBe(201);
    expect(response.body.target.target_name).toBe('Reporting');

    const list = await request(app).get(`/replication/groups/${groupId}/targets`);
    expect(list.status).toBe(200);
    expect(list.body.targets).toHaveLength(1);
    expect(list.body.targets[0].health).toBeNull();
  });
});
