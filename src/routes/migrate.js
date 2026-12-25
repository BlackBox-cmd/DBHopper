import express from 'express';
import { createJob, getJob, enqueueJob, cancelMigration, checkResources } from '../services/migrationRunner.js';
import { getConnectionProfile, canAccessProfile } from './profiles.js';
import { verifyMigration } from '../lib/verify.js';
import { getMigrationHistory } from '../lib/database.js';
import { getPreflightInfo, detectConflicts } from '../services/preflight.js';
import { compareSchemas } from '../services/schemaCompare.js';
import { logEvent } from '../services/auditLog.js';
import { setAuditContext } from '../lib/auditMiddleware.js';

const router = express.Router();

// jobId -> Set of connected WebSocket clients
const sockets = new Map();

function isSafeConnection(connection) {
  if (!connection || typeof connection !== 'object') return false;
  const host = String(connection.host || '').trim();
  const user = String(connection.user || connection.username || '').trim();
  const password = String(connection.password || '');
  const database = String(connection.database || '').trim();
  const port = Number(connection.port) || 3306;

  return Boolean(
    host && user && password && database &&
    Number.isInteger(port) && port >= 1 && port <= 65535 &&
    ![host, user, password, database].some((value) => /[\r\n]/.test(value)),
  );
}

/**
 * POST /migrate/:profileId/preflight
 * Validates both source and target connections, gathers metadata (version, charset,
 * collation, size, table/row counts), and detects conflicts (existing data in target).
 * This is a read-only operation; no migration starts.
 */
router.post('/migrate/:profileId/preflight', async (req, res) => {
  const profileId = Number(req.params.profileId);

  if (!Number.isInteger(profileId) || profileId < 1) {
    return res.status(400).json({ ok: false, error: 'A valid profile ID is required.' });
  }
  if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ ok: false, error: 'Profile not found.' });

  const source = getConnectionProfile(profileId, 'source');
  const target = getConnectionProfile(profileId, 'target');

  if (!source || !target) {
    return res.status(400).json({
      ok: false,
      error: 'The selected profile must contain both source and target connections.',
    });
  }

  if (!isSafeConnection(source) || !isSafeConnection(target)) {
    return res.status(400).json({
      ok: false,
      error: 'Source and target require host, port, user, password, and database with no line breaks.',
    });
  }

  // Gather metadata for source
  const sourceInfo = await getPreflightInfo(source);
  if (!sourceInfo.ok) {
    return res.status(503).json({
      ok: false,
      error: `Failed to connect to source database: ${sourceInfo.error}`,
      source: { ok: false, error: sourceInfo.error },
      target: null,
    });
  }

  // Gather metadata for target
  const targetInfo = await getPreflightInfo(target);
  if (!targetInfo.ok) {
    return res.status(503).json({
      ok: false,
      error: `Failed to connect to target database: ${targetInfo.error}`,
      source: sourceInfo,
      target: { ok: false, error: targetInfo.error },
    });
  }

  // Detect conflicts in target (tables with existing data)
  const conflicts = await detectConflicts(target, target.database);

  // Build warnings
  const warnings = [];
  if (conflicts.length > 0) {
    warnings.push(`Target database contains ${conflicts.length} table(s) with existing data. Migration will overwrite these tables.`);
  }
  if (sourceInfo.charset !== targetInfo.charset) {
    warnings.push(`Character set mismatch: source is ${sourceInfo.charset}, target is ${targetInfo.charset}.`);
  }
  if (sourceInfo.collation !== targetInfo.collation) {
    warnings.push(`Collation mismatch: source is ${sourceInfo.collation}, target is ${targetInfo.collation}.`);
  }

  res.json({
    ok: true,
    source: {
      version: sourceInfo.version,
      charset: sourceInfo.charset,
      collation: sourceInfo.collation,
      sizeBytes: sourceInfo.sizeBytes,
      tableCount: sourceInfo.tableCount,
      totalRows: sourceInfo.totalRows,
    },
    target: {
      version: targetInfo.version,
      charset: targetInfo.charset,
      collation: targetInfo.collation,
      sizeBytes: targetInfo.sizeBytes,
      tableCount: targetInfo.tableCount,
      totalRows: targetInfo.totalRows,
    },
    conflicts,
    warnings,
  });
});

