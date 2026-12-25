import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { hashPassword } from './security.js';

let db;

export function getDatabase() {
  if (!db) throw new Error('Database has not been initialized');
  return db;
}

function ensurePairedProfileColumns() {
  // Legacy profiles use the original connection columns as their source side.
  // Keep the upgrade additive so existing backup schedules remain usable.
  const existingColumns = new Set(db.prepare('PRAGMA table_info(connection_profiles)').all().map(({ name }) => name));
  const columns = [
    ['target_host', 'TEXT'],
    ['target_port', 'INTEGER'],
    ['target_username', 'TEXT'],
    ['target_database_name', 'TEXT'],
    ['target_ssl', 'INTEGER'],
    ['target_encrypted_password', 'TEXT'],
  ];
  for (const [name, type] of columns) {
    if (!existingColumns.has(name)) db.exec(`ALTER TABLE connection_profiles ADD COLUMN ${name} ${type}`);
  }
}

function ensureUserColumns() {
  // Existing installations predate multi-user support. Existing accounts stay
  // administrators so an upgrade cannot remove the only management account.
  const existingColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map(({ name }) => name));
  if (!existingColumns.has('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
  if (!existingColumns.has('disabled')) db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
  if (!existingColumns.has('updated_at')) db.exec('ALTER TABLE users ADD COLUMN updated_at TEXT');
  db.exec('UPDATE users SET role = \'admin\' WHERE role IS NULL OR role NOT IN (\'admin\', \'operator\')');
  db.exec('UPDATE users SET disabled = 0 WHERE disabled IS NULL');
  db.exec('UPDATE users SET updated_at = created_at WHERE updated_at IS NULL');
}

function ensureProfileOwnershipColumns() {
  // Add ownership tracking to connection_profiles for access control
  const existingColumns = new Set(db.prepare('PRAGMA table_info(connection_profiles)').all().map(({ name }) => name));
  if (!existingColumns.has('created_by_user_id')) {
    db.exec('ALTER TABLE connection_profiles ADD COLUMN created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }
}

export function initializeDatabase() {
  fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  fs.mkdirSync(config.backupDirectory, { recursive: true });
  db = new Database(config.databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin' CHECK(role IN ('admin', 'operator')),
      disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS rate_limits (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 1,
      window_start INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at);
    CREATE TABLE IF NOT EXISTS connection_profiles (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 3306,
      username TEXT NOT NULL, database_name TEXT NOT NULL, ssl INTEGER NOT NULL DEFAULT 0, encrypted_password TEXT NOT NULL,
      target_host TEXT, target_port INTEGER, target_username TEXT, target_database_name TEXT, target_ssl INTEGER,
      target_encrypted_password TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS backup_schedules (
      id INTEGER PRIMARY KEY, profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE CASCADE,
      name TEXT NOT NULL, cron_expression TEXT NOT NULL, retention_days INTEGER NOT NULL DEFAULT 30,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS backup_runs (
      id INTEGER PRIMARY KEY, schedule_id INTEGER REFERENCES backup_schedules(id) ON DELETE SET NULL,
      profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE CASCADE, status TEXT NOT NULL,
      file_path TEXT, size_bytes INTEGER, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TEXT, log_text TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at);
    CREATE INDEX IF NOT EXISTS idx_backup_runs_status ON backup_runs(status);
    CREATE TABLE IF NOT EXISTS backup_destinations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('local', 's3')),
      configuration_json TEXT NOT NULL,
      encrypted_credentials TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS backup_schedule_destinations (
      schedule_id INTEGER NOT NULL REFERENCES backup_schedules(id) ON DELETE CASCADE,
      destination_id INTEGER NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
      required INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0, 1)),
      PRIMARY KEY(schedule_id, destination_id)
    );
    CREATE TABLE IF NOT EXISTS backup_run_destinations (
      id INTEGER PRIMARY KEY,
      backup_id INTEGER NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE,
      destination_id INTEGER NOT NULL REFERENCES backup_destinations(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('pending', 'completed', 'failed')),
      object_path TEXT,
      error_message TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_backup_run_destinations_backup ON backup_run_destinations(backup_id);
    CREATE INDEX IF NOT EXISTS idx_backup_run_destinations_status ON backup_run_destinations(status);
    CREATE TABLE IF NOT EXISTS restore_runs (
      id INTEGER PRIMARY KEY,
      backup_id INTEGER NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE,
      target_profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE RESTRICT,
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'cancelled')),
      checksum_valid INTEGER,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      error_message TEXT,
      log_text TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_restore_runs_backup ON restore_runs(backup_id);
    CREATE INDEX IF NOT EXISTS idx_restore_runs_status ON restore_runs(status);
    CREATE TABLE IF NOT EXISTS backup_downloads (
      id INTEGER PRIMARY KEY,
      backup_id INTEGER NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      download_timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      bytes_downloaded INTEGER,
      completed INTEGER DEFAULT 0 CHECK(completed IN (0, 1)),
      http_status INTEGER,
      error_message TEXT,
      user_agent TEXT,
      ip_address TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_backup_downloads_backup_id ON backup_downloads(backup_id);
    CREATE INDEX IF NOT EXISTS idx_backup_downloads_user_id ON backup_downloads(user_id);
    CREATE INDEX IF NOT EXISTS idx_backup_downloads_timestamp ON backup_downloads(download_timestamp);
    CREATE TABLE IF NOT EXISTS migrations (
      id INTEGER PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE,
      profile_id INTEGER REFERENCES connection_profiles(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'queued', 'running', 'verifying', 'done', 'failed', 'cancelled', 'timedout', 'interrupted')),
      source_host TEXT NOT NULL,
      source_database TEXT NOT NULL,
      target_host TEXT NOT NULL,
      target_database TEXT NOT NULL,
      start_time TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      end_time TEXT,
      row_count INTEGER,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_migrations_job_id ON migrations(job_id);
    CREATE INDEX IF NOT EXISTS idx_migrations_profile_id ON migrations(profile_id);
    CREATE INDEX IF NOT EXISTS idx_migrations_status ON migrations(status);
    CREATE INDEX IF NOT EXISTS idx_migrations_start_time ON migrations(start_time);
    CREATE TABLE IF NOT EXISTS migration_logs (
      id INTEGER PRIMARY KEY,
      job_id TEXT NOT NULL,
      sequence_number INTEGER NOT NULL,
      timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      log_type TEXT NOT NULL CHECK(log_type IN ('start', 'progress', 'success', 'error', 'warning', 'info', 'cancelled')),
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (job_id) REFERENCES migrations(job_id) ON DELETE CASCADE,
      UNIQUE(job_id, sequence_number)
    );
    CREATE INDEX IF NOT EXISTS idx_migration_logs_job_id ON migration_logs(job_id);
    CREATE INDEX IF NOT EXISTS idx_migration_logs_sequence ON migration_logs(job_id, sequence_number);
    CREATE INDEX IF NOT EXISTS idx_migration_logs_timestamp ON migration_logs(timestamp);
    CREATE TABLE IF NOT EXISTS dry_run_results (
      id INTEGER PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE,
      profile_id INTEGER REFERENCES connection_profiles(id) ON DELETE SET NULL,
      source_size_bytes INTEGER,
      target_size_estimate_bytes INTEGER,
      row_count INTEGER,
      elapsed_time_ms INTEGER,
      source_table_count INTEGER,
      target_table_count_before INTEGER,
      target_table_count_after_estimate INTEGER,
      risk_level TEXT NOT NULL CHECK(risk_level IN ('low', 'medium', 'high', 'critical')),
      blocked_reason TEXT,
      warnings TEXT,
      schema_changes TEXT,
      user_confirmed INTEGER DEFAULT 0,
      confirmed_at TEXT,
      confirmed_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_dry_run_results_job_id ON dry_run_results(job_id);
    CREATE INDEX IF NOT EXISTS idx_dry_run_results_profile_id ON dry_run_results(profile_id);
    CREATE INDEX IF NOT EXISTS idx_dry_run_results_risk_level ON dry_run_results(risk_level);
    CREATE TABLE IF NOT EXISTS verification_results (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'completed', 'failed')),
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      source_db TEXT NOT NULL,
      target_db TEXT NOT NULL,
      total_tables INTEGER DEFAULT 0,
      tables_verified INTEGER DEFAULT 0,
      tables_missing INTEGER DEFAULT 0,
      tables_matched INTEGER DEFAULT 0,
      total_columns INTEGER DEFAULT 0,
      columns_verified INTEGER DEFAULT 0,
      columns_mismatched INTEGER DEFAULT 0,
      total_indexes INTEGER DEFAULT 0,
      indexes_verified INTEGER DEFAULT 0,
      indexes_missing INTEGER DEFAULT 0,
      total_fks INTEGER DEFAULT 0,
      fks_verified INTEGER DEFAULT 0,
      fks_missing INTEGER DEFAULT 0,
      rows_sampled INTEGER DEFAULT 0,
      rows_matched INTEGER DEFAULT 0,
      rows_mismatched INTEGER DEFAULT 0,
      issues_found INTEGER DEFAULT 0,
      severity_high INTEGER DEFAULT 0,
      severity_medium INTEGER DEFAULT 0,
      severity_low INTEGER DEFAULT 0,
      verification_duration_ms INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (job_id) REFERENCES migrations(job_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_verification_job_id ON verification_results(job_id);
    CREATE INDEX IF NOT EXISTS idx_verification_status ON verification_results(status);
    CREATE INDEX IF NOT EXISTS idx_verification_created_at ON verification_results(created_at);
    CREATE TABLE IF NOT EXISTS verification_details (
      id TEXT PRIMARY KEY,
      verification_id TEXT NOT NULL,
      object_type TEXT NOT NULL,
      object_name TEXT NOT NULL,
      source_value TEXT,
      target_value TEXT,
      status TEXT NOT NULL,
      severity TEXT NOT NULL,
      description TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (verification_id) REFERENCES verification_results(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_verification_details_id ON verification_details(verification_id);
    CREATE INDEX IF NOT EXISTS idx_verification_details_type ON verification_details(object_type);
    CREATE INDEX IF NOT EXISTS idx_verification_details_status ON verification_details(status);
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      event_type TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      action TEXT NOT NULL,
      details TEXT,
      status_code INTEGER DEFAULT 200,
      ip_address TEXT,
      user_agent TEXT,
      timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
      CHECK (event_type IN (
        'login', 'logout', 'failed_login', 'password_change',
        'session_created', 'session_expired',
        'profile_created', 'profile_updated', 'profile_deleted', 'profile_tested',
        'migration_started', 'migration_completed', 'migration_failed',
        'migration_cancelled', 'verification_started', 'verification_completed',
        'backup_created', 'backup_deleted', 'backup_downloaded', 'backup_restored',
        'config_changed', 'user_role_changed', 'database_connected'
      )),
      CHECK (resource_type IN (
        'user', 'session', 'profile', 'migration', 'backup', 'verification', 'config', 'system'
      ))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_user_id ON audit_logs(user_id);
    CREATE INDEX IF NOT EXISTS idx_audit_event_type ON audit_logs(event_type);
    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp);
    CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_logs(resource_type, resource_id);
    CREATE INDEX IF NOT EXISTS idx_audit_composite ON audit_logs(user_id, event_type, timestamp);
    CREATE TABLE IF NOT EXISTS sync_schedules (
      id INTEGER PRIMARY KEY,
      profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE CASCADE,
      sync_name TEXT NOT NULL,
      sync_type TEXT NOT NULL CHECK(sync_type IN ('full', 'incremental')),
      cron_expression TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      conflict_strategy TEXT NOT NULL DEFAULT 'source_wins' CHECK(conflict_strategy IN ('source_wins', 'target_wins', 'skip')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sync_schedules_profile_id ON sync_schedules(profile_id);
    CREATE INDEX IF NOT EXISTS idx_sync_schedules_enabled ON sync_schedules(enabled);
    CREATE TABLE IF NOT EXISTS sync_jobs (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER NOT NULL REFERENCES sync_schedules(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('pending', 'queued', 'running', 'verifying', 'done', 'failed', 'cancelled', 'timedout')),
      rows_synced INTEGER DEFAULT 0,
      rows_skipped INTEGER DEFAULT 0,
      rows_failed INTEGER DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sync_jobs_schedule_id ON sync_jobs(schedule_id);
    CREATE INDEX IF NOT EXISTS idx_sync_jobs_job_id ON sync_jobs(job_id);
    CREATE INDEX IF NOT EXISTS idx_sync_jobs_status ON sync_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_sync_jobs_started_at ON sync_jobs(started_at);
    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER NOT NULL UNIQUE REFERENCES sync_schedules(id) ON DELETE CASCADE,
      last_synced_timestamp TEXT,
      last_synced_row_id TEXT,
      sync_type TEXT NOT NULL CHECK(sync_type IN ('full', 'incremental')),
      tables_included TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sync_log_schedule_id ON sync_log(schedule_id);
    CREATE TABLE IF NOT EXISTS replication_groups (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      source_profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE RESTRICT,
      mode TEXT NOT NULL DEFAULT 'scheduled' CHECK(mode IN ('scheduled', 'continuous')),
      conflict_policy TEXT NOT NULL DEFAULT 'source_wins' CHECK(conflict_policy IN ('source_wins', 'target_wins', 'skip')),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_replication_groups_source_profile ON replication_groups(source_profile_id);
    CREATE INDEX IF NOT EXISTS idx_replication_groups_enabled ON replication_groups(enabled);
    CREATE TABLE IF NOT EXISTS replication_targets (
      id INTEGER PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES replication_groups(id) ON DELETE CASCADE,
      profile_id INTEGER NOT NULL REFERENCES connection_profiles(id) ON DELETE RESTRICT,
      target_name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      priority INTEGER NOT NULL DEFAULT 0,
      last_success_at TEXT,
      last_failure_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(group_id, profile_id),
      UNIQUE(group_id, target_name)
    );
    CREATE INDEX IF NOT EXISTS idx_replication_targets_group ON replication_targets(group_id);
    CREATE INDEX IF NOT EXISTS idx_replication_targets_profile ON replication_targets(profile_id);
    CREATE INDEX IF NOT EXISTS idx_replication_targets_enabled ON replication_targets(enabled);
    CREATE TABLE IF NOT EXISTS replication_jobs (
      id INTEGER PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES replication_groups(id) ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES replication_targets(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('initial', 'full', 'incremental', 'repair', 'verification')),
      status TEXT NOT NULL CHECK(status IN ('pending', 'queued', 'running', 'verifying', 'done', 'failed', 'cancelled', 'timedout')),
      rows_synced INTEGER NOT NULL DEFAULT 0,
      rows_failed INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ended_at TEXT,
      error_message TEXT,
      log_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_replication_jobs_group ON replication_jobs(group_id);
    CREATE INDEX IF NOT EXISTS idx_replication_jobs_target ON replication_jobs(target_id);
    CREATE INDEX IF NOT EXISTS idx_replication_jobs_status ON replication_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_replication_jobs_started_at ON replication_jobs(started_at);
    CREATE TABLE IF NOT EXISTS replication_checkpoints (
      id INTEGER PRIMARY KEY,
      target_id INTEGER NOT NULL UNIQUE REFERENCES replication_targets(id) ON DELETE CASCADE,
      source_position TEXT,
      source_timestamp TEXT,
      checksum TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_replication_checkpoints_target ON replication_checkpoints(target_id);
    CREATE TABLE IF NOT EXISTS replication_health (
      id INTEGER PRIMARY KEY,
      target_id INTEGER NOT NULL UNIQUE REFERENCES replication_targets(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'unknown' CHECK(status IN ('unknown', 'healthy', 'degraded', 'failed', 'paused')),
      lag_seconds INTEGER,
      last_error TEXT,
      last_checked_at TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_replication_health_status ON replication_health(status);
  `);
  ensurePairedProfileColumns();
  ensureUserColumns();
  ensureProfileOwnershipColumns();
  
  // Ensure admin account exists and is synced with environment variables
  const existingAdmin = db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?').get(config.adminUsername);
  if (!existingAdmin) {
    // Create new admin user from environment variables
    db.prepare("INSERT INTO users (username, password_hash, role, disabled) VALUES (?, ?, 'admin', 0)").run(config.adminUsername, hashPassword(config.adminPassword));
    console.log(`Created initial administrator account: ${config.adminUsername}`);
  } else {
    // Update existing admin password from environment variables (allows credential rotation)
    const newPasswordHash = hashPassword(config.adminPassword);
    if (newPasswordHash !== existingAdmin.password_hash) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newPasswordHash, existingAdmin.id);
      console.log(`Updated administrator password for: ${config.adminUsername}`);
    }
  }
  
  // Ensure at least one admin user exists for database integrity
  const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
  if (adminCount === 0) {
    db.prepare("INSERT INTO users (username, password_hash, role, disabled) VALUES (?, ?, 'admin', 0)").run(config.adminUsername, hashPassword(config.adminPassword));
    console.log(`Restored missing administrator account: ${config.adminUsername}`);
  }
  
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('DELETE FROM rate_limits WHERE expires_at < ?').run(Date.now());
  // Mark any previously running migrations as interrupted on startup
  db.prepare("UPDATE migrations SET status = 'interrupted' WHERE status IN ('pending', 'queued', 'running', 'verifying')").run();
  return db;
}

/**
 * Insert a new migration record into the database.
 * @param {string} jobId - Unique job identifier
 * @param {number|null} profileId - Optional profile ID if migration was from a saved profile
 * @param {string} sourceHost - Source database host
 * @param {string} sourceDatabase - Source database name
 * @param {string} targetHost - Target database host
 * @param {string} targetDatabase - Target database name
 * @returns {Object} The inserted migration record with all fields
 */
export function createMigrationRecord(jobId, profileId, sourceHost, sourceDatabase, targetHost, targetDatabase) {
  const stmt = db.prepare(`
    INSERT INTO migrations (job_id, profile_id, status, source_host, source_database, target_host, target_database)
    VALUES (?, ?, 'pending', ?, ?, ?, ?)
  `);
  const result = stmt.run(jobId, profileId || null, sourceHost, sourceDatabase, targetHost, targetDatabase);
  return getMigrationByJobId(jobId);
}

/**
 * Get migration record by job ID.
 * @param {string} jobId - Job identifier
 * @returns {Object|null} Migration record or null if not found
 */
export function getMigrationByJobId(jobId) {
  return db.prepare('SELECT * FROM migrations WHERE job_id = ?').get(jobId);
}

/**
 * Update migration status.
 * @param {string} jobId - Job identifier
 * @param {string} status - New status
 */
export function updateMigrationStatus(jobId, status) {
  db.prepare('UPDATE migrations SET status = ? WHERE job_id = ?').run(status, jobId);
}

/**
 * Update migration completion data.
 * @param {string} jobId - Job identifier
 * @param {string} status - Final status
 * @param {number|null} rowCount - Row count migrated (optional)
 * @param {string|null} errorMessage - Error message if failed (optional)
 */
export function completeMigration(jobId, status, rowCount = null, errorMessage = null) {
  db.prepare(`
    UPDATE migrations 
    SET status = ?, end_time = CURRENT_TIMESTAMP, row_count = ?, error_message = ?
    WHERE job_id = ?
  `).run(status, rowCount, errorMessage, jobId);
}

/**
 * Get migration history with pagination and filtering.
 * @param {number} limit - Number of records to return
 * @param {number} offset - Number of records to skip
 * @param {Object} filters - Filter options { profileId, status, dateFrom, dateTo }
 * @returns {Object} { records: Array, total: number }
 */
export function getMigrationHistory(limit = 50, offset = 0, filters = {}) {
  let query = 'SELECT * FROM migrations WHERE 1=1';
  const params = [];

  if (filters.profileId !== undefined && filters.profileId !== null) {
    query += ' AND profile_id = ?';
    params.push(filters.profileId);
  }

  if (filters.status) {
    query += ' AND status = ?';
    params.push(filters.status);
  }

  if (filters.dateFrom) {
    query += ' AND start_time >= ?';
    params.push(filters.dateFrom);
  }

  if (filters.dateTo) {
    query += ' AND start_time <= ?';
    params.push(filters.dateTo);
  }

  // Get total count
  const countStmt = db.prepare(`SELECT COUNT(*) as count FROM (${query})`);
  const { count: total } = countStmt.get(...params);

  // Get paginated records (ordered by most recent first)
  const recordsStmt = db.prepare(`${query} ORDER BY start_time DESC LIMIT ? OFFSET ?`);
  const records = recordsStmt.all(...params, limit, offset);

  return { records, total };
}

/**
 * Insert a migration log entry.
 * @param {string} jobId - Job identifier
 * @param {number} sequenceNumber - Ordinal position in log stream
 * @param {string} logType - 'start'|'progress'|'success'|'error'|'warning'|'info'|'cancelled'
 * @param {string} message - Log message text
 * @returns {Object} Inserted log record
 */
export function createMigrationLog(jobId, sequenceNumber, logType, message) {
  const stmt = db.prepare(`
    INSERT INTO migration_logs (job_id, sequence_number, log_type, message)
    VALUES (?, ?, ?, ?)
  `);
  const result = stmt.run(jobId, sequenceNumber, logType, message);
  return {
    id: result.lastInsertRowid,
    job_id: jobId,
    sequence_number: sequenceNumber,
    log_type: logType,
    message,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Retrieve migration logs starting from a sequence number.
 * @param {string} jobId - Job identifier
 * @param {number} fromSequence - Start from this sequence (inclusive); 0 = from start
 * @param {number} limit - Maximum logs to return (default 500)
 * @returns {Array} Array of log records in order
 */
export function getMigrationLogsSince(jobId, fromSequence = 0, limit = 500) {
  const stmt = db.prepare(`
    SELECT id, job_id, sequence_number, log_type, message, timestamp
    FROM migration_logs
    WHERE job_id = ? AND sequence_number >= ?
    ORDER BY sequence_number ASC
    LIMIT ?
  `);
  return stmt.all(jobId, fromSequence, limit);
}

/**
 * Get the most recent N logs for a job (for initial UI load).
 * @param {string} jobId - Job identifier
 * @param {number} limit - How many logs (default 50)
 * @returns {Array} Latest logs in chronological order
 */
export function getMigrationLogsLatest(jobId, limit = 50) {
  const stmt = db.prepare(`
    SELECT id, job_id, sequence_number, log_type, message, timestamp
    FROM migration_logs
    WHERE job_id = ?
    ORDER BY sequence_number DESC
    LIMIT ?
  `);
  const rows = stmt.all(jobId, limit);
  return rows.reverse(); // Return in ascending order
}

/**
 * Get the next sequence number for a job (for assigning to new logs).
 * @param {string} jobId - Job identifier
 * @returns {number} Next sequence number (0 if no logs exist)
 */
export function getNextLogSequenceNumber(jobId) {
  const stmt = db.prepare(`
    SELECT MAX(sequence_number) as max_seq FROM migration_logs WHERE job_id = ?
  `);
  const result = stmt.get(jobId);
  return (result?.max_seq ?? -1) + 1;
}

/**
 * Get all interrupted migrations (for recovery on startup).
 * @returns {Array} Migration records with status 'interrupted'
 */
export function getInterruptedMigrations() {
  return db.prepare("SELECT * FROM migrations WHERE status = 'interrupted' ORDER BY start_time DESC").all();
}

/**
 * Create a dry-run results record.
 * @param {string} jobId - Job identifier
 * @param {number|null} profileId - Optional profile ID
 */
export function createDryRunRecord(jobId, profileId) {
  const stmt = db.prepare(`
    INSERT INTO dry_run_results (job_id, profile_id, risk_level)
    VALUES (?, ?, 'low')
    ON CONFLICT(job_id) DO UPDATE SET risk_level = excluded.risk_level, updated_at = CURRENT_TIMESTAMP
  `);
  stmt.run(jobId, profileId || null);
}

/**
 * Update dry-run results with execution metrics.
 * @param {string} jobId - Job identifier
 * @param {Object} metrics - Metrics object containing sourceSize, targetEstimate, rowCount, elapsedTime, riskLevel, blockedReason, warnings, schemaChanges, sourceTableCount, targetTableCount
 */
export function updateDryRunResults(jobId, metrics) {
  const stmt = db.prepare(`
    UPDATE dry_run_results
    SET source_size_bytes = ?,
        target_size_estimate_bytes = ?,
        row_count = ?,
        elapsed_time_ms = ?,
        risk_level = ?,
        blocked_reason = ?,
        warnings = ?,
        schema_changes = ?,
        source_table_count = ?,
        target_table_count_before = ?,
        target_table_count_after_estimate = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE job_id = ?
  `);
  
  stmt.run(
    metrics.sourceSize || 0,
    metrics.targetEstimate || 0,
    metrics.rowCount || 0,
    metrics.elapsedTime || 0,
    metrics.riskLevel || 'low',
    metrics.blockedReason || null,
    JSON.stringify(metrics.warnings || []),
    JSON.stringify(metrics.schemaChanges || {}),
    metrics.sourceTableCount || 0,
    metrics.targetTableCountBefore || 0,
    metrics.targetTableCountAfterEstimate || 0,
    jobId
  );
}

/**
 * Get dry-run results by job ID.
 * @param {string} jobId - Job identifier
 * @returns {Object|null} Dry-run results record with parsed warnings and schemaChanges
 */
export function getDryRunResults(jobId) {
  const stmt = db.prepare('SELECT * FROM dry_run_results WHERE job_id = ?');
  const result = stmt.get(jobId);
  if (!result) return null;
  
  if (result.warnings) {
    try {
      result.warnings = JSON.parse(result.warnings);
    } catch (e) {
      result.warnings = [];
    }
  }
  if (result.schema_changes) {
    try {
      result.schema_changes = JSON.parse(result.schema_changes);
    } catch (e) {
      result.schema_changes = {};
    }
  }
  return result;
}

/**
 * Confirm dry-run results.
 * @param {string} jobId - Job identifier
 * @param {string} confirmedBy - Username or identifier of user confirming
 */
export function confirmDryRun(jobId, confirmedBy) {
  const stmt = db.prepare(`
    UPDATE dry_run_results
    SET user_confirmed = 1,
        confirmed_at = CURRENT_TIMESTAMP,
        confirmed_by = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE job_id = ?
  `);
  stmt.run(confirmedBy, jobId);
}

/**
 * Create a verification results record.
 * @param {string} verificationId - Unique verification ID
 * @param {string} jobId - Job identifier
 * @param {string} sourceDb - Source database name
 * @param {string} targetDb - Target database name
 * @returns {Object} Inserted record
 */
export function createVerificationRecord(verificationId, jobId, sourceDb, targetDb) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    INSERT INTO verification_results (id, job_id, status, started_at, source_db, target_db, created_at, updated_at)
    VALUES (?, ?, 'running', ?, ?, ?, ?, ?)
  `);
  stmt.run(verificationId, jobId, now, sourceDb, targetDb, now, now);
  return getVerificationRecord(verificationId);
}

/**
 * Get verification record by ID.
 * @param {string} verificationId - Verification ID
 * @returns {Object|null} Verification record or null
 */
export function getVerificationRecord(verificationId) {
  return db.prepare('SELECT * FROM verification_results WHERE id = ?').get(verificationId);
}

/**
 * Update verification results with metrics.
 * @param {string} verificationId - Verification ID
 * @param {Object} metrics - Metrics object
 */
export function updateVerificationResults(verificationId, metrics) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    UPDATE verification_results
    SET status = ?,
        completed_at = ?,
        total_tables = ?,
        tables_verified = ?,
        tables_missing = ?,
        tables_matched = ?,
        total_columns = ?,
        columns_verified = ?,
        columns_mismatched = ?,
        total_indexes = ?,
        indexes_verified = ?,
        indexes_missing = ?,
        total_fks = ?,
        fks_verified = ?,
        fks_missing = ?,
        rows_sampled = ?,
        rows_matched = ?,
        rows_mismatched = ?,
        issues_found = ?,
        severity_high = ?,
        severity_medium = ?,
        severity_low = ?,
        verification_duration_ms = ?,
        updated_at = ?
    WHERE id = ?
  `);
  
  stmt.run(
    metrics.status || 'completed',
    now,
    metrics.totalTables || 0,
    metrics.tablesVerified || 0,
    metrics.tablesMissing || 0,
    metrics.tablesMatched || 0,
    metrics.totalColumns || 0,
    metrics.columnsVerified || 0,
    metrics.columnsMismatched || 0,
    metrics.totalIndexes || 0,
    metrics.indexesVerified || 0,
    metrics.indexesMissing || 0,
    metrics.totalFks || 0,
    metrics.fksVerified || 0,
    metrics.fksMissing || 0,
    metrics.rowsSampled || 0,
    metrics.rowsMatched || 0,
    metrics.rowsMismatched || 0,
    metrics.issuesFound || 0,
    metrics.severityHigh || 0,
    metrics.severityMedium || 0,
    metrics.severityLow || 0,
    metrics.durationMs || 0,
    now,
    verificationId
  );
}

/**
 * Add a verification detail (issue found).
 * @param {string} detailId - Unique detail ID
 * @param {string} verificationId - Verification ID
 * @param {string} objectType - Type of object (table, column, index, fk, row)
 * @param {string} objectName - Name of the object
 * @param {string} sourceValue - Value from source
 * @param {string} targetValue - Value from target
 * @param {string} status - Status (match, mismatch, missing, extra)
 * @param {string} severity - Severity (high, medium, low, info)
 * @param {string} description - Description of the issue
 */
export function addVerificationDetail(detailId, verificationId, objectType, objectName, sourceValue, targetValue, status, severity, description) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    INSERT INTO verification_details (id, verification_id, object_type, object_name, source_value, target_value, status, severity, description, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(detailId, verificationId, objectType, objectName, sourceValue, targetValue, status, severity, description, now);
}

/**
 * Get verification details for a verification record.
 * @param {string} verificationId - Verification ID
 * @param {string} objectType - Optional filter by object type
 * @returns {Array} Array of detail records
 */
export function getVerificationDetails(verificationId, objectType = null) {
  let stmt;
  if (objectType) {
    stmt = db.prepare(`
      SELECT * FROM verification_details
      WHERE verification_id = ? AND object_type = ?
      ORDER BY severity DESC, created_at ASC
    `);
    return stmt.all(verificationId, objectType);
  }
  stmt = db.prepare(`
    SELECT * FROM verification_details
    WHERE verification_id = ?
    ORDER BY severity DESC, created_at ASC
  `);
  return stmt.all(verificationId);
}

/**
 * Get verification results with all details.
 * @param {string} verificationId - Verification ID
 * @returns {Object|null} Verification record with details array
 */
export function getVerificationWithDetails(verificationId) {
  const record = getVerificationRecord(verificationId);
  if (!record) return null;
  
  record.details = getVerificationDetails(verificationId);
  return record;
}

/**
 * Record a backup download event in the audit trail.
 * @param {number} backupId - backup_runs.id
 * @param {number} userId - users.id
 * @param {number} bytesDownloaded - Bytes successfully transferred
 * @param {number} httpStatus - HTTP response code (200, 206, 416, etc)
 * @param {string} errorMessage - Error message if applicable
 * @param {string} userAgent - HTTP User-Agent header
 * @param {string} ipAddress - Client IP address
 */
export function recordDownloadEvent(backupId, userId, bytesDownloaded, httpStatus, errorMessage, userAgent, ipAddress) {
  if (!backupId || !userId) return null;
  const result = db.prepare(`
    INSERT INTO backup_downloads (backup_id, user_id, bytes_downloaded, completed, http_status, error_message, user_agent, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(backupId, userId, bytesDownloaded || 0, httpStatus === 200 || httpStatus === 206 ? 1 : 0, httpStatus, errorMessage || null, userAgent || null, ipAddress || null);
  return result.lastInsertRowid;
}

// ============================================================================
// Restore Helpers
// ============================================================================

export function createRestoreRun(backupId, targetProfileId) {
  const result = db.prepare(`INSERT INTO restore_runs (backup_id, target_profile_id, status) VALUES (?, ?, 'running')`).run(backupId, targetProfileId);
  return db.prepare('SELECT * FROM restore_runs WHERE id = ?').get(result.lastInsertRowid);
}

export function updateRestoreRun(id, status, values = {}) {
  db.prepare(`
    UPDATE restore_runs SET status = ?, checksum_valid = COALESCE(?, checksum_valid),
      finished_at = CASE WHEN ? IN ('completed', 'failed', 'cancelled') THEN CURRENT_TIMESTAMP ELSE finished_at END,
      error_message = COALESCE(?, error_message), log_text = COALESCE(?, log_text)
    WHERE id = ?
  `).run(status, values.checksumValid ?? null, status, values.errorMessage ?? null, values.logText ?? null, id);
  return db.prepare('SELECT * FROM restore_runs WHERE id = ?').get(id);
}

export function getRestoreRun(id) {
  return db.prepare('SELECT * FROM restore_runs WHERE id = ?').get(id) || null;
}

export function getRestoreHistory(backupId) {
  return db.prepare('SELECT * FROM restore_runs WHERE backup_id = ? ORDER BY id DESC').all(backupId);
}

// ============================================================================
// Backup Destination Helpers
// ============================================================================

export function createBackupDestination(name, type, configuration, encryptedCredentials = null) {
  const result = db.prepare(`
    INSERT INTO backup_destinations (name, type, configuration_json, encrypted_credentials)
    VALUES (?, ?, ?, ?)
  `).run(name, type, JSON.stringify(configuration), encryptedCredentials);
  return getBackupDestination(result.lastInsertRowid);
}

export function getBackupDestination(destinationId) {
  const row = db.prepare('SELECT * FROM backup_destinations WHERE id = ?').get(destinationId);
  return row ? { ...row, configuration: JSON.parse(row.configuration_json) } : null;
}

export function getBackupDestinations() {
  return db.prepare('SELECT * FROM backup_destinations ORDER BY name').all()
    .map((row) => ({ ...row, configuration: JSON.parse(row.configuration_json) }));
}

export function setBackupScheduleDestination(scheduleId, destinationId, required = true) {
  db.prepare(`
    INSERT INTO backup_schedule_destinations (schedule_id, destination_id, required)
    VALUES (?, ?, ?)
    ON CONFLICT(schedule_id, destination_id) DO UPDATE SET required = excluded.required
  `).run(scheduleId, destinationId, required ? 1 : 0);
}

export function getBackupScheduleDestinations(scheduleId) {
  return db.prepare(`
    SELECT d.*, sd.required FROM backup_schedule_destinations sd
    JOIN backup_destinations d ON d.id = sd.destination_id
    WHERE sd.schedule_id = ? AND d.enabled = 1 ORDER BY d.name
  `).all(scheduleId).map((row) => ({ ...row, configuration: JSON.parse(row.configuration_json) }));
}

export function recordBackupDestinationRun(backupId, destinationId, status, objectPath = null, errorMessage = null) {
  const result = db.prepare(`
    INSERT INTO backup_run_destinations (backup_id, destination_id, status, object_path, error_message, completed_at)
    VALUES (?, ?, ?, ?, ?, CASE WHEN ? IN ('completed', 'failed') THEN CURRENT_TIMESTAMP ELSE NULL END)
  `).run(backupId, destinationId, status, objectPath, errorMessage, status);
  return db.prepare('SELECT * FROM backup_run_destinations WHERE id = ?').get(result.lastInsertRowid);
}

export function getBackupRunDestinations(backupId) {
  return db.prepare(`
    SELECT rd.*, d.name AS destination_name, d.type AS destination_type
    FROM backup_run_destinations rd JOIN backup_destinations d ON d.id = rd.destination_id
    WHERE rd.backup_id = ? ORDER BY rd.id
  `).all(backupId);
}

// ============================================================================
// Replication Group, Target, Job & Health Helpers
// ============================================================================

export function createReplicationGroup(name, sourceProfileId, options = {}) {
  const result = db.prepare(`
    INSERT INTO replication_groups (name, source_profile_id, mode, conflict_policy, enabled, created_by_user_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    name,
    sourceProfileId,
    options.mode || 'scheduled',
    options.conflictPolicy || 'source_wins',
    options.enabled === false ? 0 : 1,
    options.createdByUserId || null
  );
  return getReplicationGroup(result.lastInsertRowid);
}

export function getReplicationGroup(groupId) {
  return db.prepare('SELECT * FROM replication_groups WHERE id = ?').get(groupId);
}

export function getAllReplicationGroups() {
  return db.prepare('SELECT * FROM replication_groups ORDER BY name').all();
}

export function addReplicationTarget(groupId, profileId, targetName, priority = 0) {
  const result = db.prepare(`
    INSERT INTO replication_targets (group_id, profile_id, target_name, priority)
    VALUES (?, ?, ?, ?)
  `).run(groupId, profileId, targetName, priority);
  return getReplicationTarget(result.lastInsertRowid);
}

export function getReplicationTarget(targetId) {
  return db.prepare('SELECT * FROM replication_targets WHERE id = ?').get(targetId);
}

export function getReplicationTargets(groupId) {
  return db.prepare('SELECT * FROM replication_targets WHERE group_id = ? ORDER BY priority, target_name').all(groupId);
}

export function createReplicationJob(groupId, targetId, jobId, type = 'initial') {
  const result = db.prepare(`
    INSERT INTO replication_jobs (group_id, target_id, job_id, type, status)
    VALUES (?, ?, ?, ?, 'pending')
  `).run(groupId, targetId, jobId, type);
  return db.prepare('SELECT * FROM replication_jobs WHERE id = ?').get(result.lastInsertRowid);
}

export function getReplicationJobByJobId(jobId) {
  return db.prepare('SELECT * FROM replication_jobs WHERE job_id = ?').get(jobId);
}

export function updateReplicationJob(jobId, status, metrics = {}) {
  db.prepare(`
    UPDATE replication_jobs
    SET status = ?, rows_synced = COALESCE(?, rows_synced), rows_failed = COALESCE(?, rows_failed),
        error_message = COALESCE(?, error_message), log_text = COALESCE(?, log_text),
        ended_at = CASE WHEN ? IN ('done', 'failed', 'cancelled', 'timedout') THEN CURRENT_TIMESTAMP ELSE ended_at END
    WHERE job_id = ?
  `).run(
    status,
    metrics.rowsSynced ?? null,
    metrics.rowsFailed ?? null,
    metrics.errorMessage ?? null,
    metrics.logText ?? null,
    status,
    jobId
  );
  return getReplicationJobByJobId(jobId);
}

export function upsertReplicationCheckpoint(targetId, checkpoint = {}) {
  db.prepare(`
    INSERT INTO replication_checkpoints (target_id, source_position, source_timestamp, checksum)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(target_id) DO UPDATE SET
      source_position = excluded.source_position,
      source_timestamp = excluded.source_timestamp,
      checksum = excluded.checksum,
      updated_at = CURRENT_TIMESTAMP
  `).run(targetId, checkpoint.sourcePosition || null, checkpoint.sourceTimestamp || null, checkpoint.checksum || null);
  return db.prepare('SELECT * FROM replication_checkpoints WHERE target_id = ?').get(targetId);
}

export function getReplicationCheckpoint(targetId) {
  return db.prepare('SELECT * FROM replication_checkpoints WHERE target_id = ?').get(targetId) || null;
}

export function upsertReplicationHealth(targetId, health = {}) {
  db.prepare(`
    INSERT INTO replication_health (target_id, status, lag_seconds, last_error, last_checked_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(target_id) DO UPDATE SET
      status = excluded.status,
      lag_seconds = excluded.lag_seconds,
      last_error = excluded.last_error,
      last_checked_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  `).run(targetId, health.status || 'unknown', health.lagSeconds ?? null, health.lastError || null);
  return db.prepare('SELECT * FROM replication_health WHERE target_id = ?').get(targetId);
}

export function getReplicationHealth(targetId) {
  return db.prepare('SELECT * FROM replication_health WHERE target_id = ?').get(targetId) || null;
}

// ============================================================================
// Sync Schedule & Job Helpers
// ============================================================================

/**
 * Create a new sync schedule.
 * @param {number} profileId - Connection profile ID
 * @param {string} syncName - Name of the sync schedule
 * @param {string} syncType - 'full' or 'incremental'
 * @param {string} cronExpression - Cron expression for scheduling
 * @param {string} conflictStrategy - 'source_wins', 'target_wins', or 'skip'
 * @returns {Object} Inserted sync schedule record
 */
export function createSyncSchedule(profileId, syncName, syncType, cronExpression, conflictStrategy = 'source_wins') {
  const stmt = db.prepare(`
    INSERT INTO sync_schedules (profile_id, sync_name, sync_type, cron_expression, conflict_strategy, enabled)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const result = stmt.run(profileId, syncName, syncType, cronExpression, conflictStrategy);
  return getSyncSchedule(result.lastInsertRowid);
}

/**
 * Get a sync schedule by ID.
 * @param {number} scheduleId - Sync schedule ID
 * @returns {Object|null} Sync schedule record
 */
export function getSyncSchedule(scheduleId) {
  return db.prepare('SELECT * FROM sync_schedules WHERE id = ?').get(scheduleId);
}

/**
 * Get all sync schedules, optionally filtered by profile.
 * @param {number|null} profileId - Optional profile ID filter
 * @returns {Array} Sync schedule records
 */
export function getAllSyncSchedules(profileId = null) {
  let query = 'SELECT * FROM sync_schedules';
  const params = [];
  
  if (profileId !== null && profileId !== undefined) {
    query += ' WHERE profile_id = ?';
    params.push(profileId);
  }
  
  query += ' ORDER BY created_at DESC';
  return db.prepare(query).all(...params);
}

/**
 * Get all enabled sync schedules (for scheduler to load on startup).
 * @returns {Array} Enabled sync schedule records with profile info
 */
export function getEnabledSyncSchedules() {
  return db.prepare(`
    SELECT ss.*, cp.host AS source_host, cp.port AS source_port, cp.username AS source_username,
           cp.database_name AS source_database, cp.encrypted_password AS source_encrypted_password,
           cp.ssl AS source_ssl, cp.target_host, cp.target_port, cp.target_username,
           cp.target_database_name, cp.target_encrypted_password, cp.target_ssl
    FROM sync_schedules ss
    JOIN connection_profiles cp ON cp.id = ss.profile_id
    WHERE ss.enabled = 1
    ORDER BY ss.created_at ASC
  `).all();
}

/**
 * Update a sync schedule.
 * @param {number} scheduleId - Sync schedule ID
 * @param {Object} updates - Fields to update { syncName, syncType, cronExpression, conflictStrategy, enabled }
 * @returns {Object|null} Updated schedule record
 */
export function updateSyncSchedule(scheduleId, updates) {
  const allowedFields = ['sync_name', 'sync_type', 'cron_expression', 'conflict_strategy', 'enabled'];
  const setClauses = [];
  const values = [];
  
  for (const [key, value] of Object.entries(updates)) {
    const snakeKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
    if (allowedFields.includes(snakeKey) && value !== undefined) {
      setClauses.push(`${snakeKey} = ?`);
      // Convert boolean to 0/1 for SQLite
      const sqlValue = typeof value === 'boolean' ? (value ? 1 : 0) : value;
      values.push(sqlValue);
    }
  }
  
  if (setClauses.length === 0) return getSyncSchedule(scheduleId);
  
  values.push(scheduleId);
  const query = `UPDATE sync_schedules SET ${setClauses.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`;
  db.prepare(query).run(...values);
  
  return getSyncSchedule(scheduleId);
}

/**
 * Delete a sync schedule.
 * @param {number} scheduleId - Sync schedule ID
 * @returns {boolean} True if deleted
 */
export function deleteSyncSchedule(scheduleId) {
  db.prepare('DELETE FROM sync_schedules WHERE id = ?').run(scheduleId);
  return true;
}

/**
 * Create a new sync job record.
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} jobId - Unique job identifier
 * @returns {Object} Inserted sync job record
 */
export function createSyncJob(scheduleId, jobId) {
  const stmt = db.prepare(`
    INSERT INTO sync_jobs (schedule_id, job_id, status)
    VALUES (?, ?, 'pending')
  `);
  const result = stmt.run(scheduleId, jobId);
  return getSyncJob(result.lastInsertRowid);
}

/**
 * Get a sync job by internal ID.
 * @param {number} syncJobId - Sync job table ID
 * @returns {Object|null} Sync job record
 */
export function getSyncJob(syncJobId) {
  return db.prepare('SELECT * FROM sync_jobs WHERE id = ?').get(syncJobId);
}

/**
 * Get a sync job by job ID (UUID).
 * @param {string} jobId - Unique job identifier
 * @returns {Object|null} Sync job record
 */
export function getSyncJobByJobId(jobId) {
  return db.prepare('SELECT * FROM sync_jobs WHERE job_id = ?').get(jobId);
}

/**
 * Update sync job status.
 * @param {string} jobId - Unique job identifier
 * @param {string} status - New status
 * @param {Object} metrics - Optional metrics { rowsSynced, rowsSkipped, rowsFailed, errorMessage }
 */
export function updateSyncJobStatus(jobId, status, metrics = {}) {
  const stmt = db.prepare(`
    UPDATE sync_jobs
    SET status = ?,
        rows_synced = COALESCE(?, rows_synced),
        rows_skipped = COALESCE(?, rows_skipped),
        rows_failed = COALESCE(?, rows_failed),
        error_message = ?
    WHERE job_id = ?
  `);
  
  stmt.run(
    status,
    metrics.rowsSynced !== undefined ? metrics.rowsSynced : null,
    metrics.rowsSkipped !== undefined ? metrics.rowsSkipped : null,
    metrics.rowsFailed !== undefined ? metrics.rowsFailed : null,
    metrics.errorMessage || null,
    jobId
  );
}

/**
 * Mark sync job as completed.
 * @param {string} jobId - Unique job identifier
 * @param {string} status - Final status (done, failed, cancelled)
 * @param {Object} metrics - Final metrics { rowsSynced, rowsSkipped, rowsFailed, errorMessage }
 */
export function completeSyncJob(jobId, status, metrics = {}) {
  const stmt = db.prepare(`
    UPDATE sync_jobs
    SET status = ?,
        ended_at = CURRENT_TIMESTAMP,
        rows_synced = COALESCE(?, rows_synced),
        rows_skipped = COALESCE(?, rows_skipped),
        rows_failed = COALESCE(?, rows_failed),
        error_message = ?
    WHERE job_id = ?
  `);
  
  stmt.run(
    status,
    metrics.rowsSynced !== undefined ? metrics.rowsSynced : null,
    metrics.rowsSkipped !== undefined ? metrics.rowsSkipped : null,
    metrics.rowsFailed !== undefined ? metrics.rowsFailed : null,
    metrics.errorMessage || null,
    jobId
  );
}

/**
 * Get sync job history for a schedule.
 * @param {number} scheduleId - Sync schedule ID
 * @param {number} limit - Number of records (default 50)
 * @param {number} offset - Pagination offset (default 0)
 * @returns {Object} { records: Array, total: number }
 */
export function getSyncJobHistory(scheduleId, limit = 50, offset = 0) {
  const totalStmt = db.prepare('SELECT COUNT(*) as count FROM sync_jobs WHERE schedule_id = ?');
  const { count: total } = totalStmt.get(scheduleId);
  
  const recordsStmt = db.prepare(`
    SELECT * FROM sync_jobs
    WHERE schedule_id = ?
    ORDER BY started_at DESC
    LIMIT ? OFFSET ?
  `);
  const records = recordsStmt.all(scheduleId, limit, offset);
  
  return { records, total };
}

/**
 * Initialize or get sync cursor log for a schedule.
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} syncType - 'full' or 'incremental'
 * @returns {Object} Sync log record
 */
export function initializeSyncLog(scheduleId, syncType) {
  const existing = db.prepare('SELECT * FROM sync_log WHERE schedule_id = ?').get(scheduleId);
  
  if (existing) {
    return existing;
  }
  
  const stmt = db.prepare(`
    INSERT INTO sync_log (schedule_id, sync_type, last_synced_timestamp, last_synced_row_id, tables_included)
    VALUES (?, ?, NULL, NULL, NULL)
  `);
  
  stmt.run(scheduleId, syncType);
  return db.prepare('SELECT * FROM sync_log WHERE schedule_id = ?').get(scheduleId);
}

/**
 * Get sync cursor log for a schedule.
 * @param {number} scheduleId - Sync schedule ID
 * @returns {Object|null} Sync log record
 */
export function getSyncLog(scheduleId) {
  return db.prepare('SELECT * FROM sync_log WHERE schedule_id = ?').get(scheduleId);
}

/**
 * Update sync cursor log after successful incremental sync.
 * @param {number} scheduleId - Sync schedule ID
 * @param {string|null} lastSyncedTimestamp - Latest timestamp from Source
 * @param {string|null} lastSyncedRowId - Latest row ID (if fallback used)
 * @param {string|null} tablesIncluded - Comma-separated table names
 */
export function updateSyncLog(scheduleId, lastSyncedTimestamp = null, lastSyncedRowId = null, tablesIncluded = null) {
  const stmt = db.prepare(`
    UPDATE sync_log
    SET last_synced_timestamp = COALESCE(?, last_synced_timestamp),
        last_synced_row_id = COALESCE(?, last_synced_row_id),
        tables_included = COALESCE(?, tables_included),
        updated_at = CURRENT_TIMESTAMP
    WHERE schedule_id = ?
  `);
  
  stmt.run(lastSyncedTimestamp, lastSyncedRowId, tablesIncluded, scheduleId);
}

/**
 * Reset sync cursor log (used when switching from full to incremental or vice versa).
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} newSyncType - New sync type
 */
export function resetSyncLog(scheduleId, newSyncType) {
  const stmt = db.prepare(`
    UPDATE sync_log
    SET sync_type = ?,
        last_synced_timestamp = NULL,
        last_synced_row_id = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE schedule_id = ?
  `);
  
  stmt.run(newSyncType, scheduleId);
}

/**
 * Get backup metadata with file info and profile details.
 * @param {number} backupId - backup_runs.id
 * @returns {Object|null} Backup with metadata
 */
export function getBackupMetadata(backupId) {
  return db.prepare(`
    SELECT r.id, r.profile_id AS profileId, r.schedule_id AS scheduleId, r.status, r.file_path AS filePath,
           r.size_bytes AS sizeBytes, r.started_at AS startedAt, r.finished_at AS finishedAt,
           p.name AS profileName, p.host AS sourceHost, p.database_name AS sourceDatabase,
           s.name AS scheduleName
    FROM backup_runs r
    JOIN connection_profiles p ON p.id = r.profile_id
    LEFT JOIN backup_schedules s ON s.id = r.schedule_id
    WHERE r.id = ?
  `).get(backupId);
}

/**
 * Get download history for a backup with user info.
 * @param {number} backupId - backup_runs.id
 * @returns {Array} Download events with timestamps and user info
 */
export function getBackupDownloadHistory(backupId) {
  return db.prepare(`
    SELECT bd.id, bd.backup_id AS backupId, bd.user_id AS userId, u.username,
           bd.download_timestamp AS downloadedAt, bd.bytes_downloaded AS bytesDownloaded,
           bd.completed, bd.http_status AS statusCode, bd.error_message AS errorMessage,
           bd.user_agent AS userAgent, bd.ip_address AS ipAddress
    FROM backup_downloads bd
    JOIN users u ON u.id = bd.user_id
    WHERE bd.backup_id = ?
    ORDER BY bd.download_timestamp DESC
  `).all(backupId);
}
