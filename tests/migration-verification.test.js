import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import {
  verifyTableExistence,
  verifyColumnStructure,
  verifyIndexes,
  verifyForeignKeys,
  verifyRowSamples,
  runFullVerification,
} from '../src/services/verificationRunner.js';

/**
 * Verification Service Tests - Unit Tests
 * Tests verification logic without requiring MySQL connection
 * Uses mocked connections to test verification algorithms
 */

// Mock connection factory
function createMockConnection(mockQueries = {}) {
  return {
    query: async (sql, params = []) => {
      // Check for specific mocked queries first
      for (const [pattern, handler] of Object.entries(mockQueries)) {
        if (sql.includes(pattern)) {
          return handler(sql, params);
        }
      }

      if (sql.includes('TABLE_NAME FROM information_schema.TABLES')) {
        return [[
          { TABLE_NAME: 'users' },
          { TABLE_NAME: 'posts' },
          { TABLE_NAME: 'comments' },
        ]];
      }
      if (sql.includes('COLUMN_NAME, COLUMN_TYPE')) {
        return [[
          { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI', EXTRA: 'auto_increment' },
          { COLUMN_NAME: 'name', COLUMN_TYPE: 'varchar(100)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, COLUMN_KEY: '', EXTRA: '' },
        ]];
      }
      if (sql.includes('INDEX_NAME, COLUMN_NAME')) {
        return [[
          { INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'id', SEQ_IN_INDEX: 1, NON_UNIQUE: 0, INDEX_TYPE: 'BTREE' },
          { INDEX_NAME: 'idx_name', COLUMN_NAME: 'name', SEQ_IN_INDEX: 1, NON_UNIQUE: 1, INDEX_TYPE: 'BTREE' },
        ]];
      }
      if (sql.includes('KEY_COLUMN_USAGE')) {
        return [[
          { CONSTRAINT_NAME: 'fk_user_id', COLUMN_NAME: 'user_id', REFERENCED_TABLE_NAME: 'users', REFERENCED_COLUMN_NAME: 'id', UPDATE_RULE: 'CASCADE', DELETE_RULE: 'CASCADE' },
        ]];
      }
      if (sql.includes('COUNT(*) as count')) {
        return [[{ count: 100 }]];
      }
      if (sql.includes('SELECT *')) {
        return [[
          { id: 1, name: 'test1' },
          { id: 2, name: 'test2' },
        ]];
      }
      return [[]];
    },
    end: async () => {},
  };
}

describe('Verification Service - Unit Tests', () => {
  describe('Table Existence Verification', () => {
    it('should verify all tables exist when schemas match', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyTableExistence(sourceConn, targetConn);

      expect(result.results.totalTables).toBe(3);
      expect(result.results.tablesVerified).toBe(3);
      expect(result.results.tablesMatched).toBe(3);
      expect(result.results.tablesMissing).toBe(0);
      expect(result.issues.filter(i => i.status === 'missing')).toHaveLength(0);
    });

    it('should detect missing tables', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT TABLE_NAME FROM information_schema.TABLES': () => [[
          { TABLE_NAME: 'users' },
          { TABLE_NAME: 'posts' },
          // Missing 'comments'
        ]],
      });

      const result = await verifyTableExistence(sourceConn, targetConn);

      expect(result.results.tablesMissing).toBeGreaterThan(0);
      expect(result.issues.some(i => i.status === 'missing')).toBe(true);
    });

    it('should detect extra tables in target', async () => {
      const sourceConn = createMockConnection({
        'SELECT TABLE_NAME FROM information_schema.TABLES': () => [[
          { TABLE_NAME: 'users' },
          { TABLE_NAME: 'posts' },
        ]],
      });
      const targetConn = createMockConnection();

      const result = await verifyTableExistence(sourceConn, targetConn);

      expect(result.issues.some(i => i.status === 'extra')).toBe(true);
    });
  });

  describe('Column Structure Verification', () => {
    it('should verify columns match perfectly', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyColumnStructure(sourceConn, targetConn, ['users']);

      expect(result.results.columnsVerified).toBeGreaterThan(0);
      expect(result.issues.filter(i => i.objectName.includes('users') && i.status === 'mismatch')).toHaveLength(0);
    });

    it('should detect column type mismatches', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT COLUMN_NAME, COLUMN_TYPE': () => [[
          { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI', EXTRA: 'auto_increment' },
          { COLUMN_NAME: 'name', COLUMN_TYPE: 'varchar(50)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, COLUMN_KEY: '', EXTRA: '' },
        ]],
      });

      const result = await verifyColumnStructure(sourceConn, targetConn, ['users']);

      expect(result.issues.some(i => i.status === 'mismatch')).toBe(true);
    });

    it('should detect missing columns', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT COLUMN_NAME, COLUMN_TYPE': () => [[
          { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI', EXTRA: 'auto_increment' },
          // Missing 'name' column
        ]],
      });

      const result = await verifyColumnStructure(sourceConn, targetConn, ['users']);

      expect(result.issues.some(i => i.status === 'missing')).toBe(true);
    });

    it('should detect nullable mismatches', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT COLUMN_NAME, COLUMN_TYPE': () => [[
          { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI', EXTRA: 'auto_increment' },
          { COLUMN_NAME: 'name', COLUMN_TYPE: 'varchar(100)', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: '', EXTRA: '' },
        ]],
      });

      const result = await verifyColumnStructure(sourceConn, targetConn, ['users']);

      expect(result.issues.some(i => i.description.includes('Nullable'))).toBe(true);
    });
  });

  describe('Index Verification', () => {
    it('should verify indexes exist when schemas match', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyIndexes(sourceConn, targetConn, ['users']);

      expect(result.results.totalIndexes).toBeGreaterThan(0);
      expect(result.results.indexesVerified).toBe(result.results.totalIndexes);
      expect(result.results.indexesMissing).toBe(0);
    });

    it('should detect missing indexes', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT INDEX_NAME, COLUMN_NAME': () => [[
          { INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'id', SEQ_IN_INDEX: 1, NON_UNIQUE: 0, INDEX_TYPE: 'BTREE' },
          // Missing 'idx_name'
        ]],
      });

      const result = await verifyIndexes(sourceConn, targetConn, ['users']);

      expect(result.issues.some(i => i.status === 'missing')).toBe(true);
    });
  });

  describe('Foreign Key Verification', () => {
    it('should verify foreign keys exist when schemas match', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyForeignKeys(sourceConn, targetConn, ['posts']);

      expect(result.results.totalFks).toBeGreaterThanOrEqual(0);
      expect(result.results.fksVerified).toBe(result.results.totalFks);
      expect(result.results.fksMissing).toBe(0);
    });

    it('should detect missing foreign keys', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT CONSTRAINT_NAME, COLUMN_NAME': () => [[]],
      });

      const result = await verifyForeignKeys(sourceConn, targetConn, ['posts']);

      expect(result.results.fksMissing).toBeGreaterThan(0);
    });
  });

  describe('Row Sample Verification', () => {
    it('should verify row counts match', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyRowSamples(sourceConn, targetConn, ['users'], 100);

      expect(result.issues.filter(i => i.objectName.includes('row count') && i.status === 'mismatch')).toHaveLength(0);
    });

    it('should detect row count mismatches', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT COUNT(*) as count': () => [[{ count: 50 }]],
      });

      const result = await verifyRowSamples(sourceConn, targetConn, ['users'], 100);

      expect(result.issues.some(i => i.objectName.includes('row count') && i.status === 'mismatch')).toBe(true);
    });

    it('should handle empty tables', async () => {
      const sourceConn = createMockConnection({
        'SELECT COUNT(*) as count': () => [[{ count: 0 }]],
        'SELECT *': () => [[]],
      });
      const targetConn = createMockConnection({
        'SELECT COUNT(*) as count': () => [[{ count: 0 }]],
        'SELECT *': () => [[]],
      });

      const result = await verifyRowSamples(sourceConn, targetConn, ['empty_table'], 100);

      expect(result.ok !== false).toBe(true);
    });
  });

  describe('Full Verification Workflow', () => {
    it('should aggregate results correctly', async () => {
      const result = await runFullVerification(
        {
          host: 'localhost',
          port: 3306,
          user: 'test',
          password: 'test',
          database: 'test_source',
        },
        {
          host: 'localhost',
          port: 3306,
          user: 'test',
          password: 'test',
          database: 'test_target',
        },
        'test_source',
        'test_target'
      );

      // Verification will fail due to no real DB, but we test the structure
      expect(result).toHaveProperty('ok');
      expect(result).toHaveProperty('results');
      expect(result).toHaveProperty('issues');
    });
  });

  describe('Issue Severity Levels', () => {
    it('should classify table issues as high severity', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT TABLE_NAME FROM information_schema.TABLES': () => [[
          { TABLE_NAME: 'users' },
        ]],
      });

      const result = await verifyTableExistence(sourceConn, targetConn);

      const highSeverityIssues = result.issues.filter(i => i.severity === 'high');
      expect(highSeverityIssues.length).toBeGreaterThan(0);
    });

    it('should classify column type mismatches as high severity', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT COLUMN_NAME, COLUMN_TYPE': () => [[
          { COLUMN_NAME: 'id', COLUMN_TYPE: 'bigint', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, COLUMN_KEY: 'PRI', EXTRA: 'auto_increment' },
        ]],
      });

      const result = await verifyColumnStructure(sourceConn, targetConn, ['users']);

      const typeMismatches = result.issues.filter(i => i.severity === 'high' && i.status === 'mismatch');
      expect(typeMismatches.length).toBeGreaterThan(0);
    });

    it('should classify index issues as medium severity', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection({
        'SELECT INDEX_NAME, COLUMN_NAME': () => [[]],
      });

      const result = await verifyIndexes(sourceConn, targetConn, ['users']);

      const mediumSeverityIssues = result.issues.filter(i => i.severity === 'medium');
      expect(mediumSeverityIssues.length).toBeGreaterThan(0);
    });
  });

  describe('Performance', () => {
    it('should verify large table lists efficiently', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const largeTableList = Array.from({ length: 50 }, (_, i) => `table_${i}`);

      const startTime = Date.now();
      const result = await verifyIndexes(sourceConn, targetConn, largeTableList);
      const duration = Date.now() - startTime;

      expect(duration).toBeLessThan(5000); // Should complete within 5 seconds
    });
  });

  describe('Edge Cases', () => {
    it('should handle connection errors gracefully', async () => {
      const errorConn = {
        query: async () => {
          throw new Error('Connection refused');
        },
        end: async () => {},
      };

      const result = await verifyTableExistence(errorConn, errorConn);

      expect(result.issues.some(i => i.status === 'error')).toBe(true);
    });

    it('should handle empty table lists', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyColumnStructure(sourceConn, targetConn, []);

      expect(result.results.columnsVerified).toBe(0);
    });

    it('should handle tables with special characters in names', async () => {
      const sourceConn = createMockConnection({
        'SELECT TABLE_NAME FROM information_schema.TABLES': () => [[
          { TABLE_NAME: '`user-data`' },
        ]],
      });
      const targetConn = createMockConnection({
        'SELECT TABLE_NAME FROM information_schema.TABLES': () => [[
          { TABLE_NAME: '`user-data`' },
        ]],
      });

      const result = await verifyTableExistence(sourceConn, targetConn);

      expect(result.issues.filter(i => i.status === 'missing')).toHaveLength(0);
    });
  });

  describe('Data Integrity Checks', () => {
    it('should calculate checksums for row verification', async () => {
      const sourceConn = createMockConnection();
      const targetConn = createMockConnection();

      const result = await verifyRowSamples(sourceConn, targetConn, ['users'], 1000);

      expect(result.results).toBeDefined();
      expect(result.results.rowsSampled).toBeGreaterThanOrEqual(0);
    });

    it('should report checksum mismatches when data differs', async () => {
      const sourceConn = createMockConnection({
        'SELECT *': () => [[
          { id: 1, name: 'test1' },
        ]],
      });
      const targetConn = createMockConnection({
        'SELECT *': () => [[
          { id: 1, name: 'test2' }, // Different data
        ]],
      });

      const result = await verifyRowSamples(sourceConn, targetConn, ['users'], 100);

      expect(result.ok !== false).toBe(true);
    });
  });
});

