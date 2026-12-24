import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import path from 'path';
import fs from 'fs';
import {
  initializeDatabase,
  createReplicationGroup,
  getReplicationGroup,
  addReplicationTarget,
  getReplicationTargets,
  createReplicationJob,
  updateReplicationJob,
  upsertReplicationCheckpoint,
  getReplicationCheckpoint,
  upsertReplicationHealth,
  getReplicationHealth,
} from '../src/lib/database.js';

let db;
const testDbPath = path.join(process.cwd(), 'test-replication-schema.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
  process.env.DBHOPPER_DATABASE_PATH = testDbPath;
  db = initializeDatabase();
});

afterAll(() => {
  if (db) db.close();
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
});

describe('Replication schema helpers', () => {
  let sourceProfileId;
  let targetProfileId;
  let group;

  beforeAll(() => {
    const insertProfile = db.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    sourceProfileId = insertProfile.run('replication-source-' + Date.now(), 'source', 3306, 'replicator', 'source_db', 'encrypted').lastInsertRowid;
    targetProfileId = insertProfile.run('replication-target-' + Date.now(), 'target', 3306, 'replicator', 'target_db', 'encrypted').lastInsertRowid;
    group = createReplicationGroup(`Primary group ${Date.now()}`, sourceProfileId);
  });

  test('creates a group and multiple targets', () => {
    expect(getReplicationGroup(group.id).mode).toBe('scheduled');

    addReplicationTarget(group.id, targetProfileId, 'Reporting replica', 1);
    const targets = getReplicationTargets(group.id);

    expect(targets).toHaveLength(1);
    expect(targets[0].target_name).toBe('Reporting replica');
    expect(targets[0].enabled).toBe(1);
  });

  test('tracks jobs, checkpoints, and health independently per target', () => {
    const target = getReplicationTargets(group.id)[0];
    const job = createReplicationJob(group.id, target.id, `replication-test-job-${Date.now()}`, 'initial');

    expect(updateReplicationJob(job.job_id, 'done', { rowsSynced: 12 })).toMatchObject({
      status: 'done',
      rows_synced: 12,
    });

    expect(upsertReplicationCheckpoint(target.id, {
      sourcePosition: 'mysql-bin.000001:42',
      sourceTimestamp: '2026-12-24T00:00:00.000Z',
      checksum: 'abc123',
    })).toMatchObject({ source_position: 'mysql-bin.000001:42', checksum: 'abc123' });
    expect(getReplicationCheckpoint(target.id).source_timestamp).toBe('2026-12-24T00:00:00.000Z');

    expect(upsertReplicationHealth(target.id, { status: 'healthy', lagSeconds: 3 })).toMatchObject({
      status: 'healthy',
      lag_seconds: 3,
    });
    expect(getReplicationHealth(target.id).status).toBe('healthy');
  });
});
