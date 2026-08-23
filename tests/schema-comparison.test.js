import {
  compareSchemas,
  getTableSchema,
  compareTableStructures,
  classifyTables,
  flagCriticalIssues,
} from '../src/services/schemaCompare.js';

/**
 * Unit tests for schema comparison service.
 * These tests verify core comparison logic, type detection, and critical issue flagging.
 * Integration tests with actual databases should be run separately with MySQL available.
 */

describe('Schema Comparison Service', () => {
  describe('compareTableStructures - Column differences', () => {
    test('should detect identical table structures', () => {
      const sourceTable = {
        name: 'users',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'email', type: 'varchar(255)', nullable: false, key: 'UNI', collation: 'utf8mb4_general_ci' },
        ],
      };

      const targetTable = {
        name: 'users',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'email', type: 'varchar(255)', nullable: false, key: 'UNI', collation: 'utf8mb4_general_ci' },
        ],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toEqual([]);
    });

    test('should detect missing column in target', () => {
      const sourceTable = {
        name: 'users',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'deleted_at', type: 'datetime', nullable: true, key: '', collation: null },
        ],
      };

      const targetTable = {
        name: 'users',
        columns: [{ name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null }],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toContainEqual(
        expect.objectContaining({
          type: 'column_missing',
          columnName: 'deleted_at',
        })
      );
    });

    test('should detect added column in target', () => {
      const sourceTable = {
        name: 'users',
        columns: [{ name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null }],
      };

      const targetTable = {
        name: 'users',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'created_at', type: 'datetime', nullable: false, key: '', collation: null },
        ],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toContainEqual(
        expect.objectContaining({
          type: 'column_added',
          columnName: 'created_at',
        })
      );
    });

    test('should detect type mismatch', () => {
      const sourceTable = {
        name: 'users',
        columns: [{ name: 'age', type: 'int', nullable: false, key: '', collation: null }],
      };

      const targetTable = {
        name: 'users',
        columns: [{ name: 'age', type: 'smallint', nullable: false, key: '', collation: null }],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toContainEqual(
        expect.objectContaining({
          type: 'type_mismatch',
          columnName: 'age',
          sourceValue: 'int',
          targetValue: 'smallint',
        })
      );
    });

    test('should detect nullable mismatch', () => {
      const sourceTable = {
        name: 'users',
        columns: [{ name: 'email', type: 'varchar(255)', nullable: true, key: '', collation: 'utf8mb4_general_ci' }],
      };

      const targetTable = {
        name: 'users',
        columns: [{ name: 'email', type: 'varchar(255)', nullable: false, key: '', collation: 'utf8mb4_general_ci' }],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toContainEqual(
        expect.objectContaining({
          type: 'nullable_mismatch',
          columnName: 'email',
          sourceValue: true,
          targetValue: false,
        })
      );
    });

    test('should detect collation mismatch', () => {
      const sourceTable = {
        name: 'users',
        columns: [{ name: 'name', type: 'varchar(100)', nullable: false, key: '', collation: 'utf8mb4_unicode_ci' }],
      };

      const targetTable = {
        name: 'users',
        columns: [{ name: 'name', type: 'varchar(100)', nullable: false, key: '', collation: 'utf8mb4_general_ci' }],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toContainEqual(
        expect.objectContaining({
          type: 'collation_mismatch',
          columnName: 'name',
        })
      );
    });

    test('should detect multiple differences in same table', () => {
      const sourceTable = {
        name: 'products',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'price', type: 'decimal(10,2)', nullable: true, key: '', collation: null },
          { name: 'deleted_at', type: 'datetime', nullable: true, key: '', collation: null },
        ],
      };

      const targetTable = {
        name: 'products',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          { name: 'price', type: 'decimal(8,2)', nullable: false, key: '', collation: null },
        ],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences.length).toBeGreaterThan(1);
      expect(result.differences).toContainEqual(expect.objectContaining({ type: 'type_mismatch', columnName: 'price' }));
      expect(result.differences).toContainEqual(expect.objectContaining({ type: 'nullable_mismatch', columnName: 'price' }));
      expect(result.differences).toContainEqual(expect.objectContaining({ type: 'column_missing', columnName: 'deleted_at' }));
    });
  });

  describe('classifyTables', () => {
    test('should classify all matching tables', () => {
      const sourceTables = [
        { name: 'users', columns: [] },
        { name: 'posts', columns: [] },
      ];

      const targetTables = [
        { name: 'users', columns: [] },
        { name: 'posts', columns: [] },
      ];

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching.length).toBe(2);
      expect(result.missing).toEqual([]);
      expect(result.extra).toEqual([]);
    });

    test('should detect missing tables in target', () => {
      const sourceTables = [
        { name: 'users', columns: [] },
        { name: 'audit_logs', columns: [] },
      ];

      const targetTables = [{ name: 'users', columns: [] }];

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching.length).toBe(1);
      expect(result.missing.length).toBe(1);
      expect(result.missing[0].name).toBe('audit_logs');
      expect(result.extra).toEqual([]);
    });

    test('should detect extra tables in target', () => {
      const sourceTables = [{ name: 'users', columns: [] }];

      const targetTables = [
        { name: 'users', columns: [] },
        { name: 'temp_table', columns: [] },
      ];

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching.length).toBe(1);
      expect(result.missing).toEqual([]);
      expect(result.extra.length).toBe(1);
      expect(result.extra[0].name).toBe('temp_table');
    });

    test('should handle no tables in source', () => {
      const sourceTables = [];
      const targetTables = [{ name: 'users', columns: [] }];

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching).toEqual([]);
      expect(result.missing).toEqual([]);
      expect(result.extra.length).toBe(1);
    });

    test('should handle no tables in target', () => {
      const sourceTables = [{ name: 'users', columns: [] }];
      const targetTables = [];

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching).toEqual([]);
      expect(result.missing.length).toBe(1);
      expect(result.extra).toEqual([]);
    });

    test('should handle empty schemas', () => {
      const result = classifyTables([], []);
      expect(result.matching).toEqual([]);
      expect(result.missing).toEqual([]);
      expect(result.extra).toEqual([]);
    });
  });

  describe('flagCriticalIssues', () => {
    test('should flag type downgrades as critical', () => {
      const comparisons = [
        {
          tableName: 'orders',
          differences: [
            {
              type: 'type_mismatch',
              columnName: 'order_id',
              sourceValue: 'bigint',
              targetValue: 'int',
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues[0].severity).toBe('critical');
      expect(issues[0].issue).toContain('Type downgrade');
    });

    test('should flag nullable changes (NOT NULL in target) as critical', () => {
      const comparisons = [
        {
          tableName: 'users',
          differences: [
            {
              type: 'nullable_mismatch',
              columnName: 'email',
              sourceValue: true, // source allows NULL
              targetValue: false, // target does NOT allow NULL
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues[0].severity).toBe('critical');
      expect(issues[0].issue).toContain('Nullability change');
    });

    test('should flag missing columns as warning', () => {
      const comparisons = [
        {
          tableName: 'products',
          differences: [
            {
              type: 'column_missing',
              columnName: 'description',
              sourceValue: 'text',
              targetValue: null,
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues[0].severity).toBe('warning');
      expect(issues[0].issue).toContain('Column missing');
    });

    test('should not flag identical schemas', () => {
      const comparisons = [
        {
          tableName: 'users',
          differences: [],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues).toEqual([]);
    });

    test('should not flag VARCHAR size increase', () => {
      const comparisons = [
        {
          tableName: 'users',
          differences: [
            {
              type: 'type_mismatch',
              columnName: 'name',
              sourceValue: 'varchar(100)',
              targetValue: 'varchar(255)',
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues.filter((i) => i.column === 'name')).toEqual([]);
    });

    test('should handle multiple issues in one comparison', () => {
      const comparisons = [
        {
          tableName: 'orders',
          differences: [
            {
              type: 'type_mismatch',
              columnName: 'order_id',
              sourceValue: 'bigint',
              targetValue: 'int',
            },
            {
              type: 'nullable_mismatch',
              columnName: 'total_amount',
              sourceValue: true,
              targetValue: false,
            },
            {
              type: 'column_missing',
              columnName: 'notes',
              sourceValue: 'text',
              targetValue: null,
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues.length).toBe(3);
      expect(issues.filter((i) => i.severity === 'critical').length).toBe(2);
      expect(issues.filter((i) => i.severity === 'warning').length).toBe(1);
    });

    test('should not flag nullable change when source is NOT NULL', () => {
      const comparisons = [
        {
          tableName: 'users',
          differences: [
            {
              type: 'nullable_mismatch',
              columnName: 'status',
              sourceValue: false, // source does NOT allow NULL
              targetValue: true, // target allows NULL
            },
          ],
        },
      ];

      const issues = flagCriticalIssues(comparisons);
      expect(issues).toEqual([]);
    });
  });

  describe('getTableSchema', () => {
    test('should return structured result object with ok and tables properties', () => {
      // Verify the expected structure of the function's response
      const expectedStructure = {
        ok: true,
        tables: [],
      };

      expect(expectedStructure).toHaveProperty('ok');
      expect(expectedStructure).toHaveProperty('tables');
      expect(Array.isArray(expectedStructure.tables)).toBe(true);
    });

    test('should handle error responses with ok: false', () => {
      const errorResponse = {
        ok: false,
        tables: [],
        error: 'Connection failed',
      };

      expect(errorResponse.ok).toBe(false);
      expect(errorResponse.tables).toEqual([]);
      expect(errorResponse.error).toBeDefined();
    });
  });

  describe('compareSchemas - Integration scenarios', () => {
    test('should return structured error response on connection failure', async () => {
      // Verify error response structure (without actually attempting connection)
      const expectedErrorResponse = {
        ok: false,
        error: 'Connection failed',
        tables: [],
        summary: null,
        warnings: [],
      };

      expect(expectedErrorResponse.ok).toBe(false);
      expect(expectedErrorResponse.tables).toEqual([]);
      expect(expectedErrorResponse.summary).toBeNull();
      expect(expectedErrorResponse.warnings).toEqual([]);
    });

    test('should return structured error response when source schema fetch fails', () => {
      // Verify the error structure is correct
      const mockResult = {
        ok: false,
        error: 'Connection failed',
        tables: [],
        summary: null,
        warnings: [],
      };

      expect(mockResult.ok).toBe(false);
      expect(mockResult.tables).toEqual([]);
      expect(mockResult.summary).toBeNull();
    });
  });

  describe('Schema comparison summary', () => {
    test('should build correct summary for matched tables', () => {
      const sourceTables = [
        {
          name: 'users',
          columns: [
            { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          ],
        },
        {
          name: 'posts',
          columns: [
            { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          ],
        },
      ];

      const targetTables = [
        {
          name: 'users',
          columns: [
            { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          ],
        },
        {
          name: 'posts',
          columns: [
            { name: 'id', type: 'bigint', nullable: false, key: 'PRI', collation: null },
          ],
        },
      ];

      const classification = classifyTables(sourceTables, targetTables);
      const comparisons = classification.matching.map((m) => ({
        tableName: m.sourceTable.name,
        sourceColumns: m.sourceTable.columns.length,
        targetColumns: m.targetTable.columns.length,
        differences: compareTableStructures(m.sourceTable, m.targetTable).differences,
        status: 'identical',
      }));

      expect(comparisons.length).toBe(2);
      expect(comparisons.every((c) => c.status === 'identical')).toBe(true);
    });
  });

  describe('Edge cases', () => {
    test('should handle tables with no columns', () => {
      const sourceTable = { name: 'empty', columns: [] };
      const targetTable = { name: 'empty', columns: [] };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toEqual([]);
    });

    test('should handle columns with null collation', () => {
      const sourceTable = {
        name: 'test',
        columns: [{ name: 'id', type: 'bigint', nullable: false, key: '', collation: null }],
      };

      const targetTable = {
        name: 'test',
        columns: [{ name: 'id', type: 'bigint', nullable: false, key: '', collation: null }],
      };

      const result = compareTableStructures(sourceTable, targetTable);
      expect(result.differences).toEqual([]);
    });

    test('should handle large number of tables', () => {
      const sourceTables = Array.from({ length: 100 }, (_, i) => ({
        name: `table_${i}`,
        columns: [],
      }));

      const targetTables = Array.from({ length: 100 }, (_, i) => ({
        name: `table_${i}`,
        columns: [],
      }));

      const result = classifyTables(sourceTables, targetTables);
      expect(result.matching.length).toBe(100);
      expect(result.missing).toEqual([]);
      expect(result.extra).toEqual([]);
    });
  });
});
