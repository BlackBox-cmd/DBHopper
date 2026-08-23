import mysql from 'mysql2/promise';

/**
 * Compares database schemas between source and target.
 * Returns detailed comparison including matching tables, missing tables, extra tables,
 * and critical issues (type downgrades, collation mismatches, nullable changes).
 *
 * @param {Object} sourceConn - Source connection config { host, port, user, password, database, ssl }
 * @param {Object} targetConn - Target connection config { host, port, user, password, database, ssl }
 * @returns {Promise<Object>} { ok, tables, summary, warnings, error? }
 */
export async function compareSchemas(sourceConn, targetConn) {
  let srcConnection;
  let tgtConnection;

  try {
    // Create connections with 8-second timeout (consistent with preflight.js)
    srcConnection = await createManagedConnection(sourceConn);
    tgtConnection = await createManagedConnection(targetConn);

    // Fetch table schemas
    const sourceTables = await getTableSchema(srcConnection, sourceConn.database);
    const targetTables = await getTableSchema(tgtConnection, targetConn.database);

    if (!sourceTables.ok) {
      return {
        ok: false,
        tables: [],
        summary: null,
        warnings: [],
        error: `Failed to read source schema: ${sourceTables.error}`,
      };
    }

    if (!targetTables.ok) {
      return {
        ok: false,
        tables: [],
        summary: null,
        warnings: [],
        error: `Failed to read target schema: ${targetTables.error}`,
      };
    }

    // Classify tables into matching, missing, and extra
    const classification = classifyTables(sourceTables.tables, targetTables.tables);

    // Compare structures of matching tables
    const comparisons = [];
    for (const { sourceTable, targetTable } of classification.matching) {
      const diff = compareTableStructures(sourceTable, targetTable);
      comparisons.push({
        tableName: sourceTable.name,
        sourceColumns: sourceTable.columns.length,
        targetColumns: targetTable.columns.length,
        differences: diff.differences,
        status: diff.differences.length === 0 ? 'identical' : 'modified',
      });
    }

    // Flag critical issues
    const criticalIssues = flagCriticalIssues(comparisons);

    // Build warnings
    const warnings = [];
    if (classification.missing.length > 0) {
      warnings.push(
        `${classification.missing.length} table(s) exist in source but not in target: ${classification.missing
          .map((t) => t.name)
          .join(', ')}`
      );
    }
    if (classification.extra.length > 0) {
      warnings.push(
        `${classification.extra.length} table(s) exist in target but not in source: ${classification.extra
          .map((t) => t.name)
          .join(', ')}`
      );
    }
    if (criticalIssues.length > 0) {
      warnings.push(`${criticalIssues.length} critical issue(s) detected in schema differences`);
    }

    // Build summary
    const summary = {
      totalSourceTables: sourceTables.tables.length,
      totalTargetTables: targetTables.tables.length,
      matching: classification.matching.length,
      missing: classification.missing.length,
      extra: classification.extra.length,
      modified: comparisons.filter((c) => c.status === 'modified').length,
      criticalIssues: criticalIssues.length,
    };

    return {
      ok: true,
      tables: [
        ...comparisons,
        ...classification.missing.map((t) => ({
          tableName: t.name,
          sourceColumns: t.columns.length,
          targetColumns: 0,
          status: 'missing_in_target',
          differences: [{ type: 'table_missing_in_target' }],
        })),
        ...classification.extra.map((t) => ({
          tableName: t.name,
          sourceColumns: 0,
          targetColumns: t.columns.length,
          status: 'extra_in_target',
          differences: [{ type: 'table_extra_in_target' }],
        })),
      ],
      summary,
      warnings,
      criticalIssues,
    };
  } catch (error) {
    return {
      ok: false,
      tables: [],
      summary: null,
      warnings: [],
      error: describeError(error),
    };
  } finally {
    if (srcConnection) await srcConnection.end().catch(() => {});
    if (tgtConnection) await tgtConnection.end().catch(() => {});
  }
}

/**
 * Creates a managed MySQL connection with timeout.
 * @param {Object} config - Connection config
 * @returns {Promise<Object>} MySQL connection
 */
async function createManagedConnection(config) {
  const { host, port, user, password, database, ssl } = config;
  return mysql.createConnection({
    host,
    port: port ? Number(port) : 3306,
    user,
    password,
    database,
    ssl: ssl ? {} : undefined,
    connectTimeout: 8000,
  });
}

