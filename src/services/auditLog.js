import { getDatabase } from '../lib/database.js';

/**
 * List of sensitive field names that should be redacted from audit logs
 */
const SENSITIVE_FIELDS = new Set([
  'password',
  'passwordHash',
  'encrypted_password',
  'encryptedPassword',
  'apiKey',
  'api_key',
  'token',
  'secret',
  'sessionId',
  'session_id',
  'authToken',
  'auth_token',
  'refreshToken',
  'refresh_token',
  'privateKey',
  'private_key',
  'accessKey',
  'access_key',
  'secretKey',
  'secret_key',
]);

/**
 * Extract client IP address from Express request with proxy support.
 * Checks X-Forwarded-For, X-Real-IP, and req.ip in order.
 * @param {Object} req - Express request object
 * @returns {string} Client IP address or 'unknown'
 */
export function getClientIP(req) {
  if (!req) return 'unknown';
  
  // Check X-Forwarded-For (can be comma-separated list)
  if (req.headers && req.headers['x-forwarded-for']) {
    const ips = req.headers['x-forwarded-for'].split(',');
    return ips[0].trim();
  }
  
  // Check X-Real-IP
  if (req.headers && req.headers['x-real-ip']) {
    return req.headers['x-real-ip'];
  }
  
  // Check req.ip (Express populates this)
  if (req.ip) {
    return req.ip;
  }
  
  // Check connection remoteAddress
  if (req.connection && req.connection.remoteAddress) {
    return req.connection.remoteAddress;
  }
  
  return 'unknown';
}

/**
 * Extract user agent from Express request.
 * @param {Object} req - Express request object
 * @returns {string} User agent string or 'unknown'
 */
export function getUserAgent(req) {
  if (!req || !req.headers) return 'unknown';
  return req.headers['user-agent'] || 'unknown';
}

/**
 * Recursively sanitize an object by removing sensitive fields.
 * @param {*} obj - Object to sanitize (can be any type)
 * @returns {*} Sanitized version of input
 */
export function sanitizeDetails(obj) {
  if (obj === null || obj === undefined) return obj;
  
  if (typeof obj !== 'object') {
    return obj;
  }
  
  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeDetails(item));
  }
  
  const sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_FIELDS.has(key)) {
      sanitized[key] = '[REDACTED]';
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeDetails(value);
    } else {
      sanitized[key] = value;
    }
  }
  
  return sanitized;
}

/**
 * Log an event to the audit_logs table.
 * Non-blocking via error handling (synchronous operation with better-sqlite3).
 * @param {number|null} userId - User ID or null for system events
 * @param {string} eventType - Type of event (validated against CHECK constraint)
 * @param {string} resourceType - Type of resource affected (validated against CHECK constraint)
 * @param {string|null} resourceId - Identifier of the resource (e.g., profile ID, migration job ID)
 * @param {string} action - Brief description of the action
 * @param {Object} details - Event-specific metadata object (automatically JSON stringified and sanitized)
 * @param {number} statusCode - HTTP status code or operation result code (default 200)
 * @param {Object} req - Express request object (for extracting IP and user agent)
 * @returns {number|null} The ID of the inserted audit log entry or null on error
 */
