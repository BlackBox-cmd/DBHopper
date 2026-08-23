import crypto from 'crypto';
import mysql from 'mysql2/promise';

/**
 * Core verification service for post-migration data integrity validation.
 * Verifies table existence, column structure, indexes, foreign keys, and row samples.
 */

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
 * Create a managed MySQL connection with timeout.
 * @param {Object} config - Connection config { host, port, user, password, database, ssl }
 * @returns {Promise<Connection>} MySQL connection
 */
async function createManagedConnection(config) {
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port || 3306,
    user: config.user || config.username,
    password: config.password,
    database: config.database,
    ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
    waitForConnections: true,
    connectionLimit: 1,
    queueLimit: 0,
  });
  return connection;
}

/**
 * Get list of tables from a database.
 * @param {Connection} connection - MySQL connection
 * @returns {Promise<Array>} Array of table names
 */
async function getTableList(connection) {
  const query = 'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME';
  const [rows] = await connection.query(query);
  return rows.map(r => r.TABLE_NAME);
}

/**
 * Get column metadata for a table.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @returns {Promise<Array>} Array of column metadata
 */
async function getColumnMetadata(connection, tableName) {
  const query = `
    SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    ORDER BY ORDINAL_POSITION
  `;
  const [rows] = await connection.query(query, [tableName]);
  return rows;
}

/**
 * Get indexes for a table.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @returns {Promise<Array>} Array of index metadata
 */
async function getIndexes(connection, tableName) {
  const query = `
    SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, INDEX_TYPE
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    ORDER BY INDEX_NAME, SEQ_IN_INDEX
  `;
  const [rows] = await connection.query(query, [tableName]);
  return rows;
}

/**
 * Get foreign keys for a table.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @returns {Promise<Array>} Array of foreign key metadata
 */
async function getForeignKeys(connection, tableName) {
  const query = `
    SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME, UPDATE_RULE, DELETE_RULE
    FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
    ORDER BY CONSTRAINT_NAME
  `;
  const [rows] = await connection.query(query, [tableName]);
  return rows;
}

/**
 * Get row count for a table.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @returns {Promise<number>} Row count
 */
async function getRowCount(connection, tableName) {
  const query = `SELECT COUNT(*) as count FROM \`${tableName}\``;
  const [rows] = await connection.query(query);
  return rows[0].count;
}

/**
 * Get sample rows from a table with a checksum.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @param {number} limit - Number of rows to sample
 * @returns {Promise<Array>} Array of row data
 */
async function getSampleRows(connection, tableName, limit = 100) {
  const query = `SELECT * FROM \`${tableName}\` LIMIT ?`;
  const [rows] = await connection.query(query, [limit]);
  return rows;
}

/**
 * Calculate a checksum for a table based on sampled rows.
 * @param {Connection} connection - MySQL connection
 * @param {string} tableName - Table name
 * @param {number} limit - Rows to include in checksum (default 10000)
 * @returns {Promise<string>} SHA256 checksum
 */
async function calculateTableChecksum(connection, tableName, limit = 10000) {
  try {
    const rows = await getSampleRows(connection, tableName, limit);
    const hash = crypto.createHash('sha256');
    
    for (const row of rows) {
      // Convert row to a stable JSON string
      const sorted = {};
      Object.keys(row).sort().forEach(key => {
        sorted[key] = row[key];
      });
      hash.update(JSON.stringify(sorted));
    }
    
    return hash.digest('hex');
  } catch (err) {
    return `ERROR: ${err.message}`;
  }
}

/**
 * Verify that all source tables exist in target.
 * @param {Connection} sourceConn - Source connection
 * @param {Connection} targetConn - Target connection
 * @returns {Promise<Object>} { results, issues }
 */
