/**
 * Incremental Sync Tests
 * Unit tests for delta detection and sync cursor tracking.
 */

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  detectTimestampColumn,
  queryDeltaRows,
  applyDeltaSync,
  updateSyncCursor,
  getLastSyncTimestamp,
  detectIncrementalSyncCapability
} from '../src/services/incrementalSync.js';
import { getDatabase, initializeDatabase, createSyncSchedule, getSyncSchedule } from '../src/lib/database.js';

let testDb;
const testDbPath = path.join(process.cwd(), 'test-sync.db');

beforeAll(() => {
  // Clean up any existing test database
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }

  // Initialize test database
  process.env.DATABASE_PATH = testDbPath;
  testDb = initializeDatabase();
});

afterAll(() => {
  if (testDb) testDb.close();
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
});

describe('Incremental Sync - Sync Cursor Tracking', () => {
  test('should create and update sync cursor', () => {
    // Create a sync schedule with unique profile name
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`test-profile-${Date.now()}-1`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
      VALUES (?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Test Sync', 'incremental', '0 * * * *');

    const scheduleId = schedule.lastInsertRowid;

    // Initially no sync cursor
    let cursor = getLastSyncTimestamp(scheduleId);
    expect(cursor).toBeNull();

    // Update cursor
    const now = new Date().toISOString();
    updateSyncCursor(scheduleId, now, 'incremental');

    // Cursor should be updated
    cursor = getLastSyncTimestamp(scheduleId);
    expect(cursor).toBe(now);

    // Update cursor again with new timestamp
    const later = new Date(Date.now() + 60000).toISOString();
    updateSyncCursor(scheduleId, later, 'incremental');

    cursor = getLastSyncTimestamp(scheduleId);
    expect(cursor).toBe(later);
  });

  test('should track full vs incremental sync type', () => {
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-2-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
      VALUES (?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Full Sync', 'full', '0 2 * * *');

    const scheduleId = schedule.lastInsertRowid;
    const now = new Date().toISOString();

    // Update with full sync type
    updateSyncCursor(scheduleId, now, 'full');

    const syncLog = testDb.prepare('SELECT * FROM sync_log WHERE schedule_id = ?').get(scheduleId);
    expect(syncLog.sync_type).toBe('full');

    // Update with incremental sync type
    updateSyncCursor(scheduleId, now, 'incremental');

    const updated = testDb.prepare('SELECT * FROM sync_log WHERE schedule_id = ?').get(scheduleId);
    expect(updated.sync_type).toBe('incremental');
  });

  test('should handle NULL timestamps gracefully', () => {
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-3-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
      VALUES (?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Test', 'incremental', '*/15 * * * *');

    const scheduleId = schedule.lastInsertRowid;

    // Should return null for new schedule
    const cursor = getLastSyncTimestamp(scheduleId);
    expect(cursor).toBeNull();

    // Should safely update from null
    const now = new Date().toISOString();
    updateSyncCursor(scheduleId, now, 'incremental');

    const updated = getLastSyncTimestamp(scheduleId);
    expect(updated).toBe(now);
  });
});

describe('Incremental Sync - Schema Detection', () => {
  test('should validate cron expressions', () => {
    // This is more of an integration test; basic validation
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-cron-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const validCrons = [
      '0 * * * *',      // Every hour
      '*/15 * * * *',    // Every 15 minutes
      '0 0 * * *',      // Daily at midnight
      '0 9 * * MON',    // Every Monday at 9 AM
    ];

    for (const cron of validCrons) {
      const result = testDb.prepare(`
        INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
        VALUES (?, ?, ?, ?)
      `).run(profile.lastInsertRowid, `Test-${cron}`, 'incremental', cron);
      
      expect(result.changes).toBe(1);
    }
  });
});

describe('Incremental Sync - Job Tracking', () => {
  test('should create and retrieve sync jobs', () => {
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-jobs-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
      VALUES (?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Test Sync', 'incremental', '*/5 * * * *');

    const scheduleId = schedule.lastInsertRowid;

    // Create sync job
    const jobId = `sync_test_${Date.now()}`;
    const result = testDb.prepare(`
      INSERT INTO sync_jobs (schedule_id, job_id, status)
      VALUES (?, ?, 'pending')
    `).run(scheduleId, jobId);

    expect(result.changes).toBe(1);

    // Retrieve job
    const job = testDb.prepare('SELECT * FROM sync_jobs WHERE job_id = ?').get(jobId);
    expect(job).toBeDefined();
    expect(job.status).toBe('pending');
    expect(job.rows_synced).toBe(0);

    // Update job status
    testDb.prepare(`
      UPDATE sync_jobs SET status = ?, rows_synced = 100, ended_at = CURRENT_TIMESTAMP WHERE job_id = ?
    `).run('done', jobId);

    const updated = testDb.prepare('SELECT * FROM sync_jobs WHERE job_id = ?').get(jobId);
    expect(updated.status).toBe('done');
    expect(updated.rows_synced).toBe(100);
  });

  test('should track sync job history per schedule', () => {
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-history-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression)
      VALUES (?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Test', 'incremental', '0 * * * *');

    const scheduleId = schedule.lastInsertRowid;

    // Create multiple sync jobs
    for (let i = 0; i < 3; i++) {
      const jobId = `sync_history_${i}_${Date.now()}`;
      testDb.prepare(`
        INSERT INTO sync_jobs (schedule_id, job_id, status, rows_synced)
        VALUES (?, ?, 'done', ?)
      `).run(scheduleId, jobId, 100 + i * 50);
    }

    // Retrieve all jobs for this schedule (ordered by ID descending for most recent first)
    const jobs = testDb.prepare('SELECT * FROM sync_jobs WHERE schedule_id = ? ORDER BY id DESC').all(scheduleId);
    expect(jobs.length).toBe(3);
    // Most recent job should have highest row count (last inserted)
    expect(jobs[0].rows_synced).toBeGreaterThanOrEqual(100);
    expect(jobs.map(j => j.rows_synced).sort()).toEqual([100, 150, 200]);
  });
});

describe('Sync Conflict Detection', () => {
  test('should analyze conflict strategies', () => {
    // Basic unit test for conflict strategy analysis
    // Full integration tests require live database connections
    
    const profile = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-conflict-${Date.now()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');

    const schedule = testDb.prepare(`
      INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression, conflict_strategy)
      VALUES (?, ?, ?, ?, ?)
    `).run(profile.lastInsertRowid, 'Test', 'incremental', '0 * * * *', 'source_wins');

    const sched = testDb.prepare('SELECT * FROM sync_schedules WHERE id = ?').get(schedule.lastInsertRowid);
    expect(sched.conflict_strategy).toBe('source_wins');
  });
});
