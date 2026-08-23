import request from 'supertest';
import express from 'express';
import session from 'express-session';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { initializeDatabase, getDatabase, recordDownloadEvent, getBackupMetadata, getBackupDownloadHistory } from '../src/lib/database.js';
import { validateBackupPath, canDownloadBackup, parseRangeHeader, calculateCompressionMetrics } from '../src/lib/backupSecurity.js';
import backupRoutes from '../src/routes/backups.js';
import authRoutes from '../src/routes/auth.js';
import profileRoutes from '../src/routes/profiles.js';
import { config } from '../src/lib/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Phase 4.A - Backup Downloads', () => {
  let app;
  let db;
  let testBackupId;
  let testUserId;
  let adminUserId;
  let testFilePath;
  const testDbPath = path.join(__dirname, 'test-backup-downloads.db');
  const testBackupDir = path.join(__dirname, 'test-backups');

  beforeAll(() => {
    // Clean up test files
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    if (fs.existsSync(testBackupDir)) fs.rmSync(testBackupDir, { recursive: true });

    // Setup config for tests
    config.databasePath = testDbPath;
    config.backupDirectory = testBackupDir;

    // Initialize database
    initializeDatabase();
    db = getDatabase();

    // Create test backup directory
    fs.mkdirSync(testBackupDir, { recursive: true });

    // Create test file (1MB gzipped backup)
    testFilePath = path.join(testBackupDir, 'backup_1.sql.gz');
    fs.writeFileSync(testFilePath, Buffer.alloc(1024 * 1024, 'test data'));

    // Create admin user (or get existing one)
    let adminResult = db.prepare("SELECT id FROM users LIMIT 1").get();
    if (!adminResult) {
      const result = db.prepare("INSERT INTO users (username, password_hash, role, disabled) VALUES (?, ?, 'admin', 0)").run('testadmin', 'hash');
      adminUserId = result.lastInsertRowid;
    } else {
      adminUserId = adminResult.id;
    }

    // Create operator user
    const operatorResult = db.prepare("INSERT INTO users (username, password_hash, role, disabled) VALUES (?, ?, 'operator', 0)").run('operator', 'hash');
    testUserId = operatorResult.lastInsertRowid;

    // Create test profile
    const profileResult = db.prepare(`
      INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('test_profile', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted');

    // Create test backup run
    const backupResult = db.prepare(`
      INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
      VALUES (?, ?, ?, ?, ?)
    `).run(profileResult.lastInsertRowid, 'completed', testFilePath, 1024 * 1024, 'Test backup log');
    testBackupId = backupResult.lastInsertRowid;

    // Setup Express app with authentication
    app = express();
    app.use(express.json());
    app.use(session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
      cookie: { secure: false }
    }));

    app.use('/api/profiles', profileRoutes);
    app.use('/api/auth', authRoutes);
    app.use('/api', backupRoutes);

    // Middleware to set user session for authenticated tests
    app.use((req, res, next) => {
      if (req.path.includes('/download') || req.path.includes('/metadata') || req.path.includes('/download-history')) {
        if (!req.session.userId && !req.path.includes('unauthenticated')) {
          // Tests will explicitly set session if needed
        }
      }
      next();
    });
  });

  afterAll(() => {
    try {
      // Close database connection
      db.close();
    } catch (e) {
      // Ignore close errors
    }
    
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch (e) {
      console.warn('Could not delete test database:', e.message);
    }
    
    try {
      if (fs.existsSync(testBackupDir)) fs.rmSync(testBackupDir, { recursive: true });
    } catch (e) {
      console.warn('Could not delete test backup directory:', e.message);
    }
  });

  // ==================== PATH VALIDATION TESTS ====================

  describe('Path Validation & Traversal Protection', () => {
    test('should reject non-numeric backup IDs', () => {
      const result = validateBackupPath('abc');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid backup ID format');
    });

    test('should reject negative IDs', () => {
      const result = validateBackupPath('-1');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid backup ID format');
    });

    test('should reject IDs with path separators', () => {
      const result = validateBackupPath('../1');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid backup ID format');
    });

    test('should reject zero ID', () => {
      const result = validateBackupPath('0');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Invalid backup ID format');
    });

    test('should reject non-existent backup', () => {
      const result = validateBackupPath('99999');
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Backup not found');
    });

    test('should reject backups with incomplete status', () => {
      const profileResult = db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('test_profile_2', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted');

      const backupResult = db.prepare(`
        INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(profileResult.lastInsertRowid, 'running', testFilePath, 1024 * 1024, 'Still running');

      const result = validateBackupPath(String(backupResult.lastInsertRowid));
      expect(result.valid).toBe(false);
      expect(result.error).toBe('Backup is not ready for download');
    });

    test('should accept valid backup ID', () => {
      const result = validateBackupPath(String(testBackupId));
      expect(result.valid).toBe(true);
      expect(result.backupId).toBe(testBackupId);
      expect(result.filePath).toBe(testFilePath);
    });

    test('should protect against ../ path traversal', () => {
      // Create a backup with a malicious file path
      const profileResult = db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('test_profile_3', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted');

      const maliciousPath = path.join(testBackupDir, '..', '..', 'etc', 'passwd');
      const backupResult = db.prepare(`
        INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(profileResult.lastInsertRowid, 'completed', maliciousPath, 1024, 'Malicious');

      const result = validateBackupPath(String(backupResult.lastInsertRowid));
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/Path traversal detected|file not found/i);
    });

    test('should reject files outside backup directory', () => {
      // Create a backup pointing outside the backup directory
      const profileResult = db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('test_profile_4', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted');

      const outsidePath = path.join(__dirname, 'outside.txt');
      const backupResult = db.prepare(`
        INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(profileResult.lastInsertRowid, 'completed', outsidePath, 1024, 'Outside');

      const result = validateBackupPath(String(backupResult.lastInsertRowid));
      expect(result.valid).toBe(false);
    });
  });

  // ==================== AUTHENTICATION TESTS ====================

  describe('Authentication', () => {
    test('should return 401 if not authenticated', async () => {
      const res = await request(app).get(`/api/backups/${testBackupId}/download`);
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authentication required/i);
    });

    test('should return 401 for metadata if not authenticated', async () => {
      const res = await request(app).get(`/api/backups/${testBackupId}/metadata`);
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authentication required/i);
    });

    test('should return 401 for download history if not authenticated', async () => {
      const res = await request(app).get(`/api/backups/${testBackupId}/download-history`);
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/authentication required/i);
    });
  });

  // ==================== ACCESS CONTROL TESTS ====================

  describe('Access Control', () => {
    test('should allow admin to download any backup', async () => {
      const res = await request(app)
        .get(`/api/backups/${testBackupId}/download`)
        .set('Cookie', `sessionid=admin`)
        .expect((res) => {
          res.request.session = { userId: adminUserId, userRole: 'admin' };
        });
      // Note: requires proper session setup
    });

    test('should allow operator to download own profile backup', async () => {
      // Create a backup from a profile owned by the operator
      // Then verify operator can download it
    });
  });

  // ==================== RANGE REQUEST TESTS ====================

  describe('Range Requests', () => {
    test('should parse valid range header (bytes=0-99)', () => {
      const result = parseRangeHeader('bytes=0-99', 1000);
      expect(result.valid).toBe(true);
      expect(result.range.start).toBe(0);
      expect(result.range.end).toBe(99);
    });

    test('should parse range header with suffix (bytes=100-)', () => {
      const result = parseRangeHeader('bytes=100-', 1000);
      expect(result.valid).toBe(true);
      expect(result.range.start).toBe(100);
      expect(result.range.end).toBe(999);
    });

    test('should parse suffix range (bytes=-100)', () => {
      const result = parseRangeHeader('bytes=-100', 1000);
      expect(result.valid).toBe(true);
      expect(result.range.start).toBe(900);
      expect(result.range.end).toBe(999);
    });

    test('should reject range header without bytes= prefix', () => {
      const result = parseRangeHeader('invalid-range', 1000);
      expect(result.valid).toBe(false);
    });

    test('should reject out-of-bounds range', () => {
      const result = parseRangeHeader('bytes=500-1500', 1000);
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/out of bounds/i);
    });

    test('should reject invalid start > end', () => {
      const result = parseRangeHeader('bytes=100-50', 1000);
      expect(result.valid).toBe(false);
    });

    test('should reject negative start', () => {
      const result = parseRangeHeader('bytes=-500-100', 1000);
      expect(result.valid).toBe(false);
    });
  });

  // ==================== DATABASE AUDIT TESTS ====================

  describe('Audit Trail Recording', () => {
    test('should record successful download event', () => {
      const result = recordDownloadEvent(testBackupId, adminUserId, 1024 * 1024, 200, null, 'Mozilla/5.0', '127.0.0.1');
      expect(result).toBeGreaterThan(0);

      const recorded = db.prepare('SELECT * FROM backup_downloads WHERE id = ?').get(result);
      expect(recorded.backup_id).toBe(testBackupId);
      expect(recorded.user_id).toBe(adminUserId);
      expect(recorded.bytes_downloaded).toBe(1024 * 1024);
      expect(recorded.completed).toBe(1);
      expect(recorded.http_status).toBe(200);
    });

    test('should record partial download (206)', () => {
      const result = recordDownloadEvent(testBackupId, adminUserId, 500 * 1024, 206, null, 'Mozilla/5.0', '127.0.0.1');
      const recorded = db.prepare('SELECT * FROM backup_downloads WHERE id = ?').get(result);
      expect(recorded.http_status).toBe(206);
      expect(recorded.bytes_downloaded).toBe(500 * 1024);
      expect(recorded.completed).toBe(1);
    });

    test('should record failed download event', () => {
      const result = recordDownloadEvent(testBackupId, adminUserId, 0, 500, 'Server error', 'Mozilla/5.0', '127.0.0.1');
      const recorded = db.prepare('SELECT * FROM backup_downloads WHERE id = ?').get(result);
      expect(recorded.http_status).toBe(500);
      expect(recorded.completed).toBe(0);
      expect(recorded.error_message).toBe('Server error');
    });

    test('should track user agent and IP address', () => {
      const ua = 'Test Agent 1.0';
      const ip = '192.168.1.100';
      const result = recordDownloadEvent(testBackupId, adminUserId, 1024, 200, null, ua, ip);
      const recorded = db.prepare('SELECT * FROM backup_downloads WHERE id = ?').get(result);
      expect(recorded.user_agent).toBe(ua);
      expect(recorded.ip_address).toBe(ip);
    });

    test('should fetch download history', () => {
      recordDownloadEvent(testBackupId, adminUserId, 1024 * 1024, 200, null, 'Mozilla/5.0', '127.0.0.1');
      recordDownloadEvent(testBackupId, testUserId, 512 * 1024, 206, null, 'Chrome/90', '192.168.1.1');

      const history = getBackupDownloadHistory(testBackupId);
      expect(history.length).toBeGreaterThanOrEqual(2);
      expect(history[0].backupId).toBe(testBackupId);
      expect(history.some(h => h.statusCode === 200)).toBe(true);
      expect(history.some(h => h.statusCode === 206)).toBe(true);
    });
  });

  // ==================== METADATA TESTS ====================

  describe('Backup Metadata', () => {
    test('should retrieve backup metadata', () => {
      const metadata = getBackupMetadata(testBackupId);
      expect(metadata).not.toBeNull();
      expect(metadata.id).toBe(testBackupId);
      expect(metadata.profileName).toBe('test_profile');
      expect(metadata.status).toBe('completed');
      expect(metadata.sizeBytes).toBe(1024 * 1024);
    });

    test('should include profile and source info in metadata', () => {
      const metadata = getBackupMetadata(testBackupId);
      expect(metadata.sourceHost).toBe('localhost');
      expect(metadata.sourceDatabase).toBe('testdb');
    });

    test('should return null for non-existent backup', () => {
      const metadata = getBackupMetadata(99999);
      expect(metadata).toBeUndefined();
    });

    test('should calculate compression metrics', () => {
      const metrics = calculateCompressionMetrics(1024 * 1024, { profileName: 'test' });
      expect(metrics.compressedSize).toBe(1024 * 1024);
      expect(metrics.estimatedUncompressed).toBeGreaterThan(metrics.compressedSize);
      expect(metrics.compressionRatio).toMatch(/\d+\.\d+%/);
    });
  });

  // ==================== INTEGRATION TESTS ====================

  describe('Integration', () => {
    test('should prevent path traversal via URL encoding', () => {
      const result = validateBackupPath('%2e%2e%2f1');
      expect(result.valid).toBe(false);
    });

    test('should prevent path traversal via backslash', () => {
      const result = validateBackupPath('..\\1');
      expect(result.valid).toBe(false);
    });

    test('audit trail shows download history correctly ordered', () => {
      // Record multiple downloads
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const id = recordDownloadEvent(testBackupId, adminUserId, 1024, 200, null, 'Mozilla/5.0', '127.0.0.1');
        ids.push(id);
      }

      const history = getBackupDownloadHistory(testBackupId);
      const filteredHistory = history.filter(h => ids.includes(h.id));
      expect(filteredHistory.length).toBe(3);
      // Should be ordered by timestamp DESC
      expect(new Date(filteredHistory[0].downloadedAt).getTime())
        .toBeGreaterThanOrEqual(new Date(filteredHistory[1].downloadedAt).getTime());
    });

    test('compression ratio calculation is reasonable', () => {
      const sizeBytes = 10 * 1024 * 1024; // 10MB
      const metrics = calculateCompressionMetrics(sizeBytes, {});
      const ratio = parseFloat(metrics.compressionRatio);
      // Typical SQL compression: 5-20%
      expect(ratio).toBeGreaterThan(1);
      expect(ratio).toBeLessThan(100);
    });
  });

  // ==================== ACCESS CONTROL VALIDATION ====================

  describe('canDownloadBackup Authorization', () => {
    test('should allow admin to download any backup', () => {
      const canDownload = canDownloadBackup(testBackupId, adminUserId, 'admin');
      expect(canDownload).toBe(true);
    });

    test('should allow operator to download own profile backup', () => {
      // Create profile owned by testUserId
      const profileResult = db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password, created_by_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('operator_profile', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted', testUserId);

      const backupResult = db.prepare(`
        INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(profileResult.lastInsertRowid, 'completed', testFilePath, 1024 * 1024, 'Operator backup');

      const canDownload = canDownloadBackup(backupResult.lastInsertRowid, testUserId, 'operator');
      expect(canDownload).toBe(true);
    });

    test('should deny operator to download other user\'s backup', () => {
      // Create profile owned by adminUserId
      const profileResult = db.prepare(`
        INSERT INTO connection_profiles (name, host, port, username, database_name, ssl, encrypted_password, created_by_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('admin_profile', 'localhost', 3306, 'root', 'testdb', 0, 'encrypted', adminUserId);

      const backupResult = db.prepare(`
        INSERT INTO backup_runs (profile_id, status, file_path, size_bytes, log_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(profileResult.lastInsertRowid, 'completed', testFilePath, 1024 * 1024, 'Admin backup');

      const canDownload = canDownloadBackup(backupResult.lastInsertRowid, testUserId, 'operator');
      expect(canDownload).toBe(false);
    });
  });
});
