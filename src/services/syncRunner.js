/**
 * Sync Runner Service
 * Executes sync jobs triggered by scheduler or manual triggers.
 * Coordinates full and incremental sync operations.
 */

import { getDatabase } from '../lib/database.js';
import mysql from 'mysql2/promise';
import { getConnectionProfile } from '../routes/profiles.js';
import {
  queryDeltaRows,
  applyDeltaSync,
  updateSyncCursor,
  getLastSyncTimestamp,
  detectIncrementalSyncCapability
} from './incrementalSync.js';
import { detectAllConflicts, analyzeConflictStrategy } from './syncConflictDetector.js';
import { logEvent as auditLog } from './auditLog.js';

// In-memory job queue for sync operations (reuse migration queue pattern)
const syncJobQueue = [];
let currentSyncJob = null;

/**
 * Create a new sync job and add to queue.
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} triggeredBy - 'schedule' | 'manual' | 'test'
 * @returns {object} Job object { jobId, scheduleId, status, ... }
 */
export function createSyncJob(scheduleId, triggeredBy = 'schedule') {
  const db = getDatabase();
  const schedule = db.prepare('SELECT * FROM sync_schedules WHERE id = ?').get(scheduleId);

  if (!schedule) {
    throw new Error(`Sync schedule ${scheduleId} not found`);
  }

  if (!schedule.enabled) {
    throw new Error(`Sync schedule ${scheduleId} is disabled`);
  }

  // Generate job ID
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8);
  const jobId = `sync_${timestamp}_${random}`;

  // Create sync job record in DB
  const result = db.prepare(`
    INSERT INTO sync_jobs (schedule_id, job_id, status)
    VALUES (?, ?, 'pending')
  `).run(scheduleId, jobId);

  const job = {
    id: result.lastInsertRowid,
    jobId,
    scheduleId,
    status: 'pending',
    triggeredBy,
    rowsSynced: 0,
    rowsFailed: 0,
    rowsSkipped: 0,
    createdAt: new Date().toISOString()
  };

  console.log(`Created sync job: ${jobId} (schedule=${scheduleId}, triggered_by=${triggeredBy})`);
  return job;
}

/**
 * Add a sync job to the queue.
 * Queues job and processes next if no job running.
 * @param {object} job - Job object from createSyncJob
 */
export function enqueueSyncJob(job) {
  syncJobQueue.push(job);
  console.log(`Enqueued sync job: ${job.jobId} (queue length=${syncJobQueue.length})`);
  processNextSyncJob();
}

/**
 * Process the next sync job in queue.
 * Enforces 1 concurrent job across all profiles.
 */
async function processNextSyncJob() {
  if (currentSyncJob || syncJobQueue.length === 0) {
    return; // Already running or nothing to process
  }

  currentSyncJob = syncJobQueue.shift();
  console.log(`Starting sync job: ${currentSyncJob.jobId}`);

  try {
    currentSyncJob.status = 'running';
    await runSyncInternal(currentSyncJob);
    if (currentSyncJob.status !== 'failed') currentSyncJob.status = 'done';
  } catch (error) {
    console.error(`Sync job ${currentSyncJob.jobId} failed:`, error.message);
    currentSyncJob.status = 'failed';
    currentSyncJob.error = error.message;
  } finally {
    // Persist job to database
    updateSyncJobStatus(currentSyncJob);
    currentSyncJob = null;
    // Process next job if any
    setImmediate(() => processNextSyncJob());
  }
}

/**
 * Run a sync job internally.
 * Coordinates preflight, full/incremental sync, verification.
 * 
 * @param {object} job - Job object
 */
async function runSyncInternal(job) {
  const db = getDatabase();
  const schedule = db.prepare('SELECT * FROM sync_schedules WHERE id = ?').get(job.scheduleId);
  const sourceProfile = getConnectionProfile(schedule.profile_id, 'source');
  const targetProfile = getConnectionProfile(schedule.profile_id, 'target');

  if (!sourceProfile || !targetProfile) {
    throw new Error(`Profile ${schedule.profile_id} not found or missing target connection`);
  }

  const sourceConn = await mysql.createConnection({ ...sourceProfile, connectTimeout: 8000 });
  const targetConn = await mysql.createConnection({ ...targetProfile, connectTimeout: 8000 });

  try {
    console.log(`Starting ${schedule.sync_type} sync for schedule ${schedule.id} (profile=${schedule.profile_id})`);

    if (schedule.sync_type === 'full') {
      // Full sync: use mysqldump → mysql pipeline (reuse migration logic)
      await runFullSync(job, schedule, { source: sourceProfile, target: targetProfile }, sourceConn, targetConn);
    } else if (schedule.sync_type === 'incremental') {
      // Incremental sync: query delta rows, apply to target
      await runIncrementalSync(job, schedule, { source: sourceProfile, target: targetProfile }, sourceConn, targetConn);
    }

    console.log(`Sync job ${job.jobId} completed: ${job.rowsSynced} rows synced, ${job.rowsFailed} failed, ${job.rowsSkipped} skipped`);
  } finally {
    // Cleanup connections
    try { await sourceConn.end(); } catch (e) {}
    try { await targetConn.end(); } catch (e) {}
  }
}

