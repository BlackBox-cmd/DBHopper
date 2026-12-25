import express from 'express';
import { queryAuditLogs, getAuditSummary, exportAuditLogs } from '../services/auditLog.js';
import { requireAuth, requireAdmin } from '../lib/auth.js';

const router = express.Router();
router.use(requireAuth, requireAdmin);

/**
 * GET /api/audit-logs
 * Query audit logs with optional filters and pagination.
 * Query params:
 *   - from: Start date (ISO 8601 string, inclusive)
 *   - to: End date (ISO 8601 string, exclusive)
 *   - eventType: Filter by event type
 *   - userId: Filter by user ID
 *   - resourceType: Filter by resource type
 *   - limit: Number of results (default 50, max 500)
 *   - offset: Number of results to skip (default 0)
 */
router.get('/audit-logs', (req, res) => {
  try {
    const filters = {
      startDate: req.query.from,
      endDate: req.query.to,
      eventType: req.query.eventType,
      userId: req.query.userId ? parseInt(req.query.userId) : undefined,
      resourceType: req.query.resourceType,
      limit: req.query.limit ? parseInt(req.query.limit) : 50,
      offset: req.query.offset ? parseInt(req.query.offset) : 0,
    };

    const result = queryAuditLogs(filters);

    res.json({
      success: true,
      data: result.rows,
      pagination: {
        total: result.total,
        limit: filters.limit,
        offset: filters.offset,
        hasMore: result.hasMore,
      },
    });
  } catch (error) {
    console.error('[Admin API] Audit logs query error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to query audit logs',
    });
  }
});

/**
 * GET /api/audit-logs/summary
 * Get audit log summary with counts by event type and user over a period.
 * Query params:
 *   - period: 'day', 'week', or 'month' (default 'day')
 */
router.get('/audit-logs/summary', (req, res) => {
  try {
    const period = req.query.period || 'day';
    const summary = getAuditSummary(period);

    res.json({
      success: true,
      data: summary,
    });
  } catch (error) {
    console.error('[Admin API] Audit summary error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to generate audit summary',
    });
  }
});

/**
 * GET /api/audit-logs/export
 * Export audit logs in CSV or JSON format.
 * Query params:
 *   - format: 'csv' or 'json' (default 'json')
 *   - from: Start date (ISO 8601 string)
 *   - to: End date (ISO 8601 string)
 *   - eventType: Filter by event type
 *   - userId: Filter by user ID
 *   - resourceType: Filter by resource type
 */
router.get('/audit-logs/export', (req, res) => {
  try {
    const format = (req.query.format || 'json').toLowerCase();
    if (!['csv', 'json'].includes(format)) {
      return res.status(400).json({
        success: false,
        error: 'Format must be csv or json',
      });
    }

    const filters = {
      startDate: req.query.from,
      endDate: req.query.to,
      eventType: req.query.eventType,
      userId: req.query.userId ? parseInt(req.query.userId) : undefined,
      resourceType: req.query.resourceType,
    };

    const exportData = exportAuditLogs(filters, format);

    // Set appropriate headers
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString()}.csv"`);
    } else {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString()}.json"`);
    }

    res.send(exportData);
  } catch (error) {
    console.error('[Admin API] Audit export error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to export audit logs',
    });
  }
});

export default router;
