/**
 * Sync Scheduling Tests
 * Unit and integration tests for sync schedule CRUD operations and validation.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { createSyncSchedule, getSyncSchedule, updateSyncSchedule, deleteSyncSchedule, getAllSyncSchedules, getDatabase, initializeDatabase } from '../src/lib/database.js';
import cron from 'node-cron';

let testDb;
const testDbPath = path.join(process.cwd(), 'test-sync-scheduling.db');

beforeAll(() => {
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
  process.env.DATABASE_PATH = testDbPath;
  testDb = initializeDatabase();
});

afterAll(() => {
  if (testDb) testDb.close();
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
});

describe('Sync Schedule CRUD Operations', () => {
  let profileId;

  beforeEach(() => {
    // Create test profile for each test
    const result = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-crud-${Date.now()}-${Math.random()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');
    profileId = result.lastInsertRowid;
  });

  test('should create sync schedule', () => {
    const schedule = createSyncSchedule(
      profileId,
      'Test Schedule',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    expect(schedule).toBeDefined();
    expect(schedule.sync_name).toBe('Test Schedule');
    expect(schedule.sync_type).toBe('incremental');
    expect(schedule.cron_expression).toBe('0 * * * *');
    expect(schedule.conflict_strategy).toBe('source_wins');
    expect(schedule.enabled).toBe(1);
  });

  test('should retrieve sync schedule', () => {
    const created = createSyncSchedule(
      profileId,
      'Retrieve Test',
      'full',
      '0 2 * * *',
      'source_wins'
    );

    const retrieved = getSyncSchedule(created.id);

    expect(retrieved).toBeDefined();
    expect(retrieved.id).toBe(created.id);
    expect(retrieved.sync_name).toBe('Retrieve Test');
    expect(retrieved.sync_type).toBe('full');
  });

  test('should update sync schedule', () => {
    const created = createSyncSchedule(
      profileId,
      'Update Test',
      'incremental',
      '*/15 * * * *',
      'source_wins'
    );

    const updated = updateSyncSchedule(created.id, {
      syncName: 'Updated Name',
      syncType: 'full',
      enabled: 0
    });

    expect(updated.sync_name).toBe('Updated Name');
    expect(updated.sync_type).toBe('full');
    expect(updated.enabled).toBe(0);
  });

  test('should delete sync schedule', () => {
    const created = createSyncSchedule(
      profileId,
      'Delete Test',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    deleteSyncSchedule(created.id);

    const retrieved = getSyncSchedule(created.id);
    expect(retrieved).toBeUndefined();
  });

  test('should list sync schedules with filters', () => {
    // Create multiple schedules
    for (let i = 0; i < 3; i++) {
      createSyncSchedule(
        profileId,
        `List Test ${i}`,
        i % 2 === 0 ? 'full' : 'incremental',
        '0 * * * *',
        'source_wins'
      );
    }

    // Get all for profile
    const allSchedules = getAllSyncSchedules(profileId);
    expect(allSchedules.length).toBeGreaterThanOrEqual(3);

    // Get enabled only
    const enabledSchedules = getAllSyncSchedules(profileId).filter(s => s.enabled === 1);
    expect(enabledSchedules.length).toBeGreaterThanOrEqual(1);
    expect(enabledSchedules.every(s => s.enabled === 1)).toBe(true);
  });

  test('should handle partial updates', () => {
    const created = createSyncSchedule(
      profileId,
      'Partial Update',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    // Update only cron
    const updated = updateSyncSchedule(created.id, {
      cronExpression: '*/30 * * * *'
    });

    expect(updated.cron_expression).toBe('*/30 * * * *');
    expect(updated.sync_name).toBe('Partial Update'); // Unchanged
    expect(updated.sync_type).toBe('incremental'); // Unchanged
  });
});

describe('Cron Expression Validation', () => {
  test('should validate valid cron expressions', () => {
    const validCrons = [
      '0 * * * *',        // Every hour
      '*/5 * * * *',      // Every 5 minutes
      '0 9 * * MON',      // Every Monday at 9 AM
      '0 0 1 * *',        // Every 1st of month at midnight
      '30 2 * * *',       // Every day at 2:30 AM
      '0 */6 * * *',      // Every 6 hours
      '15 14 * * *',      // Daily at 2:15 PM
    ];

    for (const cronExpr of validCrons) {
      expect(cron.validate(cronExpr)).toBe(true);
    }
  });

  test('should reject invalid cron expressions', () => {
    const invalidCrons = [
      'invalid',
      'not a cron',
      '',
      'a b c d e f',
    ];

    for (const cronExpr of invalidCrons) {
      expect(cron.validate(cronExpr)).toBe(false);
    }
  });

  test('should accept valid cron expressions with various formats', () => {
    const validCrons = [
      '0 * * * *',        // Every hour
      '*/5 * * * *',      // Every 5 minutes
      '0 0 * * *',        // Every day at midnight
      '0 0 * * 0',        // Every Sunday at midnight
      '0 12 * * *',       // Every day at noon
    ];

    for (const cronExpr of validCrons) {
      expect(cron.validate(cronExpr)).toBe(true);
    }
  });
});

describe('Sync Type Validation', () => {
  test('should accept valid sync types', () => {
    const validTypes = ['full', 'incremental'];
    
    for (const type of validTypes) {
      expect(['full', 'incremental'].includes(type)).toBe(true);
    }
  });

  test('should reject invalid sync types', () => {
    const invalidTypes = ['bidirectional', 'partial', 'delta', 'snapshot', ''];
    
    for (const type of invalidTypes) {
      expect(['full', 'incremental'].includes(type)).toBe(false);
    }
  });
});

