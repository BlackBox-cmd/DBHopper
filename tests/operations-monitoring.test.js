import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import { initializeDatabase } from '../src/lib/database.js';
import replicationRouter from '../src/routes/replication.js';
import backupRouter from '../src/routes/backups.js';

let db;
let app;
const testDbPath = path.join(process.cwd(), 'test-operations-monitoring.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { user: { id: 1, role: 'admin' } }; next(); });
  app.use(replicationRouter);
  app.use(backupRouter);
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('returns replica, backup destination, and restore monitoring collections', async () => {
  const response = await request(app).get('/replication/monitoring');
  expect(response.status).toBe(200);
  expect(response.body.ok).toBe(true);
  expect(Array.isArray(response.body.targets)).toBe(true);
  expect(Array.isArray(response.body.backupDestinations)).toBe(true);
  expect(Array.isArray(response.body.backupRuns)).toBe(true);
});

test('returns backup and restore monitoring history', async () => {
  const response = await request(app).get('/backup-monitoring');
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ ok: true, backupRuns: [], destinationRuns: [], restoreRuns: [] });
});
