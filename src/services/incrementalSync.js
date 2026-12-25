/**
 * Incremental Sync Service
 * Handles delta detection and application for continuous database synchronization.
 * 
 * Strategy:
 * - Detects new/modified rows in Source since last sync (using timestamps or row IDs)
 * - Applies changes to Target using INSERT/UPDATE (source wins on conflict)
 * - Tracks sync cursor (last_synced_timestamp or last_synced_row_id) for next run
 * - Fallback to row-ID detection if no timestamp column available
 */

import { getDatabase } from '../lib/database.js';
import { quoteIdentifier } from '../lib/mysql.js';

/**
 * Detect timestamp column name in Source table.
 * Checks for common patterns: updated_at, updated_on, modified_at, modified_on, etc.
 * @param {object} sourceConn - mysql2/promise connection to Source database
 * @param {string} database - Database name
 * @param {string} table - Table name
 * @returns {Promise<string|null>} Column name if found, null otherwise
 */
export async function detectTimestampColumn(sourceConn, database, table) {
  try {
    const query = `
      SELECT COLUMN_NAME, COLUMN_TYPE, EXTRA
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      AND (
        COLUMN_NAME IN ('updated_at', 'updated_on', 'modified_at', 'modified_on', 'last_modified', 'updated')
        OR COLUMN_TYPE IN ('TIMESTAMP', 'DATETIME')
      )
      ORDER BY ORDINAL_POSITION DESC
      LIMIT 1
    `;
    const [rows] = await sourceConn.execute(query, [database, table]);
    return rows.length > 0 ? rows[0].COLUMN_NAME : null;
  } catch (error) {
    console.error(`Error detecting timestamp column for ${database}.${table}:`, error.message);
    return null;
  }
}

/**
 * Query delta rows from Source database since last sync timestamp.
 * Returns rows with updated_at > last_synced_timestamp for incremental sync.
 * 
 * @param {object} sourceConn - mysql2/promise connection to Source database
 * @param {object} profile - Source connection profile with a `database` field
 * @param {string} lastSyncTime - ISO timestamp of last sync (e.g., '2026-08-23T04:30:00Z')
 * @param {Array<string>} tables - List of table names to sync (or empty for all)
 * @returns {Promise<Map>} Map of { tableName: [deltaRows] }
 */
export async function queryDeltaRows(sourceConn, profile, lastSyncTime, tables = []) {
  const database = profile.database;
  const deltaMap = new Map();

  try {
    // Get list of tables to sync
    let tablesToSync = tables;
    if (!tablesToSync || tablesToSync.length === 0) {
      const [rows] = await sourceConn.execute(`
        SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
      `, [database]);
      tablesToSync = rows.map(r => r.TABLE_NAME);
    }

    // For each table, detect timestamp column and query delta
    for (const table of tablesToSync) {
      try {
        const timestampCol = await detectTimestampColumn(sourceConn, database, table);
        
        if (!timestampCol) {
          console.warn(`No timestamp column found for ${database}.${table}; skipping incremental sync for this table`);
          continue;
        }

        // Query rows modified since lastSyncTime
        const [deltaRows] = await sourceConn.execute(`
          SELECT * FROM ${quoteIdentifier(database)}.${quoteIdentifier(table)}
          WHERE ${quoteIdentifier(timestampCol)} > ?
          ORDER BY ${quoteIdentifier(timestampCol)} ASC
        `, [lastSyncTime]);

        if (deltaRows.length > 0) {
          deltaMap.set(table, deltaRows);
          console.log(`Detected ${deltaRows.length} delta rows in ${database}.${table}`);
        }
      } catch (tableError) {
        console.error(`Error querying delta for ${database}.${table}:`, tableError.message);
        throw tableError;
      }
    }

    return deltaMap;
  } catch (error) {
    console.error('Error in queryDeltaRows:', error.message);
    throw error;
  }
}

