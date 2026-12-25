import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import session from 'express-session';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from '../src/lib/config.js';
import { initializeDatabase, getDatabase } from '../src/lib/database.js';
import { encrypt, hashPassword } from '../src/lib/security.js';
import { createErrorHandler } from '../src/lib/errorHandler.js';
import authRoutes from '../src/routes/auth.js';
import profileRoutes from '../src/routes/profiles.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const testDbPath = path.join(__dirname, 'test-admin-profile-visibility.db');

describe('Admin profile visibility (env-var admin)', () => {
  let app;
  let db;
  let adminUserId;
  let operatorUserId;
  let operatorCookie;

  let originalDbPath;

  beforeAll(() => {
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

    originalDbPath = config.databasePath;
    config.databasePath = testDbPath;
    initializeDatabase();
    db = getDatabase();

    // The env-var admin user is created by initializeDatabase() from
    // ADMIN_USERNAME / ADMIN_PASSWORD (defaults: admin / change-this-strong-password).
    const admin = db.prepare("SELECT id FROM users WHERE username = ?").get(
      process.env.ADMIN_USERNAME || 'admin'
    );
    adminUserId = admin.id;

    // Create an operator who owns profiles of their own.
    const operatorPasswordHash = hashPassword('operator-pass');
    const operator = db.prepare(
      "INSERT INTO users (username, password_hash, role, disabled) VALUES (?, ?, 'operator', 0)"
    ).run('operator-visibility', operatorPasswordHash);
    operatorUserId = operator.lastInsertRowid;

    const encrypted = encrypt('password');

    // Profile owned by the admin.
    db.prepare(
      `INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('admin-profile', 'localhost', 3306, 'root', 'admindb', 0, encrypted, adminUserId);

    // Two profiles owned by the operator.
    db.prepare(
      `INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('operator-profile-a', 'localhost', 3306, 'root', 'opdb-a', 0, encrypted, operatorUserId);
    db.prepare(
      `INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('operator-profile-b', 'localhost', 3306, 'root', 'opdb-b', 0, encrypted, operatorUserId);

    app = express();
    app.use(express.json());
    app.use(session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
      cookie: { secure: false }
    }));
    app.use('/api', authRoutes);
    app.use('/api', profileRoutes);
    app.use(createErrorHandler());
  });

  afterAll(() => {
    try { db.close(); } catch {}
    config.databasePath = originalDbPath;
    try { if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath); } catch {}
  });

  test('env-var admin can list all profiles including ones owned by other users', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({
      username: process.env.ADMIN_USERNAME || 'admin',
      password: process.env.ADMIN_PASSWORD || 'change-this-strong-password'
    });

    const res = await agent.get('/api/profiles');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const names = res.body.profiles.map((p) => p.name).sort();
    expect(names).toContain('admin-profile');
    expect(names).toContain('operator-profile-a');
    expect(names).toContain('operator-profile-b');
    expect(res.body.profiles).toHaveLength(3);
  });

  test('operator can only list their own profiles', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({
      username: 'operator-visibility',
      password: 'operator-pass'
    });

    const res = await agent.get('/api/profiles');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const names = res.body.profiles.map((p) => p.name).sort();
    expect(names).toEqual(['operator-profile-a', 'operator-profile-b']);
    expect(names).not.toContain('admin-profile');
  });
});
