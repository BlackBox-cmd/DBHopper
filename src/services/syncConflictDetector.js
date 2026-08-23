/**
 * Sync Conflict Detection Service
 * Identifies diverging data between Source and Target databases.
 * Provides conflict analysis for pre-flight checks and during sync operations.
 */

/**
 * Detect conflicts between Source and Target for a given table.
 * Compares row counts and checksums of sampled rows.
 * 
 * @param {object} sourceConn - mysql2/promise connection to Source
 * @param {object} targetConn - mysql2/promise connection to Target
 * @param {string} sourceDb - Source database name
 * @param {string} targetDb - Target database name
 * @param {string} table - Table name
 * @returns {Promise<object>} Conflict info { hasConflicts, rowCountDiff, sampleMismatches, schema }
 */
export async function detectTableConflicts(sourceConn, targetConn, sourceDb, targetDb, table) {
  try {
    // Get row counts
    const [sourceCount] = await sourceConn.execute(
      `SELECT COUNT(*) as count FROM ??.??`,
      [sourceDb, table]
    );
    const [targetCount] = await targetConn.execute(
      `SELECT COUNT(*) as count FROM ??.??`,
      [targetDb, table]
    );

    const sourceRows = sourceCount[0]?.count || 0;
    const targetRows = targetCount[0]?.count || 0;
    const rowCountDiff = sourceRows - targetRows;

    // Sample row checksums for comparison (if both have rows)
    let sampleMismatches = 0;
    if (sourceRows > 0 && targetRows > 0) {
      const sampleSize = Math.min(sourceRows, targetRows, 100);
      
      try {
        const [sourceRows] = await sourceConn.execute(`
          SELECT MD5(CONCAT_WS('|', *)) as row_hash FROM ??.??
          LIMIT ?
        `, [sourceDb, table, sampleSize]);

        const [targetRows] = await targetConn.execute(`
          SELECT MD5(CONCAT_WS('|', *)) as row_hash FROM ??.??
          LIMIT ?
        `, [targetDb, table, sampleSize]);

        const sourceHashes = new Set(sourceRows.map(r => r.row_hash));
        const targetHashes = new Set(targetRows.map(r => r.row_hash));

        // Count mismatches
        for (const hash of sourceHashes) {
          if (!targetHashes.has(hash)) sampleMismatches++;
        }
      } catch (e) {
        console.warn(`Could not compare checksums for ${sourceDb}.${table}:`, e.message);
      }
    }

    return {
      table,
      hasConflicts: rowCountDiff !== 0 || sampleMismatches > 0,
      rowCountDiff,
      sourceRowCount: sourceRows,
      targetRowCount: targetRows,
      sampleMismatches,
      status: rowCountDiff === 0 && sampleMismatches === 0 ? 'matched' : 'diverged'
    };
  } catch (error) {
    console.error(`Error detecting conflicts in ${sourceDb}.${table}:`, error.message);
    return {
      table,
      hasConflicts: true,
      error: error.message,
      status: 'error'
    };
  }
}

/**
 * Detect conflicts across all tables in Source and Target.
 * Returns summary and per-table conflict details.
 * 
 * @param {object} sourceConn - mysql2/promise connection to Source
 * @param {object} targetConn - mysql2/promise connection to Target
 * @param {string} sourceDb - Source database name
 * @param {string} targetDb - Target database name
 * @returns {Promise<object>} Summary { conflicts: Array, totalTables, tablesMatched, tablesConflicted }
 */
export async function detectAllConflicts(sourceConn, targetConn, sourceDb, targetDb) {
  try {
    // Get table list from Source
    const [sourceTables] = await sourceConn.execute(`
      SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
    `, [sourceDb]);

    const conflicts = [];
    let tablesMatched = 0;
    let tablesConflicted = 0;

    for (const { TABLE_NAME } of sourceTables) {
      const conflict = await detectTableConflicts(
        sourceConn,
        targetConn,
        sourceDb,
        targetDb,
        TABLE_NAME
      );

      conflicts.push(conflict);

      if (conflict.status === 'matched') {
        tablesMatched++;
      } else if (conflict.status === 'diverged' || conflict.status === 'error') {
        tablesConflicted++;
      }
    }

    return {
      conflicts,
      totalTables: sourceTables.length,
      tablesMatched,
      tablesConflicted,
      summary: `${tablesMatched}/${sourceTables.length} tables matched, ${tablesConflicted} diverged`
    };
  } catch (error) {
    console.error('Error detecting all conflicts:', error.message);
    throw error;
  }
}

