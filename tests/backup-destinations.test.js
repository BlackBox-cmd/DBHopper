import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import path from 'path';
import fs from 'fs';
import { initializeDatabase, createBackupDestination, getBackupDestination, setBackupScheduleDestination, getBackupScheduleDestinations } from '../src/lib/database.js';
import { writeBackupToDestination } from '../src/services/backupDestinations.js';

let db;
const testDbPath = path.join(process.cwd(), 'test-backup-destinations.db');
const destinationDir = path.join(process.cwd(), 'test-backup-destination-files');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  fs.rmSync(destinationDir, { recursive: true, force: true });
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
});

afterAll(() => {
  if (db) db.close();
  fs.rmSync(destinationDir, { recursive: true, force: true });
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('stores destination configuration and copies local backups', async () => {
  const destination = createBackupDestination(`Local ${Date.now()}`, 'local', { directory: destinationDir });
  fs.mkdirSync(destinationDir, { recursive: true });
  const sourcePath = path.join(destinationDir, 'source.sql.gz');
  fs.writeFileSync(sourcePath, 'backup-content');
  const result = await writeBackupToDestination(sourcePath, destination);
  expect(result.objectPath).toBe('source.sql.gz');
  expect(fs.readFileSync(path.join(destinationDir, result.objectPath), 'utf8')).toBe('backup-content');
  expect(getBackupDestination(destination.id).configuration.directory).toBe(destinationDir);
});

test('links required destinations to schedules', () => {
  const profile = db.prepare(`INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`backup-destination-profile-${Date.now()}`, 'localhost', 3306, 'user', 'db', 'encrypted');
  const schedule = db.prepare(`INSERT INTO backup_schedules (profile_id, name, cron_expression, retention_days) VALUES (?, ?, ?, ?)`)
    .run(profile.lastInsertRowid, `schedule-${Date.now()}`, '0 2 * * *', 30);
  const destination = createBackupDestination(`Schedule local ${Date.now()}`, 'local', { directory: destinationDir });
  setBackupScheduleDestination(schedule.lastInsertRowid, destination.id, true);
  expect(getBackupScheduleDestinations(schedule.lastInsertRowid)[0].required).toBe(1);
});
