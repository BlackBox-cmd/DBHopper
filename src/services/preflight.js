import mysql from 'mysql2/promise';

/**
 * Gathers database metadata for preflight checks.
 * Safely queries version, charset, collation, size, table count, and row count.
 * @param {Object} connection - Connection config { host, port, user, password, database, ssl }
 * @returns {Promise<Object>} { ok, version, charset, collation, sizeBytes, tableCount, totalRows, error? }
 */
export async function getPreflightInfo(connection) {
  let conn;
  try {
    const { host, port, user, password, database, ssl } = connection;
    conn = await mysql.createConnection({
      host,
      port: port ? Number(port) : 3306,
      user,
      password,
      database,
      ssl: ssl ? {} : undefined,
      connectTimeout: 8000,
    });

    // Query 1: MySQL version
    const [[versionRow]] = await conn.query('SELECT VERSION() AS version');
    const version = versionRow?.version || '';

    // Query 2: Character set and collation
    const [[charsetRow]] = await conn.query('SELECT @@character_set_database AS charset, @@collation_database AS collation');
    const charset = charsetRow?.charset || '';
    const collation = charsetRow?.collation || '';

    // Query 3: Database size (sum of data_length + index_length)
    const [[sizeRow]] = await conn.query(
      `SELECT COALESCE(SUM(data_length + index_length), 0) AS total_size
       FROM information_schema.tables
       WHERE table_schema = ?`,
      [database]
    );
    const sizeBytes = sizeRow?.total_size || 0;

    // Query 4: Table count
    const [[tableCountRow]] = await conn.query(
      `SELECT COUNT(*) AS table_count
       FROM information_schema.tables
       WHERE table_schema = ?`,
      [database]
    );
    const tableCount = tableCountRow?.table_count || 0;

    // Query 5: Total row count across all tables
    const [[rowCountRow]] = await conn.query(
      `SELECT COALESCE(SUM(table_rows), 0) AS total_rows
       FROM information_schema.tables
       WHERE table_schema = ?`,
      [database]
    );
    const totalRows = rowCountRow?.total_rows || 0;

    return {
      ok: true,
      version,
      charset,
      collation,
      sizeBytes: Number(sizeBytes),
      tableCount: Number(tableCount),
      totalRows: Number(totalRows),
    };
  } catch (error) {
    return {
      ok: false,
      version: null,
      charset: null,
      collation: null,
      sizeBytes: 0,
      tableCount: 0,
      totalRows: 0,
      error: describeError(error),
    };
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

/**
 * Detects existing tables with data in target database (conflicts).
 * Returns list of tables with row counts > 0.
 * @param {Object} connection - Connection config
 * @param {string} database - Database name to check
 * @returns {Promise<Array>} Array of { tableName, existingRows }
 */
export async function detectConflicts(connection, database) {
  let conn;
  try {
    const { host, port, user, password, ssl } = connection;
    conn = await mysql.createConnection({
      host,
      port: port ? Number(port) : 3306,
      user,
      password,
      database,
      ssl: ssl ? {} : undefined,
      connectTimeout: 8000,
    });

    // Query tables with existing rows
    const [rows] = await conn.query(
      `SELECT table_name, table_rows
       FROM information_schema.tables
       WHERE table_schema = ? AND table_rows > 0
       ORDER BY table_rows DESC`,
      [database]
    );

    return rows.map((row) => ({
      tableName: row.table_name,
      existingRows: Number(row.table_rows),
    }));
  } catch (error) {
    // If we can't query for conflicts (e.g., permission denied), return empty array
    // The main preflight endpoint will have already validated the connection
    return [];
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

/**
 * Describe MySQL error in user-friendly terms.
 * Avoids leaking sensitive information.
 * @param {Error} error - MySQL error object
 * @returns {string} Human-readable error message
 */
function describeError(error) {
  const code = error.code || '';
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED') {
    return 'Could not reach the database host. Check the host/port, and make sure this server\'s IP is whitelisted in the database firewall or security group.';
  }
  if (code === 'ER_ACCESS_DENIED_ERROR') {
    return 'Authentication failed. Check the username and password.';
  }
  if (code === 'ER_BAD_DB_ERROR') {
    return 'Database name not found on that server.';
  }
  if (code === 'HANDSHAKE_SSL_ERROR' || /ssl/i.test(error.message || '')) {
    return 'SSL connection required or misconfigured. Try enabling the SSL option.';
  }
  if (code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR' || /Access denied/i.test(error.message || '')) {
    return 'Permission denied. Check that the database user has SELECT privileges on information_schema.';
  }
  return error.message || 'Unknown connection error';
}
