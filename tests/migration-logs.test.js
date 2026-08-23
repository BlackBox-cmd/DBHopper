import {
  initializeDatabase,
  getDatabase,
  createMigrationLog,
  getMigrationLogsSince,
  getMigrationLogsLatest,
  getNextLogSequenceNumber,
  createMigrationRecord,
  getMigrationByJobId,
} from '../src/lib/database.js';
import { createJob, getJob } from '../src/services/migrationRunner.js';

describe('Migration Logs – Reconnectable Progress Persistence', () => {
  let db;
  let testJobId;

  beforeAll(() => {
    db = initializeDatabase();
  });

  beforeEach(() => {
    // Clean up logs from previous test
    testJobId = `test_job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    db.prepare('DELETE FROM migration_logs WHERE job_id = ?').run(testJobId);
    db.prepare('DELETE FROM migrations WHERE job_id = ?').run(testJobId);
    
    // Create the migration record so we can insert logs for it
    createMigrationRecord(testJobId, null, 'test_host', 'test_db', 'test_host2', 'test_db2');
  });

  describe('Database schema and functions', () => {
    test('migration_logs table should exist with correct columns', () => {
      const schema = db.prepare('PRAGMA table_info(migration_logs)').all();
      const columnNames = schema.map(col => col.name);
      expect(columnNames).toContain('id');
      expect(columnNames).toContain('job_id');
      expect(columnNames).toContain('sequence_number');
      expect(columnNames).toContain('log_type');
      expect(columnNames).toContain('message');
      expect(columnNames).toContain('timestamp');
      expect(columnNames).toContain('created_at');
    });

    test('should enforce UNIQUE constraint on (job_id, sequence_number)', () => {
      createMigrationLog(testJobId, 0, 'info', 'First log');
      expect(() => {
        createMigrationLog(testJobId, 0, 'info', 'Duplicate sequence');
      }).toThrow();
    });

    test('should have CASCADE DELETE on job_id foreign key', () => {
      const cascadeJobId = `cascade_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      createMigrationRecord(cascadeJobId, null, 'host1', 'db1', 'host2', 'db2');
      createMigrationLog(cascadeJobId, 0, 'start', 'Starting migration');
      
      db.prepare('DELETE FROM migrations WHERE job_id = ?').run(cascadeJobId);
      const logs = db.prepare('SELECT * FROM migration_logs WHERE job_id = ?').all(cascadeJobId);
      expect(logs).toHaveLength(0);
    });

    test('should have indexes for fast lookup', () => {
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='migration_logs'").all();
      const indexNames = indexes.map(idx => idx.name);
      expect(indexNames).toContain('idx_migration_logs_job_id');
      expect(indexNames).toContain('idx_migration_logs_sequence');
      expect(indexNames).toContain('idx_migration_logs_timestamp');
    });
  });

  describe('Log creation and persistence', () => {
    test('createMigrationLog should insert and return log entry', () => {
      const result = createMigrationLog(testJobId, 0, 'start', 'Starting migration');
      expect(result.id).toBeDefined();
      expect(result.job_id).toBe(testJobId);
      expect(result.sequence_number).toBe(0);
      expect(result.log_type).toBe('start');
      expect(result.message).toBe('Starting migration');
    });

    test('should support all log types', () => {
      const types = ['start', 'progress', 'success', 'error', 'warning', 'info', 'cancelled'];
      types.forEach((type, idx) => {
        const log = createMigrationLog(testJobId, idx, type, `Test ${type}`);
        expect(log.log_type).toBe(type);
      });
    });

    test('sequence numbers should be assigned correctly', () => {
      for (let i = 0; i < 5; i++) {
        const log = createMigrationLog(testJobId, i, 'info', `Log ${i}`);
        expect(log.sequence_number).toBe(i);
      }
    });

    test('logs should be persisted across queries', () => {
      createMigrationLog(testJobId, 0, 'start', 'First');
      createMigrationLog(testJobId, 1, 'progress', 'Second');
      
      const stored = db.prepare('SELECT * FROM migration_logs WHERE job_id = ? ORDER BY sequence_number').all(testJobId);
      expect(stored).toHaveLength(2);
      expect(stored[0].message).toBe('First');
      expect(stored[1].message).toBe('Second');
    });
  });

  describe('Retrieving logs by sequence range', () => {
    beforeEach(() => {
      for (let i = 0; i < 10; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log entry ${i}`);
      }
    });

    test('getMigrationLogsSince should return logs from specified sequence', () => {
      const logs = getMigrationLogsSince(testJobId, 5);
      expect(logs).toHaveLength(5);
      expect(logs[0].sequence_number).toBe(5);
      expect(logs[4].sequence_number).toBe(9);
    });

    test('getMigrationLogsSince(0) should return all logs', () => {
      const logs = getMigrationLogsSince(testJobId, 0);
      expect(logs).toHaveLength(10);
    });

    test('getMigrationLogsSince should return logs in ascending sequence order', () => {
      const logs = getMigrationLogsSince(testJobId, 3);
      for (let i = 0; i < logs.length - 1; i++) {
        expect(logs[i].sequence_number).toBeLessThan(logs[i + 1].sequence_number);
      }
    });

    test('getMigrationLogsSince should respect limit parameter', () => {
      const logs = getMigrationLogsSince(testJobId, 0, 3);
      expect(logs).toHaveLength(3);
      expect(logs[0].sequence_number).toBe(0);
      expect(logs[2].sequence_number).toBe(2);
    });

    test('getMigrationLogsSince with out-of-range sequence should return empty', () => {
      const logs = getMigrationLogsSince(testJobId, 999);
      expect(logs).toHaveLength(0);
    });

    test('getMigrationLogsSince with nonexistent jobId should return empty', () => {
      const logs = getMigrationLogsSince('nonexistent-job', 0);
      expect(logs).toHaveLength(0);
    });
  });

  describe('Retrieving latest logs', () => {
    test('getMigrationLogsLatest should return most recent logs', () => {
      for (let i = 0; i < 20; i++) {
        createMigrationLog(testJobId, i, 'info', `Log ${i}`);
      }
      
      const logs = getMigrationLogsLatest(testJobId, 5);
      expect(logs).toHaveLength(5);
      // Should be in ascending order
      expect(logs[0].sequence_number).toBe(15);
      expect(logs[4].sequence_number).toBe(19);
    });

    test('getMigrationLogsLatest default limit should be 50', () => {
      for (let i = 0; i < 100; i++) {
        createMigrationLog(testJobId, i, 'info', `Log ${i}`);
      }
      
      const logs = getMigrationLogsLatest(testJobId);
      expect(logs).toHaveLength(50);
      expect(logs[0].sequence_number).toBe(50);
    });

    test('getMigrationLogsLatest with fewer logs than limit should return all', () => {
      for (let i = 0; i < 3; i++) {
        createMigrationLog(testJobId, i, 'info', `Log ${i}`);
      }
      
      const logs = getMigrationLogsLatest(testJobId, 10);
      expect(logs).toHaveLength(3);
      expect(logs[0].sequence_number).toBe(0);
    });

    test('getMigrationLogsLatest should return logs in chronological order', () => {
      for (let i = 0; i < 10; i++) {
        createMigrationLog(testJobId, i, 'info', `Log ${i}`);
      }
      
      const logs = getMigrationLogsLatest(testJobId, 10);
      for (let i = 0; i < logs.length - 1; i++) {
        expect(logs[i].sequence_number).toBeLessThan(logs[i + 1].sequence_number);
      }
    });
  });

  describe('Next sequence number calculation', () => {
    test('getNextLogSequenceNumber should return 0 for empty job', () => {
      const next = getNextLogSequenceNumber(testJobId);
      expect(next).toBe(0);
    });

    test('getNextLogSequenceNumber should return max + 1', () => {
      for (let i = 0; i < 5; i++) {
        createMigrationLog(testJobId, i, 'info', `Log ${i}`);
      }
      const next = getNextLogSequenceNumber(testJobId);
      expect(next).toBe(5);
    });

    test('getNextLogSequenceNumber with gaps should return correct value', () => {
      createMigrationLog(testJobId, 0, 'info', 'First');
      createMigrationLog(testJobId, 2, 'info', 'Third');
      createMigrationLog(testJobId, 1, 'info', 'Second');
      const next = getNextLogSequenceNumber(testJobId);
      expect(next).toBe(3);
    });
  });

  describe('Migration job integration', () => {
    test('job should have nextLogSequence initialized', () => {
      const job = createJob();
      expect(job.nextLogSequence).toBe(0);
    });

    test('job nextLogSequence should increment with each log', () => {
      const job = createJob();
      expect(job.nextLogSequence).toBe(0);
      job.nextLogSequence++;
      expect(job.nextLogSequence).toBe(1);
      job.nextLogSequence++;
      expect(job.nextLogSequence).toBe(2);
    });
  });

  describe('Reconnect scenarios', () => {
    test('client missing 5 logs should catch up on reconnect', () => {
      // Simulate initial 10 logs
      for (let i = 0; i < 10; i++) {
        createMigrationLog(testJobId, i, 'progress', `Progress ${i}`);
      }
      
      // Client receives first 5, then disconnects (lastReceivedSeq = 4)
      const initialLogs = getMigrationLogsSince(testJobId, 0, 5);
      expect(initialLogs).toHaveLength(5);
      
      // On reconnect, fetch missed logs (from sequence 5 onwards)
      const missedLogs = getMigrationLogsSince(testJobId, 5);
      expect(missedLogs).toHaveLength(5);
      expect(missedLogs[0].sequence_number).toBe(5);
    });

    test('client missing 10 logs should catch up', () => {
      for (let i = 0; i < 25; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log ${i}`);
      }
      
      // Client received 0-14 (lastReceivedSeq = 14)
      const missedLogs = getMigrationLogsSince(testJobId, 15);
      expect(missedLogs).toHaveLength(10);
      expect(missedLogs[0].sequence_number).toBe(15);
      expect(missedLogs[9].sequence_number).toBe(24);
    });

    test('client missing 20 logs should catch up', () => {
      for (let i = 0; i < 50; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log ${i}`);
      }
      
      // Client received 0-29 (lastReceivedSeq = 29)
      const missedLogs = getMigrationLogsSince(testJobId, 30);
      expect(missedLogs).toHaveLength(20);
      expect(missedLogs[0].sequence_number).toBe(30);
      expect(missedLogs[19].sequence_number).toBe(49);
    });

    test('initial reconnect should load recent logs', () => {
      for (let i = 0; i < 100; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log ${i}`);
      }
      
      // New client loads last 50 logs
      const recentLogs = getMigrationLogsLatest(testJobId, 50);
      expect(recentLogs).toHaveLength(50);
      expect(recentLogs[0].sequence_number).toBe(50);
      expect(recentLogs[49].sequence_number).toBe(99);
    });

    test('WebSocket disconnect should not lose logs', () => {
      // Simulate 15 logs sent to client
      for (let i = 0; i < 15; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log ${i}`);
      }
      
      // Client receives logs 0-9, then WebSocket closes
      const clientReceivedUpTo = 9;
      
      // More logs arrive while client is disconnected
      for (let i = 15; i < 25; i++) {
        createMigrationLog(testJobId, i, 'progress', `Log ${i}`);
      }
      
      // On reconnect, fetch all missed logs
      const allLogs = getMigrationLogsSince(testJobId, clientReceivedUpTo + 1);
      expect(allLogs).toHaveLength(15); // Logs 10-24
      expect(allLogs[0].sequence_number).toBe(10);
      expect(allLogs[14].sequence_number).toBe(24);
    });
  });

  describe('Edge cases', () => {
    test('empty logs for a job should return empty array', () => {
      const logs = getMigrationLogsSince(testJobId, 0);
      expect(logs).toEqual([]);
    });

    test('should handle nonexistent jobId gracefully', () => {
      const logs = getMigrationLogsSince('nonexistent', 0);
      expect(logs).toEqual([]);
    });

    test('should handle very large sequence numbers', () => {
      createMigrationLog(testJobId, 999999, 'info', 'High sequence');
      const logs = getMigrationLogsSince(testJobId, 999999);
      expect(logs).toHaveLength(1);
      expect(logs[0].sequence_number).toBe(999999);
    });

    test('should preserve log message content exactly', () => {
      const message = 'Error: Connection failed\nDetails: timeout after 30s\nStack: ...';
      createMigrationLog(testJobId, 0, 'error', message);
      const logs = getMigrationLogsSince(testJobId, 0);
      expect(logs[0].message).toBe(message);
    });

    test('should handle special characters in messages', () => {
      const specialMsg = 'Test with "quotes", \'apostrophes\', and émojis 🚀 ✓';
      createMigrationLog(testJobId, 0, 'info', specialMsg);
      const logs = getMigrationLogsSince(testJobId, 0);
      expect(logs[0].message).toBe(specialMsg);
    });

    test('should handle concurrent log inserts to different jobs', () => {
      const job1 = `job_${Date.now()}_1`;
      const job2 = `job_${Date.now()}_2`;
      
      // Create migration records for both jobs
      createMigrationRecord(job1, null, 'host1', 'db1', 'host2', 'db2');
      createMigrationRecord(job2, null, 'host1', 'db1', 'host2', 'db2');
      
      createMigrationLog(job1, 0, 'start', 'Job 1 start');
      createMigrationLog(job2, 0, 'start', 'Job 2 start');
      createMigrationLog(job1, 1, 'progress', 'Job 1 progress');
      createMigrationLog(job2, 1, 'progress', 'Job 2 progress');
      
      const logs1 = getMigrationLogsSince(job1, 0);
      const logs2 = getMigrationLogsSince(job2, 0);
      
      expect(logs1).toHaveLength(2);
      expect(logs2).toHaveLength(2);
      expect(logs1[0].message).toBe('Job 1 start');
      expect(logs2[0].message).toBe('Job 2 start');
      
      // Cleanup
      db.prepare('DELETE FROM migration_logs WHERE job_id = ?').run(job1);
      db.prepare('DELETE FROM migration_logs WHERE job_id = ?').run(job2);
      db.prepare('DELETE FROM migrations WHERE job_id = ?').run(job1);
      db.prepare('DELETE FROM migrations WHERE job_id = ?').run(job2);
    });
  });

  describe('Status enum consistency', () => {
    test('should use valid status values', () => {
      const migration = getMigrationByJobId(testJobId);
      const validStatuses = ['pending', 'queued', 'running', 'verifying', 'done', 'failed', 'cancelled', 'timedout', 'interrupted'];
      expect(validStatuses).toContain(migration.status);
    });

    test('should support all log types independently from migration status', () => {
      const logTypes = ['start', 'progress', 'success', 'error', 'warning', 'info', 'cancelled'];
      logTypes.forEach((type, idx) => {
        const log = createMigrationLog(testJobId, idx, type, `Test ${type}`);
        expect(log.log_type).toBe(type);
      });
    });
  });
});
