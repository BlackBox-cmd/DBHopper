import mysql from 'mysql2/promise';
import { isValidIdentifier, quoteIdentifier } from './mysql.js';

async function connect(conn) {
  return mysql.createConnection({
    host: conn.host,
    port: conn.port ? Number(conn.port) : 3306,
    user: conn.user,
    password: conn.password,
    database: conn.database,
    ssl: conn.ssl ? {} : undefined,
    connectTimeout: 8000,
  });
}

async function tableRowCounts(connection) {
  const [tables] = await connection.query('SHOW TABLES');
  const key = Object.keys(tables[0] || {})[0];
  const counts = {};
  for (const row of tables) {
    const table = row[key];
    // Validate table name before interpolating into query
    if (!isValidIdentifier(table)) {
      throw new Error(`Invalid table name received from SHOW TABLES: ${table}`);
    }
    const quotedTable = quoteIdentifier(table);
    const [[{ count }]] = await connection.query(
      `SELECT COUNT(*) as count FROM ${quotedTable}`
    );
    counts[table] = count;
  }
  return counts;
}

/**
 * Connects to both databases and compares row counts table-by-table.
 * Returns a report the UI can render directly.
 */
export async function verifyMigration(source, target) {
  const srcConn = await connect(source);
  const tgtConn = await connect(target);

  try {
    const [srcCounts, tgtCounts] = await Promise.all([
      tableRowCounts(srcConn),
      tableRowCounts(tgtConn),
    ]);

    const allTables = new Set([...Object.keys(srcCounts), ...Object.keys(tgtCounts)]);
    const rows = [...allTables].map((table) => {
      const sourceCount = srcCounts[table] ?? null;
      const targetCount = tgtCounts[table] ?? null;
      return {
        table,
        sourceCount,
        targetCount,
        match: sourceCount !== null && sourceCount === targetCount,
      };
    });

    const allMatch = rows.every((r) => r.match);
    return { ok: allMatch, rows };
  } finally {
    await srcConn.end().catch(() => {});
    await tgtConn.end().catch(() => {});
  }
}