export function logEvent(userId, eventType, resourceType, resourceId, action, details = {}, statusCode = 200, req = null) {
  try {
    const db = getDatabase();
    const ipAddress = getClientIP(req);
    const userAgent = getUserAgent(req);
    const sanitized = sanitizeDetails(details);
    const detailsJson = JSON.stringify(sanitized);
    
    const result = db.prepare(`
      INSERT INTO audit_logs (
        user_id,
        event_type,
        resource_type,
        resource_id,
        action,
        details,
        status_code,
        ip_address,
        user_agent,
        timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(
      userId,
      eventType,
      resourceType,
      resourceId,
      action,
      detailsJson,
      statusCode,
      ipAddress,
      userAgent
    );
    
    return result.lastInsertRowid;
  } catch (error) {
    // Non-blocking error: log to console but don't throw
    console.error('[Audit] Failed to log event:', error.message);
    return null;
  }
}

/**
 * Query audit logs with optional filters.
 * @param {Object} filters - Filter criteria
 *   - userId: Filter by user ID
 *   - eventType: Filter by event type
 *   - resourceType: Filter by resource type
 *   - startDate: Filter from date (ISO string, inclusive)
 *   - endDate: Filter to date (ISO string, exclusive)
 *   - limit: Maximum number of results (default 50, max 500)
 *   - offset: Number of results to skip (default 0)
 * @returns {Object} { rows: Array, total: number, hasMore: boolean }
 */
export function queryAuditLogs(filters = {}) {
  try {
    const db = getDatabase();
    const limit = Math.min(filters.limit || 50, 500);
    const offset = filters.offset || 0;
    
    let where = [];
    let params = [];
    
    if (filters.userId !== undefined) {
      where.push('user_id = ?');
      params.push(filters.userId);
    }
    
    if (filters.eventType) {
      where.push('event_type = ?');
      params.push(filters.eventType);
    }
    
    if (filters.resourceType) {
      where.push('resource_type = ?');
      params.push(filters.resourceType);
    }
    
    if (filters.startDate) {
      where.push('timestamp >= ?');
      params.push(filters.startDate);
    }
    
    if (filters.endDate) {
      where.push('timestamp < ?');
      params.push(filters.endDate);
    }
    
    const whereClause = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
    
    // Get total count
    const countStmt = `SELECT COUNT(*) as count FROM audit_logs ${whereClause}`;
    const { count: total } = db.prepare(countStmt).get(...params);
    
    // Get paginated results
    const queryStmt = `
      SELECT
        id,
        user_id,
        event_type,
        resource_type,
        resource_id,
        action,
        details,
        status_code,
        ip_address,
        user_agent,
        timestamp
      FROM audit_logs
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `;
    
    const rows = db.prepare(queryStmt).all(...params, limit, offset);
    
    // Parse JSON details
    const parsedRows = rows.map(row => ({
      ...row,
      details: row.details ? JSON.parse(row.details) : null,
    }));
    
    return {
      rows: parsedRows,
      total,
      hasMore: offset + limit < total,
    };
  } catch (error) {
    console.error('[Audit] Query failed:', error.message);
    return { rows: [], total: 0, hasMore: false };
  }
}

/**
 * Get audit log summary with counts by event type over a period.
 * @param {string} period - 'day', 'week', or 'month'
 * @returns {Object} { period, eventCounts: {}, userCounts: {}, totalEvents: number }
 */
export function getAuditSummary(period = 'day') {
  try {
    const db = getDatabase();
    
    // Calculate date range based on period
    let dayOffset = 1;
    if (period === 'week') dayOffset = 7;
    if (period === 'month') dayOffset = 30;
    
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - dayOffset);
    const startDateStr = startDate.toISOString();
    
    // Get event counts by type
    const eventCountsStmt = `
      SELECT event_type, COUNT(*) as count
      FROM audit_logs
      WHERE timestamp >= ?
      GROUP BY event_type
      ORDER BY count DESC
    `;
    const eventCounts = {};
    db.prepare(eventCountsStmt).all(startDateStr).forEach(row => {
      eventCounts[row.event_type] = row.count;
    });
    
    // Get event counts by user
    const userCountsStmt = `
      SELECT user_id, COUNT(*) as count
      FROM audit_logs
      WHERE timestamp >= ? AND user_id IS NOT NULL
      GROUP BY user_id
      ORDER BY count DESC
    `;
    const userCounts = {};
    db.prepare(userCountsStmt).all(startDateStr).forEach(row => {
      userCounts[row.user_id] = row.count;
    });
    
    // Get total count
    const totalStmt = 'SELECT COUNT(*) as count FROM audit_logs WHERE timestamp >= ?';
    const { count: totalEvents } = db.prepare(totalStmt).get(startDateStr);
    
    return {
      period,
      eventCounts,
      userCounts,
      totalEvents,
    };
  } catch (error) {
    console.error('[Audit] Summary query failed:', error.message);
    return { period, eventCounts: {}, userCounts: {}, totalEvents: 0 };
  }
}

/**
 * Export audit logs in CSV or JSON format.
 * @param {Object} filters - Filter criteria (same as queryAuditLogs)
 * @param {string} format - 'csv' or 'json'
 * @returns {string} Formatted data
 */
export function exportAuditLogs(filters = {}, format = 'json') {
  try {
    const { rows } = queryAuditLogs({ ...filters, limit: 10000 });
    
    if (format === 'csv') {
      return convertToCsv(rows);
    } else {
      return JSON.stringify(rows, null, 2);
    }
  } catch (error) {
    console.error('[Audit] Export failed:', error.message);
    return format === 'csv' ? '' : '[]';
  }
}

/**
 * Convert audit log rows to CSV format.
 * @param {Array} rows - Array of audit log objects
 * @returns {string} CSV data with header
 */
function convertToCsv(rows) {
  if (rows.length === 0) {
    return 'user_id,event_type,resource_type,resource_id,action,status_code,ip_address,timestamp\n';
  }
  
  const headers = [
    'user_id',
    'event_type',
    'resource_type',
    'resource_id',
    'action',
    'status_code',
    'ip_address',
    'timestamp',
  ];
  
  const csvRows = rows.map(row => {
    return [
      row.user_id || '',
      escapeCsvField(row.event_type),
      escapeCsvField(row.resource_type),
      escapeCsvField(row.resource_id || ''),
      escapeCsvField(row.action),
      row.status_code || '',
      escapeCsvField(row.ip_address || ''),
      escapeCsvField(row.timestamp),
    ].join(',');
  });
  
  return headers.join(',') + '\n' + csvRows.join('\n');
}

/**
 * Escape a field for CSV output (quote if contains comma, quote, or newline).
 * @param {string} field - Field to escape
 * @returns {string} Escaped field
 */
function escapeCsvField(field) {
  if (field === null || field === undefined) return '';
  const str = String(field);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