/**
 * POST /migrate/:profileId/schema-compare
 * Compares database schemas between source and target.
 * Returns detailed table-by-table comparison including structure differences,
 * missing tables, extra tables, and flags critical issues (type downgrades, etc).
 * This is a read-only operation.
 */
router.post('/migrate/:profileId/schema-compare', async (req, res) => {
  const profileId = Number(req.params.profileId);

  if (!Number.isInteger(profileId) || profileId < 1) {
    return res.status(400).json({ ok: false, error: 'A valid profile ID is required.' });
  }
  if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ ok: false, error: 'Profile not found.' });

  const source = getConnectionProfile(profileId, 'source');
  const target = getConnectionProfile(profileId, 'target');

  if (!source || !target) {
    return res.status(400).json({
      ok: false,
      error: 'The selected profile must contain both source and target connections.',
    });
  }

  if (!isSafeConnection(source) || !isSafeConnection(target)) {
    return res.status(400).json({
      ok: false,
      error: 'Source and target require host, port, user, password, and database with no line breaks.',
    });
  }

  // Compare schemas
  const comparison = await compareSchemas(source, target);

  if (!comparison.ok) {
    return res.status(503).json({
      ok: false,
      error: comparison.error,
    });
  }

  res.json({
    ok: true,
    tables: comparison.tables,
    summary: comparison.summary,
    warnings: comparison.warnings,
    criticalIssues: comparison.criticalIssues,
  });
});

router.post('/migrate', async (req, res) => {
  let { source, target } = req.body || {};
  const profileId = Number(req.body?.profileId);
  if (req.body?.profileId === undefined && !req.session.user) return res.status(401).json({ ok: false, error: 'Authentication required.' });

  if (req.body?.profileId !== undefined) {
    if (!Number.isInteger(profileId) || profileId < 1) return res.status(400).json({ ok: false, error: 'A valid profile is required.' });
    if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ ok: false, error: 'Profile not found.' });
    source = getConnectionProfile(profileId, 'source');
    target = getConnectionProfile(profileId, 'target');
    if (!source || !target) return res.status(400).json({ ok: false, error: 'The selected profile must contain both source and target connections.' });
  }

  if (!isSafeConnection(source) || !isSafeConnection(target)) {
    return res.status(400).json({ ok: false, error: 'Source and target require host, port, user, password, and database with no line breaks.' });
  }

  // Check resources before queuing
  const resourceCheck = checkResources();
  if (!resourceCheck.ok) {
    return res.status(503).json({ ok: false, error: resourceCheck.error, resources: { memFreeGB: resourceCheck.memFreeGB, diskFreeGB: resourceCheck.diskFreeGB } });
  }

  const job = createJob(profileId, source.host, source.database, target.host, target.database);
  res.json({ ok: true, jobId: job.id });

  // Log migration started
  logEvent(req.session?.userId || null, 'migration_started', 'migration', job.id, 'Migration started', {
    sourceHost: source.host,
    sourceDatabase: source.database,
    targetHost: target.host,
    targetDatabase: target.database,
    profileId,
  }, 200, req);

  // Broadcast every log line, status change, and queue update to any connected client
  job.emitter.on('log', (entry) => broadcast(job.id, { type: 'log', ...entry }));
  job.emitter.on('status', (status) => {
    broadcast(job.id, { type: 'status', status });
    // Log status changes
    if (status === 'done') {
      logEvent(req.session?.userId || null, 'migration_completed', 'migration', job.id, 'Migration completed', {
        sourceHost: source.host,
        sourceDatabase: source.database,
        targetHost: target.host,
        targetDatabase: target.database,
      }, 200, req);
    } else if (status === 'failed') {
      logEvent(req.session?.userId || null, 'migration_failed', 'migration', job.id, 'Migration failed', {
        error: job.error?.message || 'Unknown error',
      }, 500, req);
    }
  });
  job.emitter.on('queueUpdate', (queueInfo) => broadcast(job.id, { type: 'queueUpdate', ...queueInfo }));

  // Get timeout config from profile (default 120 minutes)
  let timeoutMinutes = 120;
  if (profileId) {
    // TODO: When profile schema includes timeoutMinutes, read it here
    // For now, use default
  }

  // Enqueue the job
  enqueueJob(job, source, target, timeoutMinutes);

  // After job completes (success or failure), run verification
  // Note: We wait for the job to complete via the queue, not immediately
  job.emitter.once('status', async (status) => {
    if (status === 'done') {
      job.emitter.emit('status', 'verifying');
      try {
        const report = await verifyMigration(source, target);
        job.result = report;
        broadcast(job.id, { type: 'result', ok: report.ok, report });
      } catch (err) {
        broadcast(job.id, { type: 'result', ok: false, error: `Verification failed: ${err.message}` });
      }
    } else if (status === 'failed' || status === 'cancelled' || status === 'timedout') {
      broadcast(job.id, { type: 'result', ok: false, status });
    }
  });
});

