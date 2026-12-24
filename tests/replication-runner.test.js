import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import path from 'path';
import fs from 'fs';
import { initializeDatabase } from '../src/lib/database.js';
import { preflightReplica } from '../src/services/replicationRunner.js';

let db;
const testDbPath = path.join(process.cwd(), 'test-replication-runner.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

test('requires a valid replication group and target before execution', async () => {
  await expect(preflightReplica(999, 999)).rejects.toThrow('Replication group not found');
});
