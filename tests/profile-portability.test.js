import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import { initializeDatabase } from '../src/lib/database.js';
import settingsRouter from '../src/routes/settings.js';
import { hashPassword, encrypt } from '../src/lib/security.js';

let db;
let app;
const testDbPath = path.join(process.cwd(), 'test-profile-portability.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
  const user = db.prepare('SELECT id FROM users LIMIT 1').get();
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword('Test-password-1234'), user.id);
  app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => { req.session = { user: { id: user.id, role: 'admin' } }; next(); });
  app.use(settingsRouter);
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('exports encrypted profiles without plaintext credentials and imports them', async () => {
  db.prepare(`INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`portable-${Date.now()}`, 'mysql.example.test', 3306, 'dbuser', 'appdb', encrypt('not-plaintext'));

  const exported = await request(app).post('/settings/profiles/export').send({ currentPassword: 'Test-password-1234' });
  expect(exported.status).toBe(200);
  expect(JSON.stringify(exported.body)).not.toContain('not-plaintext');
  expect(exported.body.format).toBe('dbhopper-profile-export');

  const profile = exported.body.profiles.find((entry) => entry.source.host === 'mysql.example.test');
  const imported = await request(app).post('/settings/profiles/import').send({ currentPassword: 'Test-password-1234', exportData: { ...exported.body, profiles: [{ ...profile, name: `${profile.name}-copy` }] } });
  expect([201, 409]).toContain(imported.status);
  expect(imported.body.ok).toBe(imported.status === 201);
});

test('rejects an export created with a different encryption key fingerprint', async () => {
  const response = await request(app).post('/settings/profiles/import').send({
    currentPassword: 'Test-password-1234',
    exportData: { format: 'dbhopper-profile-export', version: 1, credentialsIncluded: true, encryption: { keyFingerprint: 'wrong' }, profiles: [] },
  });
  expect(response.status).toBe(400);
});
