import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import path from 'path';
import fs from 'fs';
import { initializeDatabase } from '../src/lib/database.js';
import { collectOperationalAlerts, sendDiscordAlert } from '../src/services/operationsAlerts.js';

let db;
const testDbPath = path.join(process.cwd(), 'test-operations-alerts.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('reports stale backup when no completed backups exist', () => {
  db.prepare('DELETE FROM backup_runs').run();
  expect(collectOperationalAlerts().some((alert) => alert.includes('No successful backup'))).toBe(true);
});

test('rejects non-Discord or malformed webhook URLs before network access', async () => {
  await expect(sendDiscordAlert(['test alert'], 'https://example.com/hook')).rejects.toThrow('Discord webhook URL is invalid');
});