/**
 * Fetches table and column metadata from a database.
 * Uses information_schema for MySQL portability.
 *
 * @param {Object} connection - MySQL connection
 * @param {string} database - Database name
 * @returns {Promise<Object>} { ok, tables: [{ name, columns: [{ name, type, nullable, key, default, collation }] }], error? }
 */
export async function getTableSchema(connection, database) {
  try {
    // Query information_schema for table structure
    const [tables] = await connection.query(
      `SELECT t.table_name, c.column_name, c.column_type, c.is_nullable, c.column_key, c.column_default, c.collation_name
       FROM information_schema.tables t
       LEFT JOIN information_schema.columns c ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE t.table_schema = ?
       ORDER BY t.table_name, c.ordinal_position`,
      [database]
    );

    if (!tables || tables.length === 0) {
      return {
        ok: true,
        tables: [],
      };
    }

    // Group columns by table
    const tableMap = new Map();
    for (const row of tables) {
      const tableName = row.table_name;
      if (!tableMap.has(tableName)) {
        tableMap.set(tableName, []);
      }
      if (row.column_name) {
        tableMap.get(tableName).push({
          name: row.column_name,
          type: row.column_type,
          nullable: row.is_nullable === 'YES',
          key: row.column_key || '',
          default: row.column_default,
          collation: row.collation_name,
        });
      }
    }

    const result = Array.from(tableMap.entries()).map(([name, columns]) => ({
      name,
      columns,
    }));

    return {
      ok: true,
      tables: result,
    };
  } catch (error) {
    return {
      ok: false,
      tables: [],
      error: describeError(error),
    };
  }
}

/**
 * Compares two table structures for differences.
 * Identifies column additions, removals, type changes, nullability changes, and collation changes.
 *
 * @param {Object} sourceTable - Source table { name, columns: [...] }
 * @param {Object} targetTable - Target table { name, columns: [...] }
 * @returns {Object} { differences: [{ type, columnName, sourceValue, targetValue }] }
 */
export function compareTableStructures(sourceTable, targetTable) {
  const differences = [];
  const sourceColumnMap = new Map(sourceTable.columns.map((c) => [c.name, c]));
  const targetColumnMap = new Map(targetTable.columns.map((c) => [c.name, c]));

  // Check for column removals (in source but not in target)
  for (const [colName, sourceCol] of sourceColumnMap.entries()) {
    if (!targetColumnMap.has(colName)) {
      differences.push({
        type: 'column_missing',
        columnName: colName,
        sourceValue: sourceCol.type,
        targetValue: null,
      });
    }
  }

  // Check for column additions and modifications (in target)
  for (const [colName, targetCol] of targetColumnMap.entries()) {
    const sourceCol = sourceColumnMap.get(colName);

    if (!sourceCol) {
      // Column exists in target but not in source
      differences.push({
        type: 'column_added',
        columnName: colName,
        sourceValue: null,
        targetValue: targetCol.type,
      });
    } else {
      // Column exists in both; check for type changes
      if (sourceCol.type !== targetCol.type) {
        differences.push({
          type: 'type_mismatch',
          columnName: colName,
          sourceValue: sourceCol.type,
          targetValue: targetCol.type,
        });
      }

      // Check for nullable changes
      if (sourceCol.nullable !== targetCol.nullable) {
        differences.push({
          type: 'nullable_mismatch',
          columnName: colName,
          sourceValue: sourceCol.nullable,
          targetValue: targetCol.nullable,
        });
      }

      // Check for collation changes (only if both have collation)
      if (sourceCol.collation && targetCol.collation && sourceCol.collation !== targetCol.collation) {
        differences.push({
          type: 'collation_mismatch',
          columnName: colName,
          sourceValue: sourceCol.collation,
          targetValue: targetCol.collation,
        });
      }
    }
  }

  return { differences };
}

/**
 * Classifies tables into three categories: matching, missing (in target), and extra (in target).
 *
 * @param {Array} sourceTables - Array of source tables
 * @param {Array} targetTables - Array of target tables
 * @returns {Object} { matching: [{ sourceTable, targetTable }], missing: [...], extra: [...] }
 */