router.get('/migrate/:jobId', (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });
  res.json({ ok: true, status: job.status, logs: job.logs, result: job.result });
});

/**
 * POST /migrate/:jobId/cancel
 * Cancel an active migration job. Kills both mysqldump and mysql processes,
 * cleans up temporary credential files, and sets job status to 'cancelled'.
 */
router.post('/migrate/:jobId/cancel', (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) return res.status(404).json({ ok: false, error: 'job not found' });

  if (job.status !== 'running' && job.status !== 'queued') {
    return res.status(400).json({ ok: false, error: `Cannot cancel job with status '${job.status}'` });
  }

  setAuditContext(req, 'migration_cancelled', 'migration', job.id, 'Migration cancelled', {
    previousStatus: job.status,
    reason: 'user_requested',
  });

  cancelMigration(job, 'user');
  res.json({ ok: true, status: job.status });
});

function broadcast(jobId, payload) {
  const clients = sockets.get(jobId);
  if (!clients) return;
  const msg = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}

/**
 * GET /migrations/:jobId/logs?from=N
 * Retrieve migration logs starting from sequence N (for reconnect scenarios).
 * Query params: from=0 (default, fetch from start)
 */
router.get('/migrations/:jobId/logs', async (req, res) => {
  const { jobId } = req.params;
  const fromSequence = Math.max(parseInt(req.query.from) || 0, 0);

  try {
    const { getMigrationLogsSince } = await import('../lib/database.js');
    const logs = getMigrationLogsSince(jobId, fromSequence);
    
    res.json({
      ok: true,
      logs: logs.map(log => ({
        id: log.id,
        jobId: log.job_id,
        sequenceNumber: log.sequence_number,
        logType: log.log_type,
        message: log.message,
        timestamp: log.timestamp,
      })),
      fromSequence,
      count: logs.length,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to fetch logs: ${err.message}` });
  }
});

/**
 * GET /migrations/:jobId/logs/latest
 * Retrieve the most recent N logs for a job (for initial UI load on reconnect).
 * Query params: limit=50 (max 500)
 */
router.get('/migrations/:jobId/logs/latest', async (req, res) => {
  const { jobId } = req.params;
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);

  try {
    const { getMigrationLogsLatest } = await import('../lib/database.js');
    const logs = getMigrationLogsLatest(jobId, limit);
    
    res.json({
      ok: true,
      logs: logs.map(log => ({
        id: log.id,
        jobId: log.job_id,
        sequenceNumber: log.sequence_number,
        logType: log.log_type,
        message: log.message,
        timestamp: log.timestamp,
      })),
      count: logs.length,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to fetch latest logs: ${err.message}` });
  }
});

export function attachJobSocket(jobId, ws) {
  if (!sockets.has(jobId)) sockets.set(jobId, new Set());
  sockets.get(jobId).add(ws);

  // Replay history in case the job already produced logs before this client connected
  const job = getJob(jobId);
  if (job) {
    for (const entry of job.logs) {
      ws.send(JSON.stringify({ type: 'log', ...entry }));
    }
    ws.send(JSON.stringify({ type: 'status', status: job.status }));
    // Send queue position if job is pending or queued
    if (job.queuePosition !== null) {
      ws.send(JSON.stringify({ type: 'queueUpdate', queuePosition: job.queuePosition, queueLength: job.queueLength || 0 }));
    }
    if (job.result) {
      ws.send(JSON.stringify({ type: 'result', ok: job.result.ok, report: job.result }));
    }
  }

  ws.on('close', () => {
    sockets.get(jobId)?.delete(ws);
  });
}

/**
 * GET /migrations/history
 * Get migration history with pagination and filtering.
 * Query params: limit=50, offset=0, profileId, status, dateFrom, dateTo
 */