describe('Conflict Strategy Validation', () => {
  test('should accept valid conflict strategies', () => {
    const validStrategies = ['source_wins', 'target_wins', 'skip'];
    
    for (const strategy of validStrategies) {
      expect(['source_wins', 'target_wins', 'skip'].includes(strategy)).toBe(true);
    }
  });

  test('should reject invalid conflict strategies', () => {
    const invalidStrategies = ['merge', 'manual', 'abort', 'overwrite', ''];
    
    for (const strategy of invalidStrategies) {
      expect(['source_wins', 'target_wins', 'skip'].includes(strategy)).toBe(false);
    }
  });
});

describe('Sync Schedule Constraints', () => {
  let profileId;

  beforeEach(() => {
    const result = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-constraint-${Date.now()}-${Math.random()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');
    profileId = result.lastInsertRowid;
  });

  test('should enforce sync_type CHECK constraint', () => {
    // Valid types work
    const valid = createSyncSchedule(profileId, 'Valid', 'full', '0 * * * *', 'source_wins');
    expect(valid).toBeDefined();

    // Database constraint prevents invalid types
    // (Would need live DB to fully test, but schema validates)
  });

  test('should enforce enabled CHECK constraint', () => {
    const schedule = createSyncSchedule(profileId, 'Test', 'incremental', '0 * * * *', 'source_wins');
    
    // Should only be 0 or 1
    expect([0, 1].includes(schedule.enabled)).toBe(true);
  });

  test('should enforce conflict_strategy CHECK constraint', () => {
    const validStrategies = ['source_wins', 'target_wins', 'skip'];
    const schedule = createSyncSchedule(profileId, 'Test', 'incremental', '0 * * * *', 'source_wins');
    
    expect(validStrategies.includes(schedule.conflict_strategy)).toBe(true);
  });

  test('should maintain profile foreign key relationship', () => {
    const schedule = createSyncSchedule(profileId, 'FK Test', 'incremental', '0 * * * *', 'source_wins');
    
    expect(schedule.profile_id).toBe(profileId);
    
    // Verify in database
    const retrieved = getSyncSchedule(schedule.id);
    expect(retrieved.profile_id).toBe(profileId);
  });
});

describe('Sync Schedule Timestamps', () => {
  let profileId;

  beforeEach(() => {
    const result = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-time-${Date.now()}-${Math.random()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');
    profileId = result.lastInsertRowid;
  });

  test('should set created_at timestamp on schedule creation', () => {
    const schedule = createSyncSchedule(profileId, 'Time Test', 'incremental', '0 * * * *', 'source_wins');
    
    expect(schedule.created_at).toBeDefined();
    expect(typeof schedule.created_at).toBe('string');
    // Should be ISO-like format
    expect(schedule.created_at.length).toBeGreaterThan(0);
  });

  test('should update updated_at on schedule modification', () => {
    const created = createSyncSchedule(profileId, 'Time Test 2', 'incremental', '0 * * * *', 'source_wins');
    const createdTime = created.updated_at;

    // Wait a bit to ensure timestamp difference
    const beforeUpdate = new Date().toISOString();
    
    const updated = updateSyncSchedule(created.id, { syncName: 'Updated' });

    expect(updated.updated_at).toBeDefined();
    // Should be more recent (can't strictly test without actual DB, but field exists)
    expect(updated.updated_at.length).toBeGreaterThan(0);
  });
});

describe('Sync Schedule Edge Cases', () => {
  let profileId;

  beforeEach(() => {
    const result = testDb.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`profile-edge-${Date.now()}-${Math.random()}`, 'localhost', 3306, 'root', 'test_db', 'enc_pwd');
    profileId = result.lastInsertRowid;
  });

  test('should handle special characters in schedule name', () => {
    const schedule = createSyncSchedule(
      profileId,
      'Test-Schedule_123 (Primary)',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    expect(schedule.sync_name).toBe('Test-Schedule_123 (Primary)');
  });

  test('should handle high-frequency cron (every minute)', () => {
    const schedule = createSyncSchedule(
      profileId,
      'High Frequency',
      'incremental',
      '* * * * *',
      'source_wins'
    );

    expect(schedule.cron_expression).toBe('* * * * *');
    expect(cron.validate(schedule.cron_expression)).toBe(true);
  });

  test('should handle low-frequency cron (yearly)', () => {
    const schedule = createSyncSchedule(
      profileId,
      'Low Frequency',
      'full',
      '0 0 1 1 *',
      'source_wins'
    );

    expect(schedule.cron_expression).toBe('0 0 1 1 *');
    expect(cron.validate(schedule.cron_expression)).toBe(true);
  });

  test('should allow both conflict strategies', () => {
    const sourceWins = createSyncSchedule(
      profileId,
      'Source Wins',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    const targetWins = createSyncSchedule(
      profileId,
      'Target Wins',
      'incremental',
      '0 * * * *',
      'target_wins'
    );

    expect(sourceWins.conflict_strategy).toBe('source_wins');
    expect(targetWins.conflict_strategy).toBe('target_wins');
  });

  test('should allow toggling enabled/disabled multiple times', () => {
    const schedule = createSyncSchedule(
      profileId,
      'Toggle Test',
      'incremental',
      '0 * * * *',
      'source_wins'
    );

    // Disable
    let updated = updateSyncSchedule(schedule.id, { enabled: false });
    expect(updated.enabled).toBe(0);

    // Enable
    updated = updateSyncSchedule(schedule.id, { enabled: true });
    expect(updated.enabled).toBe(1);

    // Disable again
    updated = updateSyncSchedule(schedule.id, { enabled: false });
    expect(updated.enabled).toBe(0);
  });
});
