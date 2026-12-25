import { getDatabase, initializeDatabase } from '../src/lib/database.js';
import fs from 'fs';

describe('Settings Stats', () => {
  let db;

  beforeAll(() => {
    db = initializeDatabase();
  });

  beforeEach(() => {
    // Clear dependent rows before profiles because foreign keys are enabled.
    db.prepare('DELETE FROM backup_run_destinations').run();
    db.prepare('DELETE FROM backup_schedule_destinations').run();
    db.prepare('DELETE FROM backup_runs').run();
    db.prepare('DELETE FROM restore_runs').run();
    db.prepare('DELETE FROM backup_schedules').run();
    db.prepare('DELETE FROM migrations').run();
    db.prepare('DELETE FROM sync_jobs').run();
    db.prepare('DELETE FROM sync_schedules').run();
    db.prepare('DELETE FROM replication_targets').run();
    db.prepare('DELETE FROM replication_groups').run();
    db.prepare('DELETE FROM connection_profiles').run();
  });

  test('should handle empty tables gracefully', () => {
    // Query empty backup_runs table
    const backupCount = db.prepare('SELECT COUNT(*) AS count FROM backup_runs WHERE status = ?').get('completed');
    expect(backupCount.count).toBe(0);

    // Query empty migrations table
    const lastMigration = db.prepare(
      'SELECT COALESCE(end_time, start_time) AS completed_at FROM migrations WHERE status IN (?, ?) ORDER BY COALESCE(end_time, start_time) DESC LIMIT 1'
    ).get('done', 'failed');
    expect(lastMigration).toBeUndefined();
  });

  test('should calculate backup count from database', () => {
    // Insert a profile first (required for foreign key)
    const profileResult = db.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('profile-backup-count-' + Date.now(), 'localhost', 3306, 'root', 'testdb', 'encrypted_password');
    const profileId = profileResult.lastInsertRowid;

    // Insert some backup runs
    db.prepare(`
      INSERT INTO backup_runs (profile_id, status, started_at, finished_at, size_bytes, log_text)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(profileId, 'completed', '2026-08-22T10:00:00Z', '2026-08-22T10:05:00Z', 1024, 'Backup succeeded');

    db.prepare(`
      INSERT INTO backup_runs (profile_id, status, started_at, finished_at, size_bytes, log_text)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(profileId, 'completed', '2026-08-22T11:00:00Z', '2026-08-22T11:05:00Z', 2048, 'Backup succeeded');

    // Only completed backups should be counted
    const result = db.prepare('SELECT COUNT(*) AS count FROM backup_runs WHERE status = ?').get('completed');
    expect(result.count).toBe(2);
  });

  test('should query migration timestamps from database', () => {
    // Insert a profile first (required for foreign key)
    const profileResult = db.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('profile-migration-' + Date.now(), 'localhost', 3306, 'root', 'testdb', 'encrypted_password');
    const profileId = profileResult.lastInsertRowid;

    // Insert migration records
    db.prepare(`
      INSERT INTO migrations (
        profile_id, job_id, status, source_host, source_database, target_host, target_database,
        start_time, end_time, row_count, error_message
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      profileId, 'job-1', 'done', 'source.local', 'sourcedb', 'target.local', 'targetdb',
      '2026-08-22T10:00:00Z', '2026-08-22T10:10:00Z', 5000, null
    );

    db.prepare(`
      INSERT INTO migrations (
        profile_id, job_id, status, source_host, source_database, target_host, target_database,
        start_time, end_time, row_count, error_message
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      profileId, 'job-2', 'failed', 'source.local', 'sourcedb', 'target.local', 'targetdb',
      '2026-08-22T11:00:00Z', '2026-08-22T11:10:00Z', 0, 'Connection timeout'
    );

    // Get most recent migration by end_time
    const lastMigration = db.prepare(
      'SELECT COALESCE(end_time, start_time) AS completed_at FROM migrations WHERE status IN (?, ?) ORDER BY COALESCE(end_time, start_time) DESC LIMIT 1'
    ).get('done', 'failed');

    expect(lastMigration.completed_at).toBe('2026-08-22T11:10:00Z');
  });

  test('should calculate database file size', () => {
    // Database file should exist and have a size
    const dbPath = db.name; // Get database path
    
    const stats = fs.statSync(dbPath);
    expect(stats.size).toBeGreaterThan(0);
  });
});