/**
 * Execute a full sync (all data from Source to Target).
 * Reuses mysqldump → mysql pipeline from migration logic.
 * 
 * @param {object} job - Sync job
 * @param {object} schedule - Sync schedule
 * @param {object} profile - Connection profile
 * @param {object} sourceConn - Source connection
 * @param {object} targetConn - Target connection
 */
async function runFullSync() {
  throw new Error('Full sync is not implemented; no data was copied');
}

/**
 * Execute an incremental sync (new/modified rows since last sync).
 * 
 * @param {object} job - Sync job
 * @param {object} schedule - Sync schedule
 * @param {object} profile - Connection profile
 * @param {object} sourceConn - Source connection
 * @param {object} targetConn - Target connection
 */
async function runIncrementalSync(job, schedule, profile, sourceConn, targetConn) {
  const sourceDb = profile.source.database;
  const targetDb = profile.target.database;

  // Get last sync timestamp
  const lastSyncTime = getLastSyncTimestamp(schedule.id);
  
  if (!lastSyncTime) {
    console.warn(`No prior sync found for schedule ${schedule.id}; cannot run incremental sync (need full sync first)`);
    job.status = 'failed';
    job.error = 'No prior sync timestamp; run full sync first';
    return;
  }

  try {
    // Query delta rows from source
    console.log(`Querying delta rows from ${sourceDb} since ${lastSyncTime}`);
    const deltaMap = await queryDeltaRows(sourceConn, profile.source, lastSyncTime, []);

    if (deltaMap.size === 0) {
      console.log(`No delta rows found for schedule ${schedule.id}`);
      job.rowsSynced = 0;
      return;
    }

    // Apply delta to target
    console.log(`Applying ${deltaMap.size} table(s) to ${targetDb}`);
    const stats = await applyDeltaSync(targetConn, profile.target, deltaMap, job.jobId);

    job.rowsSynced = stats.rowsSynced;
    job.rowsFailed = stats.rowsFailed;
    job.rowsSkipped = stats.rowsSkipped;
    if (stats.rowsFailed > 0) {
      job.status = 'failed';
      job.error = `${stats.rowsFailed} row(s) failed to sync`;
      return;
    }

    // Update sync cursor for next run
    const now = new Date().toISOString();
    updateSyncCursor(schedule.id, now, 'incremental');

    console.log(`Incremental sync completed: ${stats.rowsSynced} synced, ${stats.rowsFailed} failed`);
  } catch (error) {
    console.error(`Incremental sync failed:`, error.message);
    throw error;
  }
}

/**
 * Update sync job status and stats in database.
 * @param {object} job - Job object
 */
function updateSyncJobStatus(job) {
  const db = getDatabase();
  
  db.prepare(`
    UPDATE sync_jobs
    SET status = ?, rows_synced = ?, rows_failed = ?, rows_skipped = ?, ended_at = CURRENT_TIMESTAMP, error_message = ?
    WHERE job_id = ?
  `).run(
    job.status,
    job.rowsSynced || 0,
    job.rowsFailed || 0,
    job.rowsSkipped || 0,
    job.error || null,
    job.jobId
  );
}

/**
 * Trigger a sync from external source (API call, manual trigger).
 * Creates and queues a new sync job.
 * 
 * @param {number} scheduleId - Sync schedule ID to run
 * @returns {object} Job object with jobId
 */
export async function runSync(scheduleId) {
  try {
    const job = createSyncJob(scheduleId, 'schedule');
    enqueueSyncJob(job);
    return job;
  } catch (error) {
    console.error(`Failed to run sync for schedule ${scheduleId}:`, error.message);
    throw error;
  }
}

/**
 * Get current sync job status.
 * @returns {object|null} Current job or null
 */
export function getCurrentSyncJob() {
  return currentSyncJob;
}

/**
 * Get sync queue length.
 * @returns {number}
 */
export function getSyncQueueLength() {
  return syncJobQueue.length;
}

/**
 * Cancel a running sync job.
 * @param {string} jobId - Job ID to cancel
 */
export function cancelSyncJob(jobId) {
  const db = getDatabase();
  
  // Update DB status
  db.prepare("UPDATE sync_jobs SET status = 'cancelled' WHERE job_id = ?").run(jobId);
  
  // If it's the current job, mark for cancellation
  if (currentSyncJob && currentSyncJob.jobId === jobId) {
    currentSyncJob.cancelled = true;
    console.log(`Sync job ${jobId} marked for cancellation`);
  }
  
  console.log(`Cancelled sync job: ${jobId}`);
}

/**
 * Get sync job by ID from database.
 * @param {string} jobId - Job ID
 * @returns {object|null} Job record
 */
export function getSyncJobByJobId(jobId) {
  const db = getDatabase();
  return db.prepare('SELECT * FROM sync_jobs WHERE job_id = ?').get(jobId);
}


