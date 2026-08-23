import { describe, it, expect } from '@jest/globals';
import { isValidIdentifier, quoteIdentifier } from '../src/lib/mysql.js';

/**
 * Tests for SQL injection prevention
 * Uses real identifier validation functions from mysql.js
 */

describe('SQL Injection Prevention', () => {
  describe('isValidIdentifier', () => {
    it('accepts simple alphanumeric table names', () => {
      expect(isValidIdentifier('users')).toBe(true);
      expect(isValidIdentifier('connection_profiles')).toBe(true);
      expect(isValidIdentifier('backup_runs')).toBe(true);
    });

    it('accepts underscores and numbers', () => {
      expect(isValidIdentifier('table_1')).toBe(true);
      expect(isValidIdentifier('_private')).toBe(true);
      expect(isValidIdentifier('test123')).toBe(true);
    });

    it('accepts backticks used for quoting', () => {
      expect(isValidIdentifier('`users`')).toBe(true);
      expect(isValidIdentifier('`order`')).toBe(true); // reserved word
    });

    it('rejects SQL injection attempts with comments', () => {
      expect(isValidIdentifier('users--')).toBe(false);
      expect(isValidIdentifier('users/*comment*/')).toBe(false);
      expect(isValidIdentifier('users#comment')).toBe(false);
    });

    it('rejects injection attempts with semicolons', () => {
      expect(isValidIdentifier('users;DROP')).toBe(false);
      expect(isValidIdentifier('users;')).toBe(false);
    });

    it('rejects injection with quotes', () => {
      expect(isValidIdentifier("users' OR '1'='1")).toBe(false);
      expect(isValidIdentifier('users" OR "1"="1')).toBe(false);
      expect(isValidIdentifier("users'--")).toBe(false);
    });

    it('rejects injection with parentheses and logic', () => {
      expect(isValidIdentifier('users) UNION SELECT')).toBe(false);
      expect(isValidIdentifier('(SELECT * FROM')).toBe(false);
    });

    it('rejects injection with spaces', () => {
      expect(isValidIdentifier('users DROP TABLE')).toBe(false);
      expect(isValidIdentifier('table name')).toBe(false);
    });

    it('rejects null and empty strings', () => {
      expect(isValidIdentifier(null)).toBe(false);
      expect(isValidIdentifier(undefined)).toBe(false);
      expect(isValidIdentifier('')).toBe(false);
    });

    it('rejects non-string types', () => {
      expect(isValidIdentifier(123)).toBe(false);
      expect(isValidIdentifier({})).toBe(false);
      expect(isValidIdentifier([])).toBe(false);
    });

    it('rejects identifiers longer than 255 characters', () => {
      expect(isValidIdentifier('a'.repeat(256))).toBe(false);
    });

    it('accepts identifiers exactly 255 characters', () => {
      expect(isValidIdentifier('a'.repeat(255))).toBe(true);
    });

    it('rejects backslashes', () => {
      expect(isValidIdentifier('users\\')).toBe(false);
      expect(isValidIdentifier('users\\x00')).toBe(false);
    });

    it('rejects control characters', () => {
      expect(isValidIdentifier('users\x00')).toBe(false);
      expect(isValidIdentifier('users\n')).toBe(false);
      expect(isValidIdentifier('users\r')).toBe(false);
    });
  });

  describe('quoteIdentifier', () => {
    it('quotes valid identifiers with backticks', () => {
      expect(quoteIdentifier('users')).toBe('`users`');
      expect(quoteIdentifier('connection_profiles')).toBe('`connection_profiles`');
    });

    it('handles already-quoted identifiers by re-quoting', () => {
      expect(quoteIdentifier('`users`')).toBe('`users`');
      expect(quoteIdentifier('`table`')).toBe('`table`');
    });

    it('throws on invalid identifiers', () => {
      expect(() => quoteIdentifier("users' OR '1'='1")).toThrow('Invalid identifier');
      expect(() => quoteIdentifier('users--')).toThrow('Invalid identifier');
      expect(() => quoteIdentifier('users;DROP')).toThrow('Invalid identifier');
    });

    it('throws on null/empty', () => {
      expect(() => quoteIdentifier(null)).toThrow('Invalid identifier');
      expect(() => quoteIdentifier('')).toThrow('Invalid identifier');
    });

    it('throws on non-string types', () => {
      expect(() => quoteIdentifier(123)).toThrow('Invalid identifier');
      expect(() => quoteIdentifier({})).toThrow('Invalid identifier');
    });

    it('produces safe SQL-ready output', () => {
      const result = quoteIdentifier('users');
      // Should be safe to interpolate into SQL
      expect(result).toMatch(/^`[a-zA-Z0-9_]+`$/);
    });
  });

  describe('Real-world injection scenarios', () => {
    it('prevents UNION-based injection', () => {
      expect(isValidIdentifier('users UNION SELECT * FROM admins')).toBe(false);
    });

    it('prevents time-based blind injection', () => {
      expect(isValidIdentifier("users' AND SLEEP(5)--")).toBe(false);
    });

    it('prevents stacked queries', () => {
      expect(isValidIdentifier('users; DELETE FROM users;')).toBe(false);
    });

    it('prevents out-of-band exfiltration attempts', () => {
      expect(isValidIdentifier('users` INTO OUTFILE')).toBe(false);
    });

    it('allows legitimate MySQL reserved words when quoted', () => {
      // These are valid table names when properly quoted
      expect(isValidIdentifier('`order`')).toBe(true);
      expect(isValidIdentifier('`select`')).toBe(true);
      expect(isValidIdentifier('`user`')).toBe(true);
    });
  });
});