/**
 * Analyze conflict strategy for a sync operation.
 * Given a conflict strategy (source_wins, target_wins, skip), determine action for each table.
 * 
 * @param {object} conflictData - Output from detectTableConflicts
 * @param {string} strategy - Conflict strategy: 'source_wins' | 'target_wins' | 'skip'
 * @returns {object} Action { shouldSync: boolean, reason: string, riskLevel: string }
 */
export function analyzeConflictStrategy(conflictData, strategy = 'source_wins') {
  const { hasConflicts, rowCountDiff, status } = conflictData;

  if (status === 'error') {
    return {
      shouldSync: false,
      reason: `Cannot sync: ${conflictData.error}`,
      riskLevel: 'critical'
    };
  }

  if (!hasConflicts) {
    return {
      shouldSync: true,
      reason: 'No conflicts detected; table is synchronized',
      riskLevel: 'low'
    };
  }

  switch (strategy) {
    case 'source_wins':
      // Always sync; Source data overwrites Target
      return {
        shouldSync: true,
        reason: `Row count diff: ${rowCountDiff}. Source will overwrite Target (${Math.abs(rowCountDiff)} rows affected).`,
        riskLevel: rowCountDiff > 1000 ? 'high' : 'medium'
      };

    case 'target_wins':
      // Skip sync if Target has data; preserve Target
      if (rowCountDiff < 0) {
        return {
          shouldSync: false,
          reason: `Target has extra rows (${Math.abs(rowCountDiff)}). Target-wins strategy prevents sync.`,
          riskLevel: 'medium'
        };
      }
      return {
        shouldSync: true,
        reason: 'Target has no extra data; source-only rows can be added.',
        riskLevel: 'low'
      };

    case 'skip':
      // Never sync if conflicts exist
      return {
        shouldSync: false,
        reason: `Conflicts detected. Skip strategy prevents sync.`,
        riskLevel: 'high'
      };

    default:
      return {
        shouldSync: false,
        reason: `Unknown conflict strategy: ${strategy}`,
        riskLevel: 'critical'
      };
  }
}

/**
 * Generate a human-readable conflict report.
 * 
 * @param {object} summary - Output from detectAllConflicts
 * @param {string} strategy - Conflict strategy
 * @returns {string} Markdown-formatted report
 */
export function generateConflictReport(summary, strategy = 'source_wins') {
  let report = `# Sync Conflict Analysis\n\n`;
  report += `**Strategy:** ${strategy}\n`;
  report += `**Summary:** ${summary.summary}\n\n`;

  report += `## Table-by-Table Analysis\n\n`;

  for (const conflict of summary.conflicts) {
    const action = analyzeConflictStrategy(conflict, strategy);

    report += `### ${conflict.table}\n`;
    report += `- **Source Rows:** ${conflict.sourceRowCount}\n`;
    report += `- **Target Rows:** ${conflict.targetRowCount}\n`;
    report += `- **Difference:** ${conflict.rowCountDiff > 0 ? '+' : ''}${conflict.rowCountDiff}\n`;

    if (conflict.sampleMismatches) {
      report += `- **Sample Mismatches:** ${conflict.sampleMismatches}\n`;
    }

    report += `- **Status:** ${conflict.status}\n`;
    report += `- **Action:** ${action.shouldSync ? '✓ SYNC' : '✗ SKIP'}\n`;
    report += `- **Risk:** ${action.riskLevel}\n`;
    report += `- **Reason:** ${action.reason}\n\n`;
  }

  return report;
}