router.get('/migrations/history', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  
  const filters = {};
  if (req.query.profileId) filters.profileId = parseInt(req.query.profileId);
  if (req.query.status) filters.status = req.query.status;
  if (req.query.dateFrom) filters.dateFrom = req.query.dateFrom;
  if (req.query.dateTo) filters.dateTo = req.query.dateTo;

  try {
    const { records, total } = getMigrationHistory(limit, offset, filters);
    res.json({
      ok: true,
      records,
      pagination: {
        limit,
        offset,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to fetch migration history: ${err.message}` });
  }
});

/**
 * GET /migrations/:jobId/export
 * Export migration data as JSON or CSV.
 * Query param: format=json|csv (default: json)
 */
router.get('/migrations/:jobId/export', (req, res) => {
  const { jobId } = req.params;
  const format = req.query.format || 'json';

  const job = getJob(jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: 'Migration job not found' });
  }

  if (!['json', 'csv'].includes(format)) {
    return res.status(400).json({ ok: false, error: 'Invalid format. Use json or csv.' });
  }

  // Build export data
  const data = {
    jobId: job.id,
    profileId: job.profileId || null,
    status: job.status,
    source: {
      host: job.sourceHost,
      database: job.sourceDatabase,
    },
    target: {
      host: job.targetHost,
      database: job.targetDatabase,
    },
    logs: job.logs.map((entry) => ({
      timestamp: new Date(entry.ts).toISOString(),
      message: entry.line,
    })),
  };

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="migration-${jobId}.json"`);
    res.json(data);
  } else if (format === 'csv') {
    // CSV format: timestamp,message
    const csv = [
      'timestamp,message',
      ...data.logs.map((entry) => `"${entry.timestamp}","${entry.message.replace(/"/g, '""')}"`),
    ].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="migration-${jobId}.csv"`);
    res.send(csv);
  }
});

/**
 * POST /migrate/:profileId/dry-run
 * Start a dry-run migration: dump source to temp file, measure size/time, assess risk.
 * Does NOT modify the target database.
 */
router.post('/migrate/:profileId/dry-run', async (req, res) => {
  const profileId = Number(req.params.profileId);

  if (!Number.isInteger(profileId) || profileId < 1) {
    return res.status(400).json({ ok: false, error: 'A valid profile ID is required.' });
  }
  if (!canAccessProfile(req.session.user, profileId)) return res.status(404).json({ ok: false, error: 'Profile not found.' });

  const source = getConnectionProfile(profileId, 'source');
  const target = getConnectionProfile(profileId, 'target');

  if (!source || !target) {
    return res.status(400).json({
      ok: false,
      error: 'The selected profile must contain both source and target connections.',
    });
  }

  if (!isSafeConnection(source) || !isSafeConnection(target)) {
    return res.status(400).json({
      ok: false,
      error: 'Source and target require host, port, user, password, and database with no line breaks.',
    });
  }

  // Check resources before queuing
  const resourceCheck = checkResources();
  if (!resourceCheck.ok) {
    return res.status(503).json({
      ok: false,
      error: resourceCheck.error,
      resources: { memFreeGB: resourceCheck.memFreeGB, diskFreeGB: resourceCheck.diskFreeGB },
    });
  }

  // Create dry-run job
  const job = createJob(profileId, source.host, source.database, target.host, target.database, true);
  res.json({ ok: true, jobId: job.id, isDryRun: true, status: 'pending' });

  // Broadcast every log line, status change, and queue update to any connected client
  job.emitter.on('log', (entry) => broadcast(job.id, { type: 'log', ...entry }));
  job.emitter.on('status', (status) => broadcast(job.id, { type: 'status', status }));
  job.emitter.on('queueUpdate', (queueInfo) => broadcast(job.id, { type: 'queueUpdate', ...queueInfo }));

  // Get timeout config from profile (default 120 minutes)
  let timeoutMinutes = 120;

  // Enqueue the dry-run job
  enqueueJob(job, source, target, timeoutMinutes);

  // When dry-run completes, broadcast results
  job.emitter.once('status', async (status) => {
    if (status === 'dry_run_done' || status === 'dry_run_failed') {
      try {
        const { getDryRunResults } = await import('../lib/database.js');
        const results = getDryRunResults(job.id);
        broadcast(job.id, { type: 'dryRunComplete', results });
      } catch (err) {
        broadcast(job.id, { type: 'dryRunComplete', error: err.message });
      }
    }
  });
});

/**
 * GET /migrations/:jobId/dry-run-results
 * Retrieve dry-run results including metrics, risk assessment, and warnings.
 */
router.get('/migrations/:jobId/dry-run-results', async (req, res) => {
  const { jobId } = req.params;

  try {
    const { getDryRunResults } = await import('../lib/database.js');
    const results = getDryRunResults(jobId);

    if (!results) {
      return res.status(404).json({ ok: false, error: 'Dry-run results not found' });
    }

    res.json({
      ok: true,
      jobId,
      sourceSize: results.source_size_bytes,
      targetEstimate: results.target_size_estimate_bytes,
      rowCount: results.row_count,
      elapsedTime: results.elapsed_time_ms,
      riskLevel: results.risk_level,
      blockedReason: results.blocked_reason,
      warnings: results.warnings || [],
      schemaChanges: results.schema_changes || {},
      userConfirmed: results.user_confirmed === 1,
      confirmedBy: results.confirmed_by,
      createdAt: results.created_at,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to fetch dry-run results: ${err.message}` });
  }
});