/**
 * Apply delta rows to Target database.
 * Uses INSERT ... ON DUPLICATE KEY UPDATE for upsert semantics (source wins).
 * 
 * @param {object} targetConn - mysql2/promise connection to Target database
 * @param {object} profile - Profile with target connection info
 * @param {Map} deltaMap - Map of { tableName: [rows] } from queryDeltaRows
 * @param {string} jobId - For logging purposes
 * @returns {Promise<object>} Stats { rowsSynced, rowsSkipped, rowsFailed }
 */
export async function applyDeltaSync(targetConn, profile, deltaMap, jobId) {
  const database = profile.database;
  const stats = { rowsSynced: 0, rowsSkipped: 0, rowsFailed: 0 };

  try {
    for (const [table, deltaRows] of deltaMap) {
      try {
        if (!deltaRows || deltaRows.length === 0) continue;

        // Get primary key info for this table
        const [pkCols] = await targetConn.execute(`
          SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION
        `, [database, table]);

        if (pkCols.length === 0) {
          console.warn(`No primary key found for ${database}.${table}; cannot perform incremental sync`);
          stats.rowsSkipped += deltaRows.length;
          continue;
        }

        const pkColumns = pkCols.map(col => col.COLUMN_NAME);

        await targetConn.beginTransaction();
        let tableFailed = false;
        let tableRowsSynced = 0;

        // Batch insert/update rows (source wins on conflict)
        for (const row of deltaRows) {
          try {
            const columns = Object.keys(row);
            const values = columns.map(() => '?');
            const updateSet = columns.map(col => `${quoteIdentifier(col)} = VALUES(${quoteIdentifier(col)})`);

            const query = `
              INSERT INTO ${quoteIdentifier(database)}.${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(', ')})
              VALUES (${values.join(', ')})
              ON DUPLICATE KEY UPDATE ${updateSet.join(', ')}
            `;

            const params = Object.values(row);

            await targetConn.execute(query, params);
            stats.rowsSynced++;
            tableRowsSynced++;
          } catch (rowError) {
            console.error(`Error syncing row in ${database}.${table}:`, rowError.message);
            stats.rowsFailed++;
            tableFailed = true;
            break;
          }
        }

        if (tableFailed) {
          await targetConn.rollback();
          stats.rowsSynced -= tableRowsSynced;
          throw new Error(`Failed to apply table ${database}.${table}`);
        }
        await targetConn.commit();
        console.log(`Applied ${deltaRows.length} rows to ${database}.${table}`);
      } catch (tableError) {
        console.error(`Error applying delta to ${database}.${table}:`, tableError.message);
        stats.rowsFailed += deltaRows.get(table)?.length || 0;
      }
    }

    return stats;
  } catch (error) {
    console.error('Error in applyDeltaSync:', error.message);
    throw error;
  }
}

/**
 * Update sync cursor (last_synced_timestamp) after successful sync.
 * Called after applyDeltaSync completes successfully.
 * 
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} lastSyncTime - ISO timestamp to record
 * @param {string} syncType - 'full' or 'incremental'
 */
export function updateSyncCursor(scheduleId, lastSyncTime, syncType = 'incremental') {
  const db = getDatabase();
  
  // Check if sync_log entry exists
  const existing = db.prepare('SELECT id FROM sync_log WHERE schedule_id = ?').get(scheduleId);
  
  if (existing) {
    db.prepare(`
      UPDATE sync_log
      SET last_synced_timestamp = ?, sync_type = ?, updated_at = CURRENT_TIMESTAMP
      WHERE schedule_id = ?
    `).run(lastSyncTime, syncType, scheduleId);
  } else {
    db.prepare(`
      INSERT INTO sync_log (schedule_id, last_synced_timestamp, sync_type, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `).run(scheduleId, lastSyncTime, syncType);
  }

  console.log(`Updated sync cursor for schedule ${scheduleId}: ${lastSyncTime}`);
}

/**
 * Get the last sync timestamp for a schedule.
 * Returns the stored cursor, or null if no prior sync.
 * 
 * @param {number} scheduleId - Sync schedule ID
 * @returns {string|null} ISO timestamp or null
 */
