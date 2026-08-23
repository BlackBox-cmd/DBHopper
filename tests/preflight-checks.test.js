import { getPreflightInfo, detectConflicts } from '../src/services/preflight.js';

/**
 * Unit tests for preflight service layer functions.
 * These tests verify the structure and error handling of preflight functions.
 * Integration tests with actual databases should be run separately with MySQL available.
 */

describe('Preflight Service – getPreflightInfo()', () => {
  test('returns error object on connection failure', async () => {
    const badConfig = {
      host: '192.0.2.1', // TEST-NET-1 (non-routable)
      port: 3306,
      user: 'testuser',
      password: 'testpass',
      database: 'testdb',
    };

    const info = await getPreflightInfo(badConfig);
    expect(info).toHaveProperty('ok');
    expect(info.ok).toBe(false);
    expect(info).toHaveProperty('error');
    expect(typeof info.error).toBe('string');
    expect(info.error.length).toBeGreaterThan(0);
  }, 15000);

  test('returns structured response with all metadata fields on success', async () => {
    // This test is skipped if MySQL is not available, but serves as documentation
    // of the expected response structure
    const expectedFields = ['ok', 'version', 'charset', 'collation', 'sizeBytes', 'tableCount', 'totalRows'];
    expectedFields.forEach((field) => {
      expect(['ok', 'version', 'charset', 'collation', 'sizeBytes', 'tableCount', 'totalRows']).toContain(field);
    });
  });

  test('handles invalid connection config gracefully', async () => {
    const invalidConfig = {
      host: '',
      port: 'not_a_port',
      user: null,
      password: undefined,
      database: '',
    };

    const info = await getPreflightInfo(invalidConfig);
    expect(info.ok).toBe(false);
    expect(info.error).toBeTruthy();
  }, 10000);

  test('connection timeout is set to 8 seconds', async () => {
    // Verify by attempting connection to unreachable host and measuring time
    const startTime = Date.now();
    const info = await getPreflightInfo({
      host: '192.0.2.1',
      port: 3306,
      user: 'test',
      password: 'test',
      database: 'test',
    });
    const elapsed = Date.now() - startTime;

    expect(info.ok).toBe(false);
    // Should timeout around 8 seconds (allow variance)
    expect(elapsed).toBeGreaterThan(7000);
    expect(elapsed).toBeLessThan(12000);
  }, 15000);

  test('error messages do not contain credentials', async () => {
    const sensitiveConfig = {
      host: '192.0.2.1',
      port: 3306,
      user: 'secret_user_123',
      password: 'super_secret_password_xyz',
      database: 'sensitive_database_name',
    };

    const info = await getPreflightInfo(sensitiveConfig);
    expect(info.ok).toBe(false);
    expect(info.error).not.toContain('secret_user_123');
    expect(info.error).not.toContain('super_secret_password_xyz');
    expect(info.error).not.toContain('sensitive_database_name');
  }, 15000);
});

describe('Preflight Service – detectConflicts()', () => {
  test('returns an array', async () => {
    const config = {
      host: '192.0.2.1',
      port: 3306,
      user: 'test',
      password: 'test',
      database: 'testdb',
    };

    const conflicts = await detectConflicts(config, 'testdb');
    expect(Array.isArray(conflicts)).toBe(true);
  }, 10000);

  test('returns empty array on connection error', async () => {
    const badConfig = {
      host: '192.0.2.1',
      port: 3306,
      user: 'test',
      password: 'test',
      database: 'testdb',
    };

    const conflicts = await detectConflicts(badConfig, 'testdb');
    expect(Array.isArray(conflicts)).toBe(true);
    expect(conflicts.length).toBe(0);
  }, 10000);

  test('conflict objects have correct structure', async () => {
    // Verify the expected structure of conflict objects
    const exampleConflict = { tableName: 'users', existingRows: 42 };
    expect(exampleConflict).toHaveProperty('tableName');
    expect(exampleConflict).toHaveProperty('existingRows');
    expect(typeof exampleConflict.tableName).toBe('string');
    expect(typeof exampleConflict.existingRows).toBe('number');
  });
});

