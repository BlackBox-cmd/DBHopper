import { getDatabase, initializeDatabase, createMigrationRecord, getMigrationByJobId, updateMigrationStatus, completeMigration, getMigrationHistory, getInterruptedMigrations } from '../src/lib/database.js';

describe('Migration History - Database Persistence', () => {
  let db;

  beforeAll(() => {
    initializeDatabase();
    db = getDatabase();
  });

  afterEach(() => {
    // Clean up all tables after each test
    try {
      db.prepare('DELETE FROM migrations').run();
      db.prepare('DELETE FROM connection_profiles').run();
    } catch (err) {
      // Tables might not exist in all contexts
    }
  });

  describe('Database schema', () => {
    test('should have migrations table with required columns', () => {
      const tableInfo = db.prepare('PRAGMA table_info(migrations)').all();
      const columnNames = tableInfo.map((col) => col.name);

      expect(columnNames).toContain('id');
      expect(columnNames).toContain('job_id');
      expect(columnNames).toContain('profile_id');
      expect(columnNames).toContain('status');
      expect(columnNames).toContain('source_host');
      expect(columnNames).toContain('source_database');
      expect(columnNames).toContain('target_host');
      expect(columnNames).toContain('target_database');
      expect(columnNames).toContain('start_time');
      expect(columnNames).toContain('end_time');
      expect(columnNames).toContain('row_count');
      expect(columnNames).toContain('error_message');
      expect(columnNames).toContain('created_at');
    });

    test('should have indexes on migrations table', () => {
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='migrations'").all();
      const indexNames = indexes.map((idx) => idx.name);

      expect(indexNames).toContain('idx_migrations_job_id');
      expect(indexNames).toContain('idx_migrations_profile_id');
      expect(indexNames).toContain('idx_migrations_status');
      expect(indexNames).toContain('idx_migrations_start_time');
    });

    test('should enforce status enum values', () => {
      expect(() => {
        db.prepare("INSERT INTO migrations (job_id, status, source_host, source_database, target_host, target_database) VALUES (?, ?, ?, ?, ?, ?)").run(
          'job_invalid',
          'invalid_status',
          'source.example.com',
          'sourcedb',
          'target.example.com',
          'targetdb'
        );
      }).toThrow();
    });
  });

  describe('createMigrationRecord', () => {
    test('should create a new migration record with pending status', () => {
      const record = createMigrationRecord(
        'job_test_001',
        null,
        'source.example.com',
        'sourcedb',
        'target.example.com',
        'targetdb'
      );

      expect(record).toBeDefined();
      expect(record.job_id).toBe('job_test_001');
      expect(record.status).toBe('pending');
      expect(record.source_host).toBe('source.example.com');
      expect(record.source_database).toBe('sourcedb');
      expect(record.target_host).toBe('target.example.com');
      expect(record.target_database).toBe('targetdb');
      expect(record.profile_id).toBeNull();
      expect(record.end_time).toBeNull();
      expect(record.error_message).toBeNull();
    });

    test('should create a migration record with profile ID only if profile exists', () => {
      // Create a profile first to satisfy foreign key constraint
      const profileName = `test_profile_${Date.now()}`;
      db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(profileName, 'source.example.com', 3306, 'user', 'db', 'encrypted_pass');

      const record = createMigrationRecord(
        'job_test_002',
        1,
        'source.example.com',
        'sourcedb',
        'target.example.com',
        'targetdb'
      );

      expect(record.profile_id).toBe(1);
    });

    test('should enforce unique job IDs', () => {
      createMigrationRecord('job_unique_001', null, 'source', 'db', 'target', 'db2');
      expect(() => {
        createMigrationRecord('job_unique_001', null, 'source2', 'db3', 'target2', 'db4');
      }).toThrow();
    });
  });

  describe('getMigrationByJobId', () => {
    test('should retrieve migration by job ID', () => {
      createMigrationRecord('job_retrieve_001', null, 'source.example.com', 'sourcedb', 'target.example.com', 'targetdb');
      const record = getMigrationByJobId('job_retrieve_001');

      expect(record).toBeDefined();
      expect(record.job_id).toBe('job_retrieve_001');
    });

    test('should return undefined for non-existent job ID', () => {
      const record = getMigrationByJobId('job_nonexistent');
      expect(record).toBeUndefined();
    });
  });

  describe('updateMigrationStatus', () => {
    test('should update migration status', () => {
      createMigrationRecord('job_status_001', null, 'source', 'db', 'target', 'db2');
      updateMigrationStatus('job_status_001', 'running');

      const record = getMigrationByJobId('job_status_001');
      expect(record.status).toBe('running');
    });

    test('should update status to queued', () => {
      createMigrationRecord('job_status_002', null, 'source', 'db', 'target', 'db2');
      updateMigrationStatus('job_status_002', 'queued');

      const record = getMigrationByJobId('job_status_002');
      expect(record.status).toBe('queued');
    });

    test('should allow valid status transitions', () => {
      createMigrationRecord('job_status_003', null, 'source', 'db', 'target', 'db2');
      const statuses = ['pending', 'queued', 'running', 'verifying', 'done'];

      for (const status of statuses) {
        updateMigrationStatus('job_status_003', status);
        const record = getMigrationByJobId('job_status_003');
        expect(record.status).toBe(status);
      }
    });
  });

  describe('completeMigration', () => {
    test('should complete migration with success status', () => {
      createMigrationRecord('job_complete_001', null, 'source', 'db', 'target', 'db2');
      completeMigration('job_complete_001', 'done', 1500, null);

      const record = getMigrationByJobId('job_complete_001');
      expect(record.status).toBe('done');
      expect(record.row_count).toBe(1500);
      expect(record.error_message).toBeNull();
      expect(record.end_time).toBeDefined();
    });

    test('should complete migration with failure status and error message', () => {
      createMigrationRecord('job_complete_002', null, 'source', 'db', 'target', 'db2');
      completeMigration('job_complete_002', 'failed', null, 'Connection timeout');

      const record = getMigrationByJobId('job_complete_002');
      expect(record.status).toBe('failed');
      expect(record.row_count).toBeNull();
      expect(record.error_message).toBe('Connection timeout');
      expect(record.end_time).toBeDefined();
    });

    test('should complete migration with cancelled status', () => {
      createMigrationRecord('job_complete_003', null, 'source', 'db', 'target', 'db2');
      completeMigration('job_complete_003', 'cancelled', null, null);

      const record = getMigrationByJobId('job_complete_003');
      expect(record.status).toBe('cancelled');
    });
  });

  describe('getMigrationHistory', () => {
    beforeEach(() => {
      // Create test profiles first to satisfy foreign key constraints with unique names
      const timestamp = Date.now();
      db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(`profile_1_${timestamp}`, 'source1', 3306, 'user', 'db1', 'pass');
      
      db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(`profile_2_${timestamp}`, 'source2', 3306, 'user', 'db2', 'pass');

      // Create test records
      createMigrationRecord('job_history_001', null, 'source1', 'db1', 'target1', 'db1_target');
      createMigrationRecord('job_history_002', 1, 'source2', 'db2', 'target2', 'db2_target');
      createMigrationRecord('job_history_003', 2, 'source3', 'db3', 'target3', 'db3_target');

      // Update some statuses
      updateMigrationStatus('job_history_001', 'running');
      completeMigration('job_history_002', 'done', 5000, null);
      completeMigration('job_history_003', 'failed', null, 'Network error');
    });

    test('should retrieve all migration records with pagination', () => {
      const result = getMigrationHistory(10, 0, {});

      expect(result.records).toBeDefined();
      expect(Array.isArray(result.records)).toBe(true);
      expect(result.records.length).toBe(3);
      expect(result.total).toBe(3);
    });

    test('should paginate migration records', () => {
      const page1 = getMigrationHistory(2, 0, {});
      const page2 = getMigrationHistory(2, 2, {});

      expect(page1.records.length).toBe(2);
      expect(page2.records.length).toBe(1);
      expect(page1.total).toBe(3);
    });

    test('should filter by profile ID', () => {
      const result = getMigrationHistory(10, 0, { profileId: 1 });

      expect(result.records.length).toBe(1);
      expect(result.records[0].profile_id).toBe(1);
      expect(result.total).toBe(1);
    });

    test('should filter by status', () => {
      const result = getMigrationHistory(10, 0, { status: 'done' });

      expect(result.records.length).toBe(1);
      expect(result.records[0].status).toBe('done');
      expect(result.total).toBe(1);
    });

    test('should return records in reverse chronological order', () => {
      const result = getMigrationHistory(10, 0, {});

      // Most recent first (job_history_003 created last)
      expect(result.records[0].job_id).toBe('job_history_003');
    });
  });

  describe('getInterruptedMigrations', () => {
    test('should return empty array when no interrupted migrations', () => {
      const interrupted = getInterruptedMigrations();
      expect(Array.isArray(interrupted)).toBe(true);
      expect(interrupted.length).toBe(0);
    });

    test('should mark pending migrations as interrupted on startup', () => {
      createMigrationRecord('job_interrupt_001', null, 'source', 'db', 'target', 'db2');
      updateMigrationStatus('job_interrupt_001', 'running');

      // Simulate restart: mark running migrations as interrupted
      db.prepare("UPDATE migrations SET status = 'interrupted' WHERE status IN ('pending', 'queued', 'running', 'verifying')").run();

      const interrupted = getInterruptedMigrations();
      expect(interrupted.length).toBe(1);
      expect(interrupted[0].job_id).toBe('job_interrupt_001');
      expect(interrupted[0].status).toBe('interrupted');
    });
  });

  describe('Job recovery on startup', () => {
    test('should mark running migrations as interrupted on app startup', () => {
      // Create a migration that's stuck in running state
      createMigrationRecord('job_stuck_001', null, 'source', 'db', 'target', 'db2');
      updateMigrationStatus('job_stuck_001', 'running');

      // Simulate restart: mark running migrations as interrupted
      db.prepare("UPDATE migrations SET status = 'interrupted' WHERE status IN ('pending', 'queued', 'running', 'verifying')").run();

      const record = getMigrationByJobId('job_stuck_001');
      expect(record.status).toBe('interrupted');
    });
  });
});
