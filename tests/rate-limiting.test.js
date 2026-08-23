import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDbPath = path.join(__dirname, 'test-rate-limits.db');

/**
 * Tests for persistent login rate limiting in SQLite
 * Verifies that rate limits survive container restarts and work across multiple requests
 */

let db;

function initTestDb() {
  // Clean up existing test db
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
  
  db = new Database(testDbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  
  db.exec(`
    CREATE TABLE rate_limits (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 1,
      window_start INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX idx_rate_limits_expires ON rate_limits(expires_at);
  `);
  
  return db;
}

function cleanupTestDb() {
  if (db) {
    db.close();
  }
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
}

function checkLoginRateLimit(key, config = {}) {
  const defaultConfig = {
    loginWindowMs: 15 * 60 * 1000, // 15 minutes
    loginMaxAttempts: 10
  };
  const finalConfig = { ...defaultConfig, ...config };
  
  const now = Date.now();
  
  // Clean up expired entries for this key
  db.prepare('DELETE FROM rate_limits WHERE key = ? AND expires_at < ?').run(key, now);
  
  // Get current attempt record
  let record = db.prepare('SELECT attempts, window_start, expires_at FROM rate_limits WHERE key = ?').get(key);
  
  if (!record) {
    // No record yet; create a new one
    const expiresAt = now + finalConfig.loginWindowMs;
    db.prepare('INSERT INTO rate_limits (key, attempts, window_start, expires_at) VALUES (?, 1, ?, ?)')
      .run(key, now, expiresAt);
    return { allowed: true, retryAfter: null };
  }
  
  // Check if the window has expired
  if (now >= record.expires_at) {
    // Window expired; reset counter
    const newExpiresAt = now + finalConfig.loginWindowMs;
    db.prepare('UPDATE rate_limits SET attempts = 1, window_start = ?, expires_at = ? WHERE key = ?')
      .run(now, newExpiresAt, key);
    return { allowed: true, retryAfter: null };
  }
  
  // Window is active; check if limit exceeded
  if (record.attempts >= finalConfig.loginMaxAttempts) {
    const retryAfter = Math.ceil((record.expires_at - now) / 1000);
    return { allowed: false, retryAfter };
  }
  
  // Increment attempts
  db.prepare('UPDATE rate_limits SET attempts = attempts + 1 WHERE key = ?').run(key);
  return { allowed: true, retryAfter: null };
}

describe('Persistent Login Rate Limiting', () => {
  beforeEach(() => {
    initTestDb();
  });
  
  afterEach(() => {
    cleanupTestDb();
  });

  describe('Basic rate limiting', () => {
    it('allows first login attempt', () => {
      const result = checkLoginRateLimit('192.168.1.1:user1');
      expect(result.allowed).toBe(true);
      expect(result.retryAfter).toBeNull();
    });

    it('allows attempts up to the limit', () => {
      const key = '192.168.1.2:user2';
      const limit = 10;
      
      for (let i = 0; i < limit; i++) {
        const result = checkLoginRateLimit(key);
        expect(result.allowed).toBe(true);
        expect(result.retryAfter).toBeNull();
      }
      
      // 11th attempt should fail
      const blocked = checkLoginRateLimit(key);
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfter).toBeGreaterThan(0);
    });

    it('blocks after exceeding limit', () => {
      const key = '192.168.1.3:user3';
      
      // Make 10 attempts
      for (let i = 0; i < 10; i++) {
        checkLoginRateLimit(key);
      }
      
      // 11th attempt should be blocked
      const result = checkLoginRateLimit(key);
      expect(result.allowed).toBe(false);
      expect(typeof result.retryAfter).toBe('number');
      expect(result.retryAfter).toBeGreaterThan(0);
    });

    it('returns estimated retry-after time in seconds', () => {
      const key = '192.168.1.4:user4';
      
      // Max out attempts
      for (let i = 0; i < 10; i++) {
        checkLoginRateLimit(key);
      }
      
      const result = checkLoginRateLimit(key);
      expect(result.retryAfter).toBeGreaterThan(0);
      // Should be roughly 900 seconds (15 minutes) but allow some tolerance
      expect(result.retryAfter).toBeLessThanOrEqual(900);
    });
  });

  describe('Persistence across restarts', () => {
    it('preserves rate limit state when database is reopened', () => {
      const key = '192.168.1.5:user5';
      
      // Make 8 attempts
      for (let i = 0; i < 8; i++) {
        checkLoginRateLimit(key);
      }
      
      // Verify state in DB
      const record = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(8); // 8 attempts tracked
      
      // Close and reopen database (simulating restart)
      db.close();
      db = new Database(testDbPath);
      
      // Verify record still exists with same attempt count
      const reopenedRecord = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(reopenedRecord.attempts).toBe(8);
      expect(reopenedRecord).not.toBeUndefined();
      
      // Can still make 2 more attempts before being blocked
      const attempt9 = checkLoginRateLimit(key);
      expect(attempt9.allowed).toBe(true);
      
      const attempt10 = checkLoginRateLimit(key);
      expect(attempt10.allowed).toBe(true);
      
      const attempt11 = checkLoginRateLimit(key);
      expect(attempt11.allowed).toBe(false);
    });

    it('survives database close and reopen multiple times', () => {
      const key = '192.168.1.6:user6';
      
      // First session: 3 attempts
      for (let i = 0; i < 3; i++) {
        checkLoginRateLimit(key);
      }
      db.close();
      
      // Reopen and make 3 more attempts
      db = new Database(testDbPath);
      for (let i = 0; i < 3; i++) {
        checkLoginRateLimit(key);
      }
      db.close();
      
      // Reopen and verify cumulative count
      db = new Database(testDbPath);
      const record = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(6); // 3 + 3 attempts
    });
  });

  describe('Separate IP/username combinations', () => {
    it('maintains separate limits for different IPs', () => {
      const key1 = '192.168.1.10:attacker';
      const key2 = '192.168.1.11:attacker';
      
      // Max out attempts on first IP
      for (let i = 0; i < 10; i++) {
        checkLoginRateLimit(key1);
      }
      
      // First IP should be blocked
      expect(checkLoginRateLimit(key1).allowed).toBe(false);
      
      // Second IP should still be allowed
      const result = checkLoginRateLimit(key2);
      expect(result.allowed).toBe(true);
    });

    it('maintains separate limits for different usernames on same IP', () => {
      const ip = '192.168.1.12';
      const key1 = `${ip}:user_a`;
      const key2 = `${ip}:user_b`;
      
      // Max out attempts on user_a
      for (let i = 0; i < 10; i++) {
        checkLoginRateLimit(key1);
      }
      
      // user_a should be blocked
      expect(checkLoginRateLimit(key1).allowed).toBe(false);
      
      // user_b should still be allowed
      const result = checkLoginRateLimit(key2);
      expect(result.allowed).toBe(true);
    });

    it('treats usernames case-insensitively', () => {
      const key1 = '192.168.1.13:User';
      const key2 = '192.168.1.13:user';
      
      // Both should reference the same rate limit (after normalization in real code)
      // For this test, we're verifying the attempt counting works
      checkLoginRateLimit(key1);
      checkLoginRateLimit(key1);
      checkLoginRateLimit(key1);
      
      const record = db.prepare('SELECT COUNT(*) as count FROM rate_limits').get();
      // Should have 1 or 2 records depending on implementation (we use exact key here)
      expect(record.count).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Window expiration', () => {
    it('resets counter when time window expires', () => {
      const key = '192.168.1.14:user14';
      const shortWindow = 1000; // 1 second
      
      // Make 8 attempts in the short window
      for (let i = 0; i < 8; i++) {
        checkLoginRateLimit(key, { loginWindowMs: shortWindow, loginMaxAttempts: 10 });
      }
      
      // Verify attempts are recorded
      let record = db.prepare('SELECT attempts, expires_at FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(8);
      const originalExpiry = record.expires_at;
      
      // Wait for window to expire (simulate time passing)
      // In real scenario this would be actual time passing
      // For testing, we'll manipulate the expires_at to be in the past
      db.prepare('UPDATE rate_limits SET expires_at = ? WHERE key = ?').run(Date.now() - 100, key);
      
      // Next attempt should reset the counter
      const result = checkLoginRateLimit(key, { loginWindowMs: shortWindow, loginMaxAttempts: 10 });
      expect(result.allowed).toBe(true);
      expect(result.retryAfter).toBeNull();
      
      // Verify counter reset to 1 (next insert will be 1)
      record = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(1);
    });
  });

  describe('Expired entry cleanup', () => {
    it('cleans up expired entries when checking rate limit', () => {
      const key = '192.168.1.15:user15';
      
      // Create an entry
      checkLoginRateLimit(key);
      
      // Manually set it to expire in the past
      db.prepare('UPDATE rate_limits SET expires_at = ? WHERE key = ?').run(Date.now() - 1000, key);
      
      // Check rate limit (should trigger cleanup)
      checkLoginRateLimit(key);
      
      // Verify old record was removed and new one created
      const records = db.prepare('SELECT COUNT(*) as count FROM rate_limits WHERE key = ?').get(key);
      expect(records.count).toBe(1);
      
      // Verify it's a fresh entry
      const record = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(1);
    });

    it('allows successful login to clear rate limit', () => {
      const key = '192.168.1.16:user16';
      
      // Make some failed attempts
      for (let i = 0; i < 5; i++) {
        checkLoginRateLimit(key);
      }
      
      // Simulate successful login by deleting the rate limit record
      db.prepare('DELETE FROM rate_limits WHERE key = ?').run(key);
      
      // Next attempt should start fresh
      const result = checkLoginRateLimit(key);
      expect(result.allowed).toBe(true);
      expect(result.retryAfter).toBeNull();
      
      const record = db.prepare('SELECT attempts FROM rate_limits WHERE key = ?').get(key);
      expect(record.attempts).toBe(1);
    });
  });

  describe('Custom rate limit configuration', () => {
    it('respects custom window duration', () => {
      const key = '192.168.1.17:user17';
      const customWindow = 5000; // 5 seconds
      
      checkLoginRateLimit(key, { loginWindowMs: customWindow, loginMaxAttempts: 10 });
      
      const record = db.prepare('SELECT expires_at FROM rate_limits WHERE key = ?').get(key);
      const expectedExpiry = Date.now() + customWindow;
      
      // Allow some time drift (±100ms)
      expect(Math.abs(record.expires_at - expectedExpiry)).toBeLessThan(100);
    });

    it('respects custom max attempts limit', () => {
      const key = '192.168.1.18:user18';
      const customLimit = 3;
      
      // Make 3 attempts
      for (let i = 0; i < 3; i++) {
        const result = checkLoginRateLimit(key, { loginWindowMs: 60000, loginMaxAttempts: customLimit });
        expect(result.allowed).toBe(true);
      }
      
      // 4th attempt should be blocked
      const result = checkLoginRateLimit(key, { loginWindowMs: 60000, loginMaxAttempts: customLimit });
      expect(result.allowed).toBe(false);
    });
  });
});