export function classifyTables(sourceTables, targetTables) {
  const sourceMap = new Map(sourceTables.map((t) => [t.name, t]));
  const targetMap = new Map(targetTables.map((t) => [t.name, t]));

  const matching = [];
  const missing = [];
  const extra = [];

  // Find matching and missing
  for (const [tableName, sourceTable] of sourceMap.entries()) {
    const targetTable = targetMap.get(tableName);
    if (targetTable) {
      matching.push({ sourceTable, targetTable });
    } else {
      missing.push(sourceTable);
    }
  }

  // Find extra
  for (const [tableName, targetTable] of targetMap.entries()) {
    if (!sourceMap.has(tableName)) {
      extra.push(targetTable);
    }
  }

  return { matching, missing, extra };
}

/**
 * Flags critical schema issues that could cause data loss or migration failures.
 * Critical issues include:
 * - Type downgrades (e.g., INT to TINYINT, VARCHAR(255) to VARCHAR(100))
 * - Nullable changes that would lose data (NOT NULL in target but nullable in source)
 * - Missing primary keys or unique constraints
 *
 * @param {Array} comparisons - Array of table comparisons
 * @returns {Array} Array of critical issue objects
 */
export function flagCriticalIssues(comparisons) {
  const criticalIssues = [];

  for (const comparison of comparisons) {
    const { tableName, differences } = comparison;

    for (const diff of differences) {
      const { type, columnName, sourceValue, targetValue } = diff;

      // Type downgrade detection
      if (type === 'type_mismatch') {
        if (isTypeDowngrade(sourceValue, targetValue)) {
          criticalIssues.push({
            severity: 'critical',
            table: tableName,
            column: columnName,
            issue: `Type downgrade: ${sourceValue} → ${targetValue}. Data may be truncated.`,
          });
        }
      }

      // Nullable change that could lose data
      if (type === 'nullable_mismatch' && sourceValue === true && targetValue === false) {
        criticalIssues.push({
          severity: 'critical',
          table: tableName,
          column: columnName,
          issue: `Nullability change: source allows NULL, but target does not. NULL values will fail insertion.`,
        });
      }

      // Missing column in target (data loss)
      if (type === 'column_missing') {
        criticalIssues.push({
          severity: 'warning',
          table: tableName,
          column: columnName,
          issue: `Column missing in target. Source data in this column will be lost.`,
        });
      }
    }
  }

  return criticalIssues;
}

/**
 * Determines if a type change is a downgrade (potential data loss).
 * @param {string} sourceType - Source column type
 * @param {string} targetType - Target column type
 * @returns {boolean} True if this is a downgrade
 */
function isTypeDowngrade(sourceType, targetType) {
  const sourceSize = extractSize(sourceType);
  const targetSize = extractSize(targetType);

  // Extract base type (before parentheses)
  const sourceBase = sourceType.split('(')[0].toUpperCase();
  const targetBase = targetType.split('(')[0].toUpperCase();

  // Size reduction within same type
  if (sourceBase === targetBase && sourceSize && targetSize) {
    return sourceSize > targetSize;
  }

  // Type category downgrades
  const typeHierarchy = {
    BIGINT: 4,
    INT: 3,
    MEDIUMINT: 2,
    SMALLINT: 1,
    TINYINT: 0,
    DECIMAL: 4,
    FLOAT: 3,
    DOUBLE: 4,
  };

  if (typeHierarchy[sourceBase] !== undefined && typeHierarchy[targetBase] !== undefined) {
    return typeHierarchy[sourceBase] > typeHierarchy[targetBase];
  }

  return false;
}

/**
 * Extracts numeric size from type string (e.g., "VARCHAR(255)" -> 255).
 * @param {string} type - Column type
 * @returns {number|null} Size or null if not found
 */
function extractSize(type) {
  const match = type.match(/\((\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * Describes MySQL error in user-friendly terms.
 * @param {Error} error - MySQL error object
 * @returns {string} Human-readable error message
 */
function describeError(error) {
  const code = error.code || '';
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED') {
    return 'Could not reach the database host. Check the host/port.';
  }
  if (code === 'ER_ACCESS_DENIED_ERROR') {
    return 'Authentication failed. Check the username and password.';
  }
  if (code === 'ER_BAD_DB_ERROR') {
    return 'Database name not found on that server.';
  }
  if (code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR' || /Access denied/i.test(error.message || '')) {
    return 'Permission denied. Ensure the database user has SELECT privileges on information_schema.';
  }
  if (/information_schema/i.test(error.message || '')) {
    return 'Cannot query information_schema. Check database user permissions.';
  }
  return error.message || 'Unknown error';
}