/**
 * POST /migrations/:jobId/confirm-dry-run
 * Confirm dry-run results. If riskLevel is 'critical', requires adminOverride.
 */
router.post('/migrations/:jobId/confirm-dry-run', async (req, res) => {
  const { jobId } = req.params;
  const { confirmed = false, adminOverride = false } = req.body || {};

  try {
    const { getDryRunResults, confirmDryRun } = await import('../lib/database.js');
    const results = getDryRunResults(jobId);

    if (!results) {
      return res.status(404).json({ ok: false, error: 'Dry-run results not found' });
    }

    // Check if critical risk without override
    if (results.risk_level === 'critical' && !adminOverride) {
      return res.status(403).json({
        ok: false,
        error: 'Critical risk requires admin override',
        riskLevel: results.risk_level,
        blockedReason: results.blocked_reason,
      });
    }

    if (!confirmed) {
      return res.status(400).json({ ok: false, error: 'Confirmation required' });
    }

    // Mark as confirmed
    const confirmedBy = req.user?.username || 'anonymous';
    confirmDryRun(jobId, confirmedBy);

    res.json({ ok: true, confirmed: true, jobId });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to confirm dry-run: ${err.message}` });
  }
});

/**
 * POST /migrations/:jobId/promote-to-real
 * Promote a completed dry-run to a real migration.
 * Creates a new migration job for the same source/target.
 */
router.post('/migrations/:jobId/promote-to-real', async (req, res) => {
  const { jobId } = req.params;

  try {
    const dryRunJob = getJob(jobId);
    if (!dryRunJob) {
      return res.status(404).json({ ok: false, error: 'Job not found' });
    }

    if (!dryRunJob.isDryRun) {
      return res.status(400).json({ ok: false, error: 'Job is not a dry-run' });
    }

    if (dryRunJob.status !== 'dry_run_done') {
      return res.status(400).json({ ok: false, error: `Cannot promote dry-run with status '${dryRunJob.status}'` });
    }

    const { getDryRunResults } = await import('../lib/database.js');
    const dryRunResults = getDryRunResults(jobId);

    if (!dryRunResults || !dryRunResults.user_confirmed) {
      return res.status(400).json({ ok: false, error: 'Dry-run must be confirmed before promotion' });
    }

    // Get connection profiles
    const source = getConnectionProfile(dryRunJob.profileId, 'source');
    const target = getConnectionProfile(dryRunJob.profileId, 'target');

    if (!source || !target) {
      return res.status(400).json({ ok: false, error: 'Connection profiles not found' });
    }

    // Check resources
    const resourceCheck = checkResources();
    if (!resourceCheck.ok) {
      return res.status(503).json({
        ok: false,
        error: resourceCheck.error,
        resources: { memFreeGB: resourceCheck.memFreeGB, diskFreeGB: resourceCheck.diskFreeGB },
      });
    }

    // Create new real migration job
    const newJob = createJob(
      dryRunJob.profileId,
      dryRunJob.sourceHost,
      dryRunJob.sourceDatabase,
      dryRunJob.targetHost,
      dryRunJob.targetDatabase,
      false // isDryRun = false
    );

    res.json({ ok: true, newJobId: newJob.id, status: 'pending' });

    // Broadcast events for new job
    newJob.emitter.on('log', (entry) => broadcast(newJob.id, { type: 'log', ...entry }));
    newJob.emitter.on('status', (status) => broadcast(newJob.id, { type: 'status', status }));
    newJob.emitter.on('queueUpdate', (queueInfo) => broadcast(newJob.id, { type: 'queueUpdate', ...queueInfo }));

    // Enqueue the real migration
    const timeoutMinutes = 120; // Default timeout
    enqueueJob(newJob, source, target, timeoutMinutes);

    // After real migration completes, run verification
    newJob.emitter.once('status', async (status) => {
      if (status === 'done') {
        newJob.emitter.emit('status', 'verifying');
        try {
          const report = await verifyMigration(source, target);
          newJob.result = report;
          broadcast(newJob.id, { type: 'result', ok: report.ok, report });
        } catch (err) {
          broadcast(newJob.id, { type: 'result', ok: false, error: `Verification failed: ${err.message}` });
        }
      } else if (status === 'failed' || status === 'cancelled' || status === 'timedout') {
        broadcast(newJob.id, { type: 'result', ok: false, status });
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to promote dry-run: ${err.message}` });
  }
});

