import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDir = path.join(__dirname, 'test-backups');

/**
 * Tests for backup encryption, checksums, and concurrency limits
 */

// Mock backup encryption functions
function createTestEncryptionKey() {
  return crypto.createHash('sha256').update('test-backup-key').digest();
}

function encryptBackup(content, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { encrypted, iv, authTag };
}

function decryptBackup(encrypted, key, iv, authTag) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function generateChecksum(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

describe('Backup Encryption, Checksums, and Concurrency', () => {
  beforeAll(() => {
    if (!fs.existsSync(testDir)) {
      fs.mkdirSync(testDir, { recursive: true });
    }
  });

  afterAll(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('Backup Encryption (AES-256-GCM)', () => {
    it('encrypts backup content with random IV', () => {
      const key = createTestEncryptionKey();
      const content = Buffer.from('SELECT * FROM users;');
      const { encrypted, iv, authTag } = encryptBackup(content, key);

      expect(encrypted).toBeDefined();
      expect(iv).toHaveLength(12); // AES-GCM standard IV length
      expect(authTag).toHaveLength(16); // GCM auth tag length
      expect(encrypted.toString()).not.toContain('SELECT'); // Not plaintext
    });

    it('encrypts same content differently with different IVs', () => {
      const key = createTestEncryptionKey();
      const content = Buffer.from('SELECT * FROM users;');

      const { encrypted: e1 } = encryptBackup(content, key);
      const { encrypted: e2 } = encryptBackup(content, key);

      expect(e1).not.toEqual(e2); // Different due to random IVs
    });

    it('decrypts encrypted content correctly', () => {
      const key = createTestEncryptionKey();
      const original = Buffer.from('SELECT * FROM users; INSERT INTO logs VALUES (1);');
      const { encrypted, iv, authTag } = encryptBackup(original, key);

      const decrypted = decryptBackup(encrypted, key, iv, authTag);
      expect(decrypted).toEqual(original);
    });

    it('detects tampering with auth tag validation', () => {
      const key = createTestEncryptionKey();
      const content = Buffer.from('SELECT * FROM users;');
      const { encrypted, iv, authTag } = encryptBackup(content, key);

      // Tamper with auth tag
      const tamperedTag = Buffer.from(authTag);
      tamperedTag[0] ^= 0xFF;

      expect(() => {
        decryptBackup(encrypted, key, iv, tamperedTag);
      }).toThrow();
    });

    it('fails to decrypt with wrong key', () => {
      const key1 = createTestEncryptionKey();
      const key2 = crypto.createHash('sha256').update('different-key').digest();
      const content = Buffer.from('SELECT * FROM users;');
      const { encrypted, iv, authTag } = encryptBackup(content, key1);

      expect(() => {
        decryptBackup(encrypted, key2, iv, authTag);
      }).toThrow();
    });

    it('stores and retrieves encryption metadata', () => {
      const key = createTestEncryptionKey();
      const content = Buffer.from('SELECT * FROM users;');
      const { encrypted, iv, authTag } = encryptBackup(content, key);

      const metaPath = path.join(testDir, 'test-backup.sql.gz.meta.json');
      const metadata = {
        encrypted: true,
        iv: iv.toString('base64'),
        authTag: authTag.toString('base64')
      };
      fs.writeFileSync(metaPath, JSON.stringify(metadata));

      const stored = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      expect(stored.encrypted).toBe(true);
      expect(Buffer.from(stored.iv, 'base64')).toEqual(iv);
      expect(Buffer.from(stored.authTag, 'base64')).toEqual(authTag);

      fs.unlinkSync(metaPath);
    });
  });

  describe('Backup Checksums (SHA256)', () => {
    it('generates consistent SHA256 checksum for same content', () => {
      const content = Buffer.from('SELECT * FROM users;');
      const checksum1 = generateChecksum(content);
      const checksum2 = generateChecksum(content);

      expect(checksum1).toBe(checksum2);
      expect(checksum1).toMatch(/^[a-f0-9]{64}$/); // SHA256 hex format
    });

    it('generates different checksums for different content', () => {
      const content1 = Buffer.from('SELECT * FROM users;');
      const content2 = Buffer.from('SELECT * FROM users; INSERT INTO logs VALUES (1);');

      const checksum1 = generateChecksum(content1);
      const checksum2 = generateChecksum(content2);

      expect(checksum1).not.toBe(checksum2);
    });

    it('detects even single-byte corruption', () => {
      const original = Buffer.from('SELECT * FROM users;');
      const corrupted = Buffer.from('SELECT * FROM userd;'); // Changed 's' to 'd'

      const checksum1 = generateChecksum(original);
      const checksum2 = generateChecksum(corrupted);

      expect(checksum1).not.toBe(checksum2);
    });

    it('stores checksum alongside backup file', () => {
      const backupPath = path.join(testDir, 'backup.sql.gz');
      const checksumPath = `${backupPath}.sha256`;
      const content = Buffer.from('SELECT * FROM users;');
      const checksum = generateChecksum(content);

      fs.writeFileSync(backupPath, content);
      fs.writeFileSync(checksumPath, checksum);

      expect(fs.existsSync(checksumPath)).toBe(true);
      const storedChecksum = fs.readFileSync(checksumPath, 'utf8').trim();
      expect(storedChecksum).toBe(checksum);

      fs.unlinkSync(backupPath);
      fs.unlinkSync(checksumPath);
    });

    it('validates backup integrity with checksum', () => {
      const backupPath = path.join(testDir, 'backup.sql.gz');
      const checksumPath = `${backupPath}.sha256`;
      const content = Buffer.from('SELECT * FROM users;');
      const checksum = generateChecksum(content);

      fs.writeFileSync(backupPath, content);
      fs.writeFileSync(checksumPath, checksum);

      // Verify integrity
      const storedChecksum = fs.readFileSync(checksumPath, 'utf8').trim();
      const calculatedChecksum = generateChecksum(content);
      const valid = storedChecksum === calculatedChecksum;
      expect(valid).toBe(true);

      // Corrupt backup and verify detection
      const corrupted = Buffer.from('SELECT * FROM userd;');
      const corruptedChecksum = generateChecksum(corrupted);
      expect(corruptedChecksum).not.toBe(storedChecksum);

      fs.unlinkSync(backupPath);
      fs.unlinkSync(checksumPath);
    });
  });

  describe('Concurrency Limits (Queue)', () => {
    it('tracks concurrent operations with queue', () => {
      const queue = { migrations: 0, backups: 0 };
      const maxMigrations = 1;
      const maxBackups = 2;

      // Can start first migration
      expect(queue.migrations < maxMigrations).toBe(true);
      queue.migrations++;
      expect(queue.migrations).toBe(1);

      // Cannot start second migration
      expect(queue.migrations < maxMigrations).toBe(false);

      // Can start both backups
      expect(queue.backups < maxBackups).toBe(true);
      queue.backups++;
      expect(queue.backups < maxBackups).toBe(true);
      queue.backups++;
      expect(queue.backups).toBe(2);

      // Cannot start third backup
      expect(queue.backups < maxBackups).toBe(false);
    });

    it('implements fair queueing with FIFO', () => {
      const queue = [];
      const operations = ['backup-1', 'backup-2', 'migration-1', 'backup-3'];

      for (const op of operations) {
        queue.push(op);
      }

      expect(queue[0]).toBe('backup-1');
      const processed = queue.shift();
      expect(processed).toBe('backup-1');
      expect(queue[0]).toBe('backup-2');
    });

    it('prevents concurrent migrations when limit is 1', () => {
      const concurrentMigrations = { current: 0, max: 1 };

      function canStartMigration() {
        return concurrentMigrations.current < concurrentMigrations.max;
      }

      expect(canStartMigration()).toBe(true);
      concurrentMigrations.current++;

      expect(canStartMigration()).toBe(false);
      concurrentMigrations.current--;

      expect(canStartMigration()).toBe(true);
    });

    it('allows up to 2 concurrent backups', () => {
      const concurrentBackups = { current: 0, max: 2 };

      function canStartBackup() {
        return concurrentBackups.current < concurrentBackups.max;
      }

      expect(canStartBackup()).toBe(true);
      concurrentBackups.current++;
      expect(canStartBackup()).toBe(true);
      concurrentBackups.current++;
      expect(canStartBackup()).toBe(false);

      concurrentBackups.current--;
      expect(canStartBackup()).toBe(true);
    });

    it('returns 409 Conflict when limit exceeded', () => {
      const maxConcurrent = 1;
      let currentCount = 0;

      function tryStartOperation() {
        if (currentCount >= maxConcurrent) {
          return { status: 409, error: 'Queue is full' };
        }
        currentCount++;
        return { status: 200, ok: true };
      }

      const result1 = tryStartOperation();
      expect(result1.status).toBe(200);

      const result2 = tryStartOperation();
      expect(result2.status).toBe(409);
      expect(result2.error).toContain('Queue');
    });

    it('provides queue position for blocked operations', () => {
      const queue = [];
      const maxConcurrent = 1;

      function enqueueOperation(opId) {
        if (queue.length >= maxConcurrent) {
          const position = queue.length;
          queue.push(opId);
          return { queued: true, position };
        }
        queue.push(opId);
        return { queued: false };
      }

      const r1 = enqueueOperation('op-1');
      expect(r1.queued).toBe(false);

      const r2 = enqueueOperation('op-2');
      expect(r2.queued).toBe(true);
      expect(r2.position).toBe(1);

      const r3 = enqueueOperation('op-3');
      expect(r3.queued).toBe(true);
      expect(r3.position).toBe(2);
    });

    it('respects configurable concurrency limits', () => {
      const config = { maxMigrations: 1, maxBackups: 2 };
      let running = { migrations: 0, backups: 0 };

      function canStartMigration() {
        return running.migrations < config.maxMigrations;
      }

      function canStartBackup() {
        return running.backups < config.maxBackups;
      }

      expect(canStartMigration()).toBe(true);
      expect(canStartBackup()).toBe(true);

      // Change config
      config.maxMigrations = 2;
      config.maxBackups = 1;

      running.migrations = 1;
      running.backups = 0;

      expect(canStartMigration()).toBe(true); // Now allows 2
      expect(canStartBackup()).toBe(true);

      running.backups = 1;
      expect(canStartBackup()).toBe(false); // Now only allows 1
    });
  });

  describe('Integration: Encrypted Backup with Checksum', () => {
    it('creates, encrypts, and verifies backup in full workflow', () => {
      const key = createTestEncryptionKey();
      const backupContent = Buffer.from('SELECT * FROM users; SELECT * FROM orders;');

      // Step 1: Encrypt
      const { encrypted, iv, authTag } = encryptBackup(backupContent, key);

      // Step 2: Generate checksum
      const checksum = generateChecksum(encrypted);

      // Step 3: Store metadata
      const backupPath = path.join(testDir, 'production.sql.gz');
      const metaPath = `${backupPath}.meta.json`;
      const checksumPath = `${backupPath}.sha256`;

      fs.writeFileSync(backupPath, encrypted);
      fs.writeFileSync(metaPath, JSON.stringify({ encrypted: true, iv: iv.toString('base64'), authTag: authTag.toString('base64') }));
      fs.writeFileSync(checksumPath, checksum);

      // Step 4: Verify on restore
      const storedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const storedChecksum = fs.readFileSync(checksumPath, 'utf8').trim();
      const encryptedContent = fs.readFileSync(backupPath);

      const checksumValid = generateChecksum(encryptedContent) === storedChecksum;
      expect(checksumValid).toBe(true);

      // Step 5: Decrypt
      const decrypted = decryptBackup(
        encryptedContent,
        key,
        Buffer.from(storedMeta.iv, 'base64'),
        Buffer.from(storedMeta.authTag, 'base64')
      );

      expect(decrypted).toEqual(backupContent);

      // Cleanup
      fs.unlinkSync(backupPath);
      fs.unlinkSync(metaPath);
      fs.unlinkSync(checksumPath);
    });
  });
});
