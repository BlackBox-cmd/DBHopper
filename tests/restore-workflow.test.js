import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import path from 'path';
import fs from 'fs';
import { initializeDatabase, createRestoreRun, updateRestoreRun, getRestoreRun } from '../src/lib/database.js';
import { restoreBackup } from '../src/services/restoreRunner.js';

let db;
const testDbPath = path.join(process.cwd(), 'test-restore-workflow.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('requires explicit target confirmation before restore', async () => {
  const profile = db.prepare(`INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`restore-profile-${Date.now()}`, 'localhost', 3306, 'user', 'db', 'encrypted');
  const backup = db.prepare(`INSERT INTO backup_runs (profile_id, status, file_path) VALUES (?, 'completed', ?)`)
    .run(profile.lastInsertRowid, 'missing.sql.gz');

  await expect(restoreBackup(backup.lastInsertRowid, profile.lastInsertRowid, { confirmTarget: false }))
    .rejects.toThrow('Explicit target confirmation is required');
});

test('tracks restore status transitions', () => {
  const profile = db.prepare(`INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`restore-profile-status-${Date.now()}`, 'localhost', 3306, 'user', 'db', 'encrypted');
  const backup = db.prepare(`INSERT INTO backup_runs (profile_id, status, file_path) VALUES (?, 'completed', ?)`)
    .run(profile.lastInsertRowid, 'backup.sql.gz');
  const run = createRestoreRun(backup.lastInsertRowid, profile.lastInsertRowid);
  expect(updateRestoreRun(run.id, 'completed', { checksumValid: 1 }).status).toBe('completed');
  expect(getRestoreRun(run.id).checksum_valid).toBe(1);
});