/**
 * POST /migrations/:jobId/verify
 * Start comprehensive post-migration verification.
 * Response: {verificationId, status: 'pending', startTime}
 * Verification runs asynchronously after migration completes.
 */
router.post('/migrations/:jobId/verify', async (req, res) => {
  const { jobId } = req.params;

  try {
    const { getMigrationByJobId, createVerificationRecord } = await import('../lib/database.js');
    const migration = getMigrationByJobId(jobId);

    if (!migration) {
      return res.status(404).json({ ok: false, error: 'Migration not found' });
    }

    if (migration.status !== 'done') {
      return res.status(400).json({ ok: false, error: `Cannot verify migration with status "${migration.status}". Migration must be completed.` });
    }

    // Create verification record
    const verificationId = `ver_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    createVerificationRecord(verificationId, jobId, migration.source_database, migration.target_database);

    res.json({
      ok: true,
      verificationId,
      status: 'pending',
      startTime: new Date().toISOString(),
    });

    // Run verification asynchronously
    setImmediate(async () => {
      try {
        const { runFullVerification } = await import('../services/verificationRunner.js');
        const { updateVerificationResults, addVerificationDetail, getConnectionProfile } = await import('../lib/database.js');

        // Get source and target connections from migration
        let sourceConn = {
          host: migration.source_host,
          database: migration.source_database,
        };
        let targetConn = {
          host: migration.target_host,
          database: migration.target_database,
        };

        // If migration was from a profile, use profile credentials
        if (migration.profile_id) {
          const sourceProfile = getConnectionProfile(migration.profile_id, 'source');
          const targetProfile = getConnectionProfile(migration.profile_id, 'target');
          if (sourceProfile) sourceConn = sourceProfile;
          if (targetProfile) targetConn = targetProfile;
        }

        // Run verification
        const verificationResult = await runFullVerification(sourceConn, targetConn, migration.source_database, migration.target_database);

        // Update verification record
        updateVerificationResults(verificationId, verificationResult.results);

        // Store individual issues
        for (const issue of verificationResult.issues) {
          const detailId = `det_${Date.now()}_${Math.random().toString(36).substring(7)}`;
          addVerificationDetail(
            detailId,
            verificationId,
            issue.objectType,
            issue.objectName,
            issue.sourceValue,
            issue.targetValue,
            issue.status,
            issue.severity,
            issue.description
          );
        }

        // Broadcast completion
        broadcast(jobId, {
          type: 'verification',
          verificationId,
          status: verificationResult.ok ? 'completed' : 'failed',
          results: verificationResult.results,
          issuesCount: verificationResult.issues.length,
        });
      } catch (err) {
        const { updateVerificationResults } = await import('../lib/database.js');
        updateVerificationResults(verificationId, {
          status: 'failed',
          issuesFound: 1,
          severityHigh: 1,
          durationMs: 0,
        });
        broadcast(jobId, {
          type: 'verification',
          verificationId,
          status: 'failed',
          error: err.message,
        });
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to start verification: ${err.message}` });
  }
});

