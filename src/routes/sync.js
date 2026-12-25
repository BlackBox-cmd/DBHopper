/**
 * Sync API Routes
 * Handles all REST endpoints for database sync scheduling and execution.
 * 
 * Endpoints:
 * - POST   /api/sync/schedules          — Create new sync schedule
 * - GET    /api/sync/schedules          — List sync schedules (with filters)
 * - GET    /api/sync/schedules/:id      — Get single schedule
 * - PUT    /api/sync/schedules/:id      — Update schedule
 * - DELETE /api/sync/schedules/:id      — Delete schedule
 * - POST   /api/sync/schedules/:id/run-now — Trigger manual sync
 * - POST   /api/sync/jobs/:jobId/cancel    — Cancel running sync job
 * - GET    /api/sync/jobs/:jobId/logs      — Stream sync job logs (WebSocket + HTTP)
 * - GET    /api/sync/schedules/:id/history — Job history for schedule
 */

import express from 'express';
import mysql from 'mysql2/promise';
import cron from 'node-cron';
import { getDatabase, createSyncSchedule, getSyncSchedule, updateSyncSchedule, deleteSyncSchedule, getAllSyncSchedules, createSyncJob, updateSyncJobStatus, getSyncJobByJobId, getSyncJobHistory } from '../lib/database.js';
import { testConnection } from '../lib/mysql.js';
import { getConnectionProfile, canAccessProfile } from './profiles.js';
import { detectIncrementalSyncCapability } from '../services/incrementalSync.js';
import { detectAllConflicts } from '../services/syncConflictDetector.js';
import { registerSyncCron, deregisterSyncCron, updateSyncCron } from '../services/scheduler.js';
import { runSync, cancelSyncJob, getCurrentSyncJob, getSyncQueueLength } from '../services/syncRunner.js';
import { logEvent as auditLog } from '../services/auditLog.js';
import { requireAuth } from '../lib/auth.js';

const router = express.Router();

// ============================================================================
// Middleware
// ============================================================================

/**
 * Validate that a sync schedule exists and load it.
 */
async function loadSyncSchedule(req, res, next) {
  const { id } = req.params;
  const db = getDatabase();
  
  const schedule = getSyncSchedule(id);
  if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) {
    return res.status(404).json({ error: 'Sync schedule not found' });
  }
  
  req.schedule = schedule;
  next();
}

/**
 * Validate cron expression.
 */
function validateCron(cronExpression) {
  return cron.validate(cronExpression);
}

/**
 * Validate sync type.
 */
function validateSyncType(syncType) {
  return ['full', 'incremental'].includes(syncType);
}

/**
 * Validate conflict strategy.
 */
function validateConflictStrategy(strategy) {
  return ['source_wins', 'target_wins', 'skip'].includes(strategy);
}

// ============================================================================
// POST /sync/schedules — Create Sync Schedule
// ============================================================================

