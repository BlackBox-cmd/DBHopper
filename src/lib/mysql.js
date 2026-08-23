import mysql from 'mysql2/promise';

/**
 * Validates MySQL identifier (table/column name) to prevent SQL injection.
 * Allows: alphanumeric, underscore, backticks for quoting
 * Rejects: spaces, quotes, semicolons, comments, backslashes
 * @param {string} identifier - Table or column name
 * @returns {boolean} True if identifier is safe
 */
export function isValidIdentifier(identifier) {
  if (!identifier || typeof identifier !== 'string') return false;
  // Allow only: alphanumeric, underscore, backticks (for quoting)
  // Reject: spaces, quotes, semicolons, SQL keywords abuse, comments
  return /^[a-zA-Z0-9_`]+$/.test(identifier) && identifier.length <= 255;
}

/**
 * Safely quote a MySQL identifier. Rejects invalid identifiers.
 * @param {string} identifier - Table or column name
 * @returns {string} Quoted identifier (e.g., `table_name`)
 * @throws {Error} If identifier is invalid
 */
export function quoteIdentifier(identifier) {
  if (!isValidIdentifier(identifier)) {
    throw new Error(`Invalid identifier: ${identifier}`);
  }
  // Remove existing backticks, then re-quote
  const cleaned = identifier.replace(/`/g, '');
  if (!/^[a-zA-Z0-9_]+$/.test(cleaned)) {
    throw new Error(`Invalid identifier after cleaning: ${identifier}`);
  }
  return `\`${cleaned}\``;
}

export async function testConnection(settings) {
  const { host, port, user, password, database, ssl } = settings;
  let conn;
  try {
    conn = await mysql.createConnection({
      host, port: port ? Number(port) : 3306, user, password, database,
      ssl: ssl ? {} : undefined, connectTimeout: 8000,
    });
    const [rows] = await conn.query('SHOW TABLES');
    return { ok: true, tableCount: rows.length };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

function describeError(error) {
  const code = error.code || '';
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED') return "Could not reach the database host. Check the host/port, and make sure this server's IP is whitelisted in the database firewall or security group.";
  if (code === 'ER_ACCESS_DENIED_ERROR') return 'Authentication failed. Check the username and password.';
  if (code === 'ER_BAD_DB_ERROR') return 'Database name not found on that server.';
  if (code === 'HANDSHAKE_SSL_ERROR' || /ssl/i.test(error.message || '')) return 'SSL connection required or misconfigured. Try enabling the SSL option.';
  return error.message || 'Unknown connection error';
}