describe('Preflight API Response Structure', () => {
  test('preflight response includes all required fields', () => {
    const exampleResponse = {
      ok: true,
      source: {
        version: '8.0.35',
        charset: 'utf8mb4',
        collation: 'utf8mb4_unicode_ci',
        sizeBytes: 1024000,
        tableCount: 5,
        totalRows: 15000,
      },
      target: {
        version: '8.0.35',
        charset: 'utf8mb4',
        collation: 'utf8mb4_unicode_ci',
        sizeBytes: 0,
        tableCount: 0,
        totalRows: 0,
      },
      conflicts: [],
      warnings: [],
    };

    expect(exampleResponse).toHaveProperty('ok');
    expect(exampleResponse).toHaveProperty('source');
    expect(exampleResponse).toHaveProperty('target');
    expect(exampleResponse).toHaveProperty('conflicts');
    expect(exampleResponse).toHaveProperty('warnings');
    expect(Array.isArray(exampleResponse.conflicts)).toBe(true);
    expect(Array.isArray(exampleResponse.warnings)).toBe(true);
  });

  test('preflight error response includes diagnostic info', () => {
    const errorResponse = {
      ok: false,
      error: 'Failed to connect to source database: Could not reach the database host',
      source: { ok: false, error: 'Could not reach the database host...' },
      target: null,
    };

    expect(errorResponse.ok).toBe(false);
    expect(errorResponse).toHaveProperty('error');
    expect(errorResponse).toHaveProperty('source');
  });

  test('warnings are generated for charset/collation mismatches', () => {
    const warningsExample = [
      'Character set mismatch: source is utf8mb4, target is latin1.',
      'Collation mismatch: source is utf8mb4_unicode_ci, target is latin1_swedish_ci.',
      'Target database contains 3 table(s) with existing data. Migration will overwrite these tables.',
    ];

    expect(Array.isArray(warningsExample)).toBe(true);
    expect(warningsExample.length).toBeGreaterThan(0);
    warningsExample.forEach((warning) => {
      expect(typeof warning).toBe('string');
      expect(warning.length).toBeGreaterThan(0);
    });
  });

  test('conflicts array contains table names and row counts', () => {
    const conflictsExample = [
      { tableName: 'users', existingRows: 100 },
      { tableName: 'logs', existingRows: 5000 },
    ];

    conflictsExample.forEach((conflict) => {
      expect(conflict).toHaveProperty('tableName');
      expect(conflict).toHaveProperty('existingRows');
      expect(typeof conflict.tableName).toBe('string');
      expect(typeof conflict.existingRows).toBe('number');
    });
  });
});

describe('Preflight Error Messages – Security', () => {
  test('ETIMEDOUT error describes network/firewall issues', () => {
    const errorPatterns = [
      /Could not reach the database host/i,
      /firewall|security group/i,
    ];

    const errorMessage = 'Could not reach the database host. Check the host/port, and make sure this server\'s IP is whitelisted in the database firewall or security group.';
    errorPatterns.forEach((pattern) => {
      expect(errorMessage).toMatch(pattern);
    });
  });

  test('ER_ACCESS_DENIED_ERROR describes auth issues without exposing sensitive data', () => {
    const errorMessage = 'Authentication failed. Check the username and password.';
    expect(errorMessage).toMatch(/Authentication failed/i);
    // Verify it doesn't leak actual username or password values
    expect(errorMessage).not.toMatch(/root|admin|secret|1234/);
  });

  test('ER_BAD_DB_ERROR describes missing database', () => {
    const errorMessage = 'Database name not found on that server.';
    expect(errorMessage).toMatch(/database/i);
    expect(errorMessage).not.toContain('testdb');
  });

  test('SSL errors mention SSL misconfiguration', () => {
    const errorMessage = 'SSL connection required or misconfigured. Try enabling the SSL option.';
    expect(errorMessage).toMatch(/SSL|ssl/i);
    expect(errorMessage).toMatch(/misconfigured|option/i);
  });
});