router.post('/sync/schedules', requireAuth, async (req, res, next) => {
  try {
    const { profileId, syncName, syncType, cronExpression, conflictStrategy = 'source_wins' } = req.body;
    const userId = req.session.user.id;
    const db = getDatabase();

    // Validate required fields
    if (!profileId || !syncName || !syncType || !cronExpression) {
      return res.status(400).json({ error: 'Missing required fields: profileId, syncName, syncType, cronExpression' });
    }

    // Full sync is not implemented yet and must never be reported as successful.
    if (syncType === 'full') {
      return res.status(400).json({ error: 'Full sync is not implemented; use incremental sync after an initial data load' });
    }

    // Validate sync type
    if (!validateSyncType(syncType))
      return res.status(400).json({ error: `Invalid syncType: ${syncType}. Must be 'full' or 'incremental'.` });
    }

    // Validate cron expression
    if (!validateCron(cronExpression)) {
      return res.status(400).json({ error: `Invalid cron expression: ${cronExpression}` });
    }

    // Validate conflict strategy
    if (!validateConflictStrategy(conflictStrategy)) {
      return res.status(400).json({ error: `Invalid conflictStrategy: ${conflictStrategy}` });
    }

    // Validate profile exists
    const profile = getConnectionProfile(profileId, 'source', req.session.user);
    if (!profile) {
      return res.status(404).json({ error: `Profile ${profileId} not found` });
    }

    // Pre-flight: Test connections
    try {
      await testConnection(profile, 'source');
      await testConnection(profile, 'target');
    } catch (error) {
      return res.status(400).json({ error: `Connection test failed: ${error.message}` });
    }

    // For incremental sync, check capability
    if (syncType === 'incremental') {
      try {
        const sourceConn = await mysql.createConnection({ ...profile, connectTimeout: 8000 });
        const capability = await detectIncrementalSyncCapability(sourceConn, profile);
        await sourceConn.end();
        
        if (!capability.supported) {
          return res.status(400).json({ 
            error: 'Incremental sync not supported for this profile',
            details: capability.warning 
          });
        }
      } catch (error) {
        return res.status(400).json({ error: `Capability check failed: ${error.message}` });
      }
    }

    // Create schedule in database
    const schedule = createSyncSchedule(profileId, syncName, syncType, cronExpression, conflictStrategy);

    // Register cron job
    registerSyncCron(schedule);

    // Audit log
    await auditLog(userId, 'sync_schedule_created', 'sync', schedule.id, { syncName, syncType, cronExpression, conflictStrategy });

    res.status(201).json({
      message: 'Sync schedule created successfully',
      schedule
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// GET /sync/schedules — List Sync Schedules
// ============================================================================

router.get('/sync/schedules', requireAuth, async (req, res, next) => {
  try {
    const { profileId, enabled } = req.query;
    const db = getDatabase();

    // Build query
    let query = 'SELECT * FROM sync_schedules WHERE 1=1';
    const params = [];

    if (req.session.user.role !== 'admin') {
      query += ' AND profile_id IN (SELECT id FROM connection_profiles WHERE created_by_user_id = ?)';
      params.push(req.session.user.id);
    }

    if (profileId) {
      if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ error: 'Profile not found' });
      query += ' AND profile_id = ?';
      params.push(profileId);
    }

    if (enabled !== undefined) {
      query += ' AND enabled = ?';
      params.push(enabled === 'true' ? 1 : 0);
    }

    query += ' ORDER BY updated_at DESC';

    const schedules = db.prepare(query).all(...params);

    // Enrich with profile and job info
    const enriched = schedules.map(schedule => {
      const profile = getConnectionProfile(schedule.profile_id);
      const jobHistory = getSyncJobHistory(schedule.id, 1);
      const lastJob = jobHistory.records[0] || null;

      return {
        ...schedule,
        profileName: profile?.name || 'Unknown',
        lastSync: lastJob?.started_at || null,
        lastSyncStatus: lastJob?.status || null,
        lastSyncRows: lastJob?.rows_synced || 0
      };
    });

    res.json({ schedules: enriched });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// GET /sync/schedules/:id — Get Single Sync Schedule
// ============================================================================

router.get('/sync/schedules/:id', requireAuth, loadSyncSchedule, async (req, res, next) => {
  try {
    const schedule = req.schedule;
    const profile = getConnectionProfile(schedule.profile_id);
    const jobHistory = getSyncJobHistory(schedule.id, 5);

    res.json({
      schedule: {
        ...schedule,
        profileName: profile?.name || 'Unknown'
      },
      recentJobs: jobHistory.records,
      queuePosition: getSyncQueueLength()
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// PUT /sync/schedules/:id — Update Sync Schedule
// ============================================================================

router.put('/sync/schedules/:id', requireAuth, loadSyncSchedule, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { syncName, syncType, cronExpression, enabled, conflictStrategy } = req.body;
    const userId = req.session.user.id;
    const schedule = req.schedule;

    // Validate if provided
    if (syncType && !validateSyncType(syncType)) {
      return res.status(400).json({ error: `Invalid syncType: ${syncType}` });
    }

    if (cronExpression && !validateCron(cronExpression)) {
      return res.status(400).json({ error: `Invalid cron expression: ${cronExpression}` });
    }

    if (conflictStrategy && !validateConflictStrategy(conflictStrategy)) {
      return res.status(400).json({ error: `Invalid conflictStrategy: ${conflictStrategy}` });
    }

    // Update database
    const updateData = {};
    if (syncName) updateData.syncName = syncName;
    if (syncType) updateData.syncType = syncType;
    if (conflictStrategy) updateData.conflictStrategy = conflictStrategy;
    if (enabled !== undefined) updateData.enabled = enabled ? 1 : 0;

    const updated = updateSyncSchedule(id, updateData);

    // Update cron if schedule enabled/disabled or cron changed
    if (cronExpression || enabled !== undefined) {
      if (enabled === false) {
        deregisterSyncCron(id);
      } else if (enabled === true || schedule.enabled) {
        updateSyncCron(id, cronExpression || schedule.cron_expression);
      }
    }

    // Audit log
    await auditLog(userId, 'sync_schedule_updated', 'sync', id, updateData);

    res.json({
      message: 'Sync schedule updated successfully',
      schedule: updated
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// DELETE /sync/schedules/:id — Delete Sync Schedule
// ============================================================================

router.delete('/sync/schedules/:id', requireAuth, loadSyncSchedule, async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.session.user.id;
    const schedule = req.schedule;

    // Deregister cron
    deregisterSyncCron(id);

    // Delete from database
    deleteSyncSchedule(id);

    // Audit log
    await auditLog(userId, 'sync_schedule_deleted', 'sync', id, { syncName: schedule.sync_name });

    res.json({ message: 'Sync schedule deleted successfully' });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// POST /sync/schedules/:id/run-now — Trigger Manual Sync
// ============================================================================

router.post('/sync/schedules/:id/run-now', requireAuth, loadSyncSchedule, async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.session.user.id;

    // Create and enqueue sync job
    const job = await runSync(id);

    // Audit log
    await auditLog(userId, 'sync_triggered_manual', 'sync', id, { jobId: job.jobId });

    res.status(202).json({
      message: 'Sync job queued',
      jobId: job.jobId,
      queueLength: getSyncQueueLength()
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// POST /sync/jobs/:jobId/cancel — Cancel Sync Job
// ============================================================================

router.post('/sync/jobs/:jobId/cancel', requireAuth, async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const userId = req.session.user.id;
    const db = getDatabase();

    // Verify job exists
    const job = getSyncJobByJobId(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Sync job not found' });
    }
    const schedule = getSyncSchedule(job.schedule_id);
    if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) {
      return res.status(404).json({ error: 'Sync job not found' });
    }

    // Cancel job
    cancelSyncJob(jobId);

    // Audit log
    await auditLog(userId, 'sync_cancelled', 'sync', job.schedule_id, { jobId });

    res.json({ message: 'Sync job cancelled' });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// GET /sync/jobs/:jobId/logs — Get Sync Job Logs
// ============================================================================

router.get('/sync/jobs/:jobId/logs', requireAuth, async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const { from = 0 } = req.query;
    const db = getDatabase();

    // Verify job exists
    const job = getSyncJobByJobId(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Sync job not found' });
    }
    const schedule = getSyncSchedule(job.schedule_id);
    if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) {
      return res.status(404).json({ error: 'Sync job not found' });
    }

    // For now, return job status and summary (full log streaming via WebSocket in Phase 3)
    res.json({
      jobId,
      status: job.status,
      rowsSynced: job.rows_synced,
      rowsFailed: job.rows_failed,
      rowsSkipped: job.rows_skipped,
      startedAt: job.started_at,
      endedAt: job.ended_at,
      errorMessage: job.error_message,
      message: 'Full log streaming available via WebSocket'
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// GET /sync/schedules/:id/history — Get Sync Job History
// ============================================================================

router.get('/sync/schedules/:id/history', requireAuth, loadSyncSchedule, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { limit = 50, offset = 0 } = req.query;

    const parsedLimit = Number(limit);
    const parsedOffset = Number(offset);
    if (!/^\d+$/.test(String(limit)) || !/^\d+$/.test(String(offset)) || !Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100 || !Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
      return res.status(400).json({ error: 'limit must be an integer from 1 to 100 and offset must be a non-negative integer' });
    }

    const history = getSyncJobHistory(id, parsedLimit, parsedOffset);

    res.json({
      scheduleId: id,
      records: history.records,
      total: history.total,
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// POST /sync/preflight — Run Pre-flight Checks
// ============================================================================

router.post('/sync/preflight', requireAuth, async (req, res, next) => {
  try {
    const { profileId, syncType = 'incremental' } = req.body;

    if (!profileId) {
      return res.status(400).json({ error: 'profileId required' });
    }

    if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ error: 'Profile not found' });
    // Get both source and target connections
    const sourceConn = getConnectionProfile(profileId, 'source', req.session.user);
    const targetConn = getConnectionProfile(profileId, 'target', req.session.user);
    
    if (!sourceConn || !targetConn) {
      return res.status(404).json({ error: `Profile ${profileId} not found or missing target connection` });
    }

    const checks = {
      connectionTest: { passed: false, message: '' },
      schemaCompatibility: { passed: false, message: '' },
      conflictDetection: { passed: false, message: '', conflicts: [] },
      incrementalCapability: { passed: false, message: '', tables: [] }
    };

    let dbSourceConn = null;
    let dbTargetConn = null;

    try {
      // Test connections first (quick validation)
      const sourceResult = await testConnection(sourceConn);
      const targetResult = await testConnection(targetConn);
      
      if (!sourceResult.ok || !targetResult.ok) {
        throw new Error(sourceResult.error || targetResult.error || 'Connection test failed');
      }

      checks.connectionTest.passed = true;
      checks.connectionTest.message = `Both Source and Target connections successful (Source: ${sourceResult.tableCount} tables, Target: ${targetResult.tableCount} tables)`;

      // For conflict detection and capability checks, create live connections
      const mysql = await import('mysql2/promise');

      dbSourceConn = await mysql.default.createConnection({
        host: sourceConn.host,
        port: sourceConn.port ? Number(sourceConn.port) : 3306,
        user: sourceConn.user,
        password: sourceConn.password,
        database: sourceConn.database,
        ssl: sourceConn.ssl ? {} : undefined,
        connectTimeout: 8000
      });

      dbTargetConn = await mysql.default.createConnection({
        host: targetConn.host,
        port: targetConn.port ? Number(targetConn.port) : 3306,
        user: targetConn.user,
        password: targetConn.password,
        database: targetConn.database,
        ssl: targetConn.ssl ? {} : undefined,
        connectTimeout: 8000
      });

      // Detect conflicts
      try {
        const conflictData = await detectAllConflicts(dbSourceConn, dbTargetConn, sourceConn.database, targetConn.database);
        checks.conflictDetection.passed = conflictData.tablesConflicted === 0;
        checks.conflictDetection.message = conflictData.summary;
        checks.conflictDetection.conflicts = conflictData.conflicts;
      } catch (e) {
        checks.conflictDetection.passed = false;
        checks.conflictDetection.message = `Conflict detection failed: ${e.message}`;
      }

      // Detect incremental capability
      if (syncType === 'incremental') {
        try {
          const capability = await detectIncrementalSyncCapability(dbSourceConn, sourceConn);
          checks.incrementalCapability.passed = capability.supported && capability.tables.length > 0;
          checks.incrementalCapability.message = capability.warning || 'Incremental sync supported';
          checks.incrementalCapability.tables = capability.tables;
        } catch (e) {
          checks.incrementalCapability.passed = false;
          checks.incrementalCapability.message = `Capability check failed: ${e.message}`;
        }
      }
    } catch (error) {
      checks.connectionTest.passed = false;
      checks.connectionTest.message = error.message;
    } finally {
      // Clean up database connections
      if (dbSourceConn) await dbSourceConn.end().catch(() => {});
      if (dbTargetConn) await dbTargetConn.end().catch(() => {});
    }

    const allPassed = Object.values(checks).every(check => check.passed);

    res.json({
      profileId,
      syncType,
      passed: allPassed,
      checks
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// Error Handler
// ============================================================================

router.use((error, req, res, next) => {
  console.error('Sync API error:', error.message);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? error.message : undefined
  });
});

export default router;