/**
 * GET /migrations/:jobId/verification-results
 * Fetch verification results with detailed issue information.
 * Response includes status, metrics, and detailed issues grouped by type.
 */
router.get('/migrations/:jobId/verification-results', async (req, res) => {
  const { jobId } = req.params;

  try {
    const { getMigrationByJobId, getVerificationRecord, getVerificationDetails } = await import('../lib/database.js');
    const migration = getMigrationByJobId(jobId);

    if (!migration) {
      return res.status(404).json({ ok: false, error: 'Migration not found' });
    }

    // Get most recent verification for this job
    // For now, we store verification_id as a simple lookup - in production, might need a more sophisticated query
    const verifications = require('better-sqlite3')(process.env.DATABASE_PATH || './data/app.db')
      .prepare('SELECT * FROM verification_results WHERE job_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(jobId);

    if (!verifications) {
      return res.status(404).json({ ok: false, error: 'No verification found for this migration' });
    }

    const verification = getVerificationRecord(verifications.id);
    const details = getVerificationDetails(verifications.id);

    // Group details by type
    const detailsByType = {};
    for (const detail of details) {
      if (!detailsByType[detail.object_type]) {
        detailsByType[detail.object_type] = [];
      }
      detailsByType[detail.object_type].push({
        objectName: detail.object_name,
        status: detail.status,
        severity: detail.severity,
        description: detail.description,
        sourceValue: detail.source_value,
        targetValue: detail.target_value,
      });
    }

    const progressPercent = verification.status === 'running'
      ? Math.floor((verification.tables_verified / Math.max(verification.total_tables, 1)) * 100)
      : 100;

    res.json({
      ok: true,
      verificationId: verification.id,
      status: verification.status,
      progress: progressPercent,
      sourceDb: verification.source_db,
      targetDb: verification.target_db,
      startTime: new Date(verification.started_at * 1000).toISOString(),
      completionTime: verification.completed_at ? new Date(verification.completed_at * 1000).toISOString() : null,
      durationMs: verification.verification_duration_ms,
      metrics: {
        tables: {
          total: verification.total_tables,
          verified: verification.tables_verified,
          matched: verification.tables_matched,
          missing: verification.tables_missing,
        },
        columns: {
          total: verification.total_columns,
          verified: verification.columns_verified,
          mismatched: verification.columns_mismatched,
        },
        indexes: {
          total: verification.total_indexes,
          verified: verification.indexes_verified,
          missing: verification.indexes_missing,
        },
        foreignKeys: {
          total: verification.total_fks,
          verified: verification.fks_verified,
          missing: verification.fks_missing,
        },
        rows: {
          sampled: verification.rows_sampled,
          matched: verification.rows_matched,
          mismatched: verification.rows_mismatched,
        },
      },
      issues: {
        total: verification.issues_found,
        bySeverity: {
          high: verification.severity_high,
          medium: verification.severity_medium,
          low: verification.severity_low,
        },
        byType: detailsByType,
      },
      summary: {
        tablesMatching: verification.tables_matched === verification.total_tables,
        columnsMatching: verification.columns_mismatched === 0,
        indexesMatching: verification.indexes_missing === 0,
        foreignKeysMatching: verification.fks_missing === 0,
        rowsMatching: verification.rows_mismatched === 0,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to fetch verification results: ${err.message}` });
  }
});

/**
 * POST /migrations/:jobId/export-verification
 * Export verification report in requested format (json or csv).
 * Request body: {format: 'json'|'csv'}
 */
router.post('/migrations/:jobId/export-verification', async (req, res) => {
  const { jobId } = req.params;
  const { format = 'json' } = req.body || {};

  if (!['json', 'csv'].includes(format)) {
    return res.status(400).json({ ok: false, error: 'Format must be "json" or "csv"' });
  }

  try {
    const { getMigrationByJobId, getVerificationRecord, getVerificationDetails } = await import('../lib/database.js');
    const db = require('better-sqlite3')(process.env.DATABASE_PATH || './data/app.db');

    const migration = getMigrationByJobId(jobId);
    if (!migration) {
      return res.status(404).json({ ok: false, error: 'Migration not found' });
    }

    // Get most recent verification
    const verifications = db.prepare('SELECT * FROM verification_results WHERE job_id = ? ORDER BY created_at DESC LIMIT 1').get(jobId);
    if (!verifications) {
      return res.status(404).json({ ok: false, error: 'No verification found' });
    }

    const verification = getVerificationRecord(verifications.id);
    const details = getVerificationDetails(verifications.id);

    if (format === 'json') {
      const report = {
        metadata: {
          verificationId: verification.id,
          jobId,
          timestamp: new Date().toISOString(),
          sourceDatabase: {
            host: migration.source_host,
            database: migration.source_database,
          },
          targetDatabase: {
            host: migration.target_host,
            database: migration.target_database,
          },
          migrationStartTime: migration.start_time,
          migrationEndTime: migration.end_time,
          verificationStartTime: new Date(verification.started_at * 1000).toISOString(),
          verificationEndTime: verification.completed_at ? new Date(verification.completed_at * 1000).toISOString() : null,
          verificationDurationMs: verification.verification_duration_ms,
        },
        results: {
          status: verification.status,
          tables: {
            total: verification.total_tables,
            verified: verification.tables_verified,
            matched: verification.tables_matched,
            missing: verification.tables_missing,
          },
          columns: {
            total: verification.total_columns,
            verified: verification.columns_verified,
            mismatched: verification.columns_mismatched,
          },
          indexes: {
            total: verification.total_indexes,
            verified: verification.indexes_verified,
            missing: verification.indexes_missing,
          },
          foreignKeys: {
            total: verification.total_fks,
            verified: verification.fks_verified,
            missing: verification.fks_missing,
          },
          rows: {
            sampled: verification.rows_sampled,
            matched: verification.rows_matched,
            mismatched: verification.rows_mismatched,
          },
        },
        issues: details.map(d => ({
          type: d.object_type,
          name: d.object_name,
          status: d.status,
          severity: d.severity,
          description: d.description,
          sourceValue: d.source_value,
          targetValue: d.target_value,
        })),
      };

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="verification_${jobId}.json"`);
      res.send(JSON.stringify(report, null, 2));
    } else if (format === 'csv') {
      // CSV format: headers + data rows
      let csv = 'Verification Report\n';
      csv += `Generated: ${new Date().toISOString()}\n`;
      csv += `Verification ID: ${verification.id}\n`;
      csv += `Job ID: ${jobId}\n`;
      csv += `Source: ${migration.source_host}/${migration.source_database}\n`;
      csv += `Target: ${migration.target_host}/${migration.target_database}\n`;
      csv += `Status: ${verification.status}\n`;
      csv += `Duration (ms): ${verification.verification_duration_ms}\n\n`;

      csv += 'Summary Metrics\n';
      csv += 'Category,Metric,Value\n';
      csv += `Tables,Total,${verification.total_tables}\n`;
      csv += `Tables,Verified,${verification.tables_verified}\n`;
      csv += `Tables,Matched,${verification.tables_matched}\n`;
      csv += `Tables,Missing,${verification.tables_missing}\n`;
      csv += `Columns,Total,${verification.total_columns}\n`;
      csv += `Columns,Verified,${verification.columns_verified}\n`;
      csv += `Columns,Mismatched,${verification.columns_mismatched}\n`;
      csv += `Indexes,Total,${verification.total_indexes}\n`;
      csv += `Indexes,Verified,${verification.indexes_verified}\n`;
      csv += `Indexes,Missing,${verification.indexes_missing}\n`;
      csv += `ForeignKeys,Total,${verification.total_fks}\n`;
      csv += `ForeignKeys,Verified,${verification.fks_verified}\n`;
      csv += `ForeignKeys,Missing,${verification.fks_missing}\n`;
      csv += `Rows,Sampled,${verification.rows_sampled}\n`;
      csv += `Rows,Matched,${verification.rows_matched}\n`;
      csv += `Rows,Mismatched,${verification.rows_mismatched}\n\n`;

      csv += 'Issues\n';
      csv += 'Type,Name,Status,Severity,Description,SourceValue,TargetValue\n';
      for (const detail of details) {
        csv += `"${detail.object_type}","${detail.object_name}","${detail.status}","${detail.severity}","${detail.description}","${detail.source_value}","${detail.target_value}"\n`;
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="verification_${jobId}.csv"`);
      res.send(csv);
    }
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to export verification: ${err.message}` });
  }
});

export default router;