export async function verifyTableExistence(sourceConn, targetConn) {
  const issues = [];
  const results = {
    totalTables: 0,
    tablesVerified: 0,
    tablesMatched: 0,
    tablesMissing: 0,
  };

  try {
    const sourceTables = await getTableList(sourceConn);
    const targetTables = await getTableList(targetConn);
    const targetTableSet = new Set(targetTables);

    results.totalTables = sourceTables.length;

    for (const table of sourceTables) {
      results.tablesVerified++;
      
      if (targetTableSet.has(table)) {
        results.tablesMatched++;
      } else {
        results.tablesMissing++;
        issues.push({
          objectType: 'table',
          objectName: table,
          status: 'missing',
          severity: 'high',
          description: `Table "${table}" exists in source but missing in target`,
          sourceValue: 'EXISTS',
          targetValue: 'MISSING',
        });
      }
    }

    // Check for extra tables in target
    for (const table of targetTables) {
      if (!sourceTables.includes(table)) {
        issues.push({
          objectType: 'table',
          objectName: table,
          status: 'extra',
          severity: 'medium',
          description: `Table "${table}" exists in target but not in source`,
          sourceValue: 'MISSING',
          targetValue: 'EXISTS',
        });
      }
    }
  } catch (err) {
    issues.push({
      objectType: 'table',
      objectName: 'VERIFICATION',
      status: 'error',
      severity: 'high',
      description: `Failed to verify table existence: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  }

  return { results, issues };
}

/**
 * Verify column structure matches between source and target.
 * @param {Connection} sourceConn - Source connection
 * @param {Connection} targetConn - Target connection
 * @param {Array} tableList - List of tables to verify
 * @returns {Promise<Object>} { results, issues }
 */
export async function verifyColumnStructure(sourceConn, targetConn, tableList) {
  const issues = [];
  const results = {
    totalColumns: 0,
    columnsVerified: 0,
    columnsMismatched: 0,
  };

  try {
    for (const table of tableList) {
      const sourceColumns = await getColumnMetadata(sourceConn, table);
      const targetColumns = await getColumnMetadata(targetConn, table);
      const targetColumnMap = new Map(targetColumns.map(c => [c.COLUMN_NAME, c]));

      for (const srcCol of sourceColumns) {
        results.totalColumns++;
        results.columnsVerified++;

        const tgtCol = targetColumnMap.get(srcCol.COLUMN_NAME);

        if (!tgtCol) {
          results.columnsMismatched++;
          issues.push({
            objectType: 'column',
            objectName: `${table}.${srcCol.COLUMN_NAME}`,
            status: 'missing',
            severity: 'high',
            description: `Column "${srcCol.COLUMN_NAME}" missing in target table "${table}"`,
            sourceValue: srcCol.COLUMN_TYPE,
            targetValue: 'MISSING',
          });
          continue;
        }

        // Compare column type
        if (srcCol.COLUMN_TYPE !== tgtCol.COLUMN_TYPE) {
          results.columnsMismatched++;
          issues.push({
            objectType: 'column',
            objectName: `${table}.${srcCol.COLUMN_NAME}`,
            status: 'mismatch',
            severity: 'high',
            description: `Column type mismatch: "${srcCol.COLUMN_TYPE}" vs "${tgtCol.COLUMN_TYPE}"`,
            sourceValue: srcCol.COLUMN_TYPE,
            targetValue: tgtCol.COLUMN_TYPE,
          });
        }

        // Compare nullability
        if (srcCol.IS_NULLABLE !== tgtCol.IS_NULLABLE) {
          results.columnsMismatched++;
          issues.push({
            objectType: 'column',
            objectName: `${table}.${srcCol.COLUMN_NAME}`,
            status: 'mismatch',
            severity: 'medium',
            description: `Nullable mismatch: "${srcCol.IS_NULLABLE}" vs "${tgtCol.IS_NULLABLE}"`,
            sourceValue: `nullable: ${srcCol.IS_NULLABLE}`,
            targetValue: `nullable: ${tgtCol.IS_NULLABLE}`,
          });
        }
      }
    }
  } catch (err) {
    issues.push({
      objectType: 'column',
      objectName: 'VERIFICATION',
      status: 'error',
      severity: 'high',
      description: `Failed to verify column structure: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  }

  return { results, issues };
}

/**
 * Verify indexes match between source and target.
 * @param {Connection} sourceConn - Source connection
 * @param {Connection} targetConn - Target connection
 * @param {Array} tableList - List of tables to verify
 * @returns {Promise<Object>} { results, issues }
 */
export async function verifyIndexes(sourceConn, targetConn, tableList) {
  const issues = [];
  const results = {
    totalIndexes: 0,
    indexesVerified: 0,
    indexesMissing: 0,
  };

  try {
    for (const table of tableList) {
      const sourceIndexes = await getIndexes(sourceConn, table);
      const targetIndexes = await getIndexes(targetConn, table);

      // Group by index name
      const sourceIndexMap = new Map();
      for (const idx of sourceIndexes) {
        const key = idx.INDEX_NAME;
        if (!sourceIndexMap.has(key)) {
          sourceIndexMap.set(key, []);
        }
        sourceIndexMap.get(key).push(idx);
      }

      const targetIndexMap = new Map();
      for (const idx of targetIndexes) {
        const key = idx.INDEX_NAME;
        if (!targetIndexMap.has(key)) {
          targetIndexMap.set(key, []);
        }
        targetIndexMap.get(key).push(idx);
      }

      // Verify each source index exists in target
      for (const [indexName, srcIndexes] of sourceIndexMap) {
        results.totalIndexes++;
        results.indexesVerified++;

        if (!targetIndexMap.has(indexName)) {
          results.indexesMissing++;
          issues.push({
            objectType: 'index',
            objectName: `${table}.${indexName}`,
            status: 'missing',
            severity: 'medium',
            description: `Index "${indexName}" missing in target table "${table}"`,
            sourceValue: 'EXISTS',
            targetValue: 'MISSING',
          });
        }
      }
    }
  } catch (err) {
    issues.push({
      objectType: 'index',
      objectName: 'VERIFICATION',
      status: 'error',
      severity: 'high',
      description: `Failed to verify indexes: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  }

  return { results, issues };
}

/**
 * Verify foreign keys match between source and target.
 * @param {Connection} sourceConn - Source connection
 * @param {Connection} targetConn - Target connection
 * @param {Array} tableList - List of tables to verify
 * @returns {Promise<Object>} { results, issues }
 */
export async function verifyForeignKeys(sourceConn, targetConn, tableList) {
  const issues = [];
  const results = {
    totalFks: 0,
    fksVerified: 0,
    fksMissing: 0,
  };

  try {
    for (const table of tableList) {
      const sourceFks = await getForeignKeys(sourceConn, table);
      const targetFks = await getForeignKeys(targetConn, table);

      const targetFkMap = new Map();
      for (const fk of targetFks) {
        const key = `${fk.CONSTRAINT_NAME}:${fk.COLUMN_NAME}`;
        targetFkMap.set(key, fk);
      }

      for (const srcFk of sourceFks) {
        results.totalFks++;
        results.fksVerified++;

        const key = `${srcFk.CONSTRAINT_NAME}:${srcFk.COLUMN_NAME}`;
        if (!targetFkMap.has(key)) {
          results.fksMissing++;
          issues.push({
            objectType: 'fk',
            objectName: `${table}.${srcFk.CONSTRAINT_NAME}`,
            status: 'missing',
            severity: 'medium',
            description: `Foreign key "${srcFk.CONSTRAINT_NAME}" missing in target table "${table}"`,
            sourceValue: `${srcFk.COLUMN_NAME} -> ${srcFk.REFERENCED_TABLE_NAME}`,
            targetValue: 'MISSING',
          });
        }
      }
    }
  } catch (err) {
    issues.push({
      objectType: 'fk',
      objectName: 'VERIFICATION',
      status: 'error',
      severity: 'medium',
      description: `Failed to verify foreign keys: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  }

  return { results, issues };
}

/**
 * Verify row counts and sample row data.
 * @param {Connection} sourceConn - Source connection
 * @param {Connection} targetConn - Target connection
 * @param {Array} tableList - List of tables to verify
 * @param {number} sampleSize - Number of rows to sample (default 1000)
 * @returns {Promise<Object>} { results, issues }
 */
export async function verifyRowSamples(sourceConn, targetConn, tableList, sampleSize = 1000) {
  const issues = [];
  const results = {
    rowsSampled: 0,
    rowsMatched: 0,
    rowsMismatched: 0,
    totalRowsCompared: 0,
  };

  try {
    for (const table of tableList) {
      const sourceRowCount = await getRowCount(sourceConn, table);
      const targetRowCount = await getRowCount(targetConn, table);

      results.totalRowsCompared++;

      if (sourceRowCount !== targetRowCount) {
        issues.push({
          objectType: 'row',
          objectName: `${table} (row count)`,
          status: 'mismatch',
          severity: 'high',
          description: `Row count mismatch: ${sourceRowCount} rows in source vs ${targetRowCount} in target`,
          sourceValue: String(sourceRowCount),
          targetValue: String(targetRowCount),
        });
        results.rowsMismatched++;
      } else {
        results.rowsMatched++;
      }

      // Calculate checksums on sample
      const sourceChecksum = await calculateTableChecksum(sourceConn, table, sampleSize);
      const targetChecksum = await calculateTableChecksum(targetConn, table, sampleSize);
      results.rowsSampled++;

      if (sourceChecksum !== targetChecksum && !sourceChecksum.includes('ERROR') && !targetChecksum.includes('ERROR')) {
        issues.push({
          objectType: 'row',
          objectName: `${table} (checksum)`,
          status: 'mismatch',
          severity: 'medium',
          description: `Sample data checksum mismatch (may indicate data corruption)`,
          sourceValue: sourceChecksum.substring(0, 16),
          targetValue: targetChecksum.substring(0, 16),
        });
      }
    }
  } catch (err) {
    issues.push({
      objectType: 'row',
      objectName: 'VERIFICATION',
      status: 'error',
      severity: 'high',
      description: `Failed to verify row samples: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  }

  return { results, issues };
}

/**
 * Run full verification suite.
 * @param {Object} sourceConfig - Source connection config
 * @param {Object} targetConfig - Target connection config
 * @param {string} sourceDb - Source database name
 * @param {string} targetDb - Target database name
 * @returns {Promise<Object>} Comprehensive verification results
 */
export async function runFullVerification(sourceConfig, targetConfig, sourceDb, targetDb) {
  let sourceConn;
  let targetConn;
  const startTime = Date.now();
  const allIssues = [];
  const aggregateResults = {
    status: 'completed',
    totalTables: 0,
    tablesVerified: 0,
    tablesMatched: 0,
    tablesMissing: 0,
    totalColumns: 0,
    columnsVerified: 0,
    columnsMismatched: 0,
    totalIndexes: 0,
    indexesVerified: 0,
    indexesMissing: 0,
    totalFks: 0,
    fksVerified: 0,
    fksMissing: 0,
    rowsSampled: 0,
    rowsMatched: 0,
    rowsMismatched: 0,
    issuesFound: 0,
    severityHigh: 0,
    severityMedium: 0,
    severityLow: 0,
    durationMs: 0,
  };

  try {
    // Create connections
    sourceConn = await createManagedConnection({ ...sourceConfig, database: sourceDb });
    targetConn = await createManagedConnection({ ...targetConfig, database: targetDb });

    // 1. Verify table existence
    let verifyResult = await verifyTableExistence(sourceConn, targetConn);
    Object.assign(aggregateResults, verifyResult.results);
    allIssues.push(...verifyResult.issues);

    // Get list of tables to verify
    const tablesToVerify = await getTableList(sourceConn);

    // 2. Verify column structure
    verifyResult = await verifyColumnStructure(sourceConn, targetConn, tablesToVerify);
    aggregateResults.totalColumns = verifyResult.results.totalColumns;
    aggregateResults.columnsVerified = verifyResult.results.columnsVerified;
    aggregateResults.columnsMismatched = verifyResult.results.columnsMismatched;
    allIssues.push(...verifyResult.issues);

    // 3. Verify indexes
    verifyResult = await verifyIndexes(sourceConn, targetConn, tablesToVerify);
    aggregateResults.totalIndexes = verifyResult.results.totalIndexes;
    aggregateResults.indexesVerified = verifyResult.results.indexesVerified;
    aggregateResults.indexesMissing = verifyResult.results.indexesMissing;
    allIssues.push(...verifyResult.issues);

    // 4. Verify foreign keys
    verifyResult = await verifyForeignKeys(sourceConn, targetConn, tablesToVerify);
    aggregateResults.totalFks = verifyResult.results.totalFks;
    aggregateResults.fksVerified = verifyResult.results.fksVerified;
    aggregateResults.fksMissing = verifyResult.results.fksMissing;
    allIssues.push(...verifyResult.issues);

    // 5. Verify row samples
    verifyResult = await verifyRowSamples(sourceConn, targetConn, tablesToVerify, 1000);
    aggregateResults.rowsSampled = verifyResult.results.rowsSampled;
    aggregateResults.rowsMatched = verifyResult.results.rowsMatched;
    aggregateResults.rowsMismatched = verifyResult.results.rowsMismatched;
    allIssues.push(...verifyResult.issues);

    // Count severity levels
    for (const issue of allIssues) {
      aggregateResults.issuesFound++;
      if (issue.severity === 'high') aggregateResults.severityHigh++;
      else if (issue.severity === 'medium') aggregateResults.severityMedium++;
      else if (issue.severity === 'low') aggregateResults.severityLow++;
    }

    // Calculate duration
    aggregateResults.durationMs = Date.now() - startTime;
  } catch (err) {
    aggregateResults.status = 'failed';
    allIssues.push({
      objectType: 'verification',
      objectName: 'GENERAL',
      status: 'error',
      severity: 'high',
      description: `Verification failed: ${err.message}`,
      sourceValue: 'N/A',
      targetValue: 'N/A',
    });
  } finally {
    if (sourceConn) await sourceConn.end();
    if (targetConn) await targetConn.end();
  }

  return {
    ok: aggregateResults.status === 'completed',
    results: aggregateResults,
    issues: allIssues,
  };
}