export function getLastSyncTimestamp(scheduleId) {
  const db = getDatabase();
  const record = db.prepare('SELECT last_synced_timestamp FROM sync_log WHERE schedule_id = ?').get(scheduleId);
  return record?.last_synced_timestamp || null;
}

/**
 * Fallback: Query delta rows by primary key range (when no timestamp column).
 * Less reliable; use only if timestamp column not available.
 * 
 * @param {object} sourceConn - mysql2/promise connection
 * @param {object} profile - Connection profile
 * @param {string} lastRowId - Last synced row ID (UUID or auto-increment)
 * @param {Array<string>} tables - Tables to sync
 * @returns {Promise<Map>} Map of { tableName: [deltaRows] }
 */
export async function queryDeltaRowsFallback(sourceConn, profile, lastRowId = null, tables = []) {
  const database = profile.database;
  const deltaMap = new Map();

  try {
    let tablesToSync = tables;
    if (!tablesToSync || tablesToSync.length === 0) {
      const [rows] = await sourceConn.execute(`
        SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
      `, [database]);
      tablesToSync = rows.map(r => r.TABLE_NAME);
    }

    for (const table of tablesToSync) {
      try {
        // Get primary key column(s)
        const [pkCols] = await sourceConn.execute(`
          SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
          JOIN INFORMATION_SCHEMA.COLUMNS c ON k.TABLE_SCHEMA = c.TABLE_SCHEMA 
            AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME
          WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY k.ORDINAL_POSITION
        `, [database, table]);

        if (pkCols.length === 0) {
          console.warn(`No primary key for ${database}.${table}; skipping`);
          continue;
        }

        const pkCol = pkCols[0].COLUMN_NAME;
        const pkType = pkCols[0].DATA_TYPE;

        // Query rows with ID > lastRowId
        const query = `SELECT * FROM ${quoteIdentifier(database)}.${quoteIdentifier(table)} WHERE ${quoteIdentifier(pkCol)} > ? ORDER BY ${quoteIdentifier(pkCol)} ASC LIMIT 1000`;
        const [deltaRows] = await sourceConn.execute(query, [
          lastRowId || (pkType.includes('INT') ? 0 : '')
        ]);

        if (deltaRows.length > 0) {
          deltaMap.set(table, deltaRows);
          console.log(`Fallback: Detected ${deltaRows.length} delta rows in ${database}.${table}`);
        }
      } catch (tableError) {
        console.error(`Error in fallback delta query for ${database}.${table}:`, tableError.message);
        throw tableError;
      }
    }

    return deltaMap;
  } catch (error) {
    console.error('Error in queryDeltaRowsFallback:', error.message);
    throw error;
  }
}

/**
 * Detect if Source database has timestamp-capable tables for incremental sync.
 * Pre-flight check before enabling incremental sync.
 * 
 * @param {object} sourceConn - mysql2/promise connection
 * @param {object} profile - Connection profile
 * @returns {Promise<object>} { supported: boolean, tables: Array<{name, timestampCol}>, warning: string }
 */
export async function detectIncrementalSyncCapability(sourceConn, profile) {
  const database = profile.source_database_name || profile.database_name;
  const tables = [];
  let warning = null;

  try {
    // Get all tables
    const [allTables] = await sourceConn.execute(`
      SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
    `, [database]);

    for (const { TABLE_NAME } of allTables) {
      const timestampCol = await detectTimestampColumn(sourceConn, database, TABLE_NAME);
      if (timestampCol) {
        tables.push({ name: TABLE_NAME, timestampCol });
      }
    }

    if (tables.length === 0) {
      warning = `No timestamp columns found in any tables. Incremental sync will fall back to row-ID detection (less reliable).`;
      return { supported: true, tables: [], warning };
    }

    if (tables.length < allTables.length) {
      warning = `Only ${tables.length} of ${allTables.length} tables have timestamp columns. Other tables will skip incremental sync.`;
    }

    return { supported: true, tables, warning };
  } catch (error) {
    console.error('Error detecting incremental sync capability:', error.message);
    return { supported: false, tables: [], warning: error.message };
  }
}
