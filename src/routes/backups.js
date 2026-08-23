import express from 'express';
import cron from 'node-cron';
import path from 'path';
import fs from 'fs';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import { getDatabase, recordDownloadEvent, getBackupMetadata, getBackupDownloadHistory } from '../lib/database.js';
import { validateBackupPath, canDownloadBackup, parseRangeHeader, calculateCompressionMetrics } from '../lib/backupSecurity.js';
import { applyRetention, runBackup, createDecryptTransform, verifyBackupChecksum } from '../services/backupRunner.js';
import { reloadSchedules } from '../services/scheduler.js';
import { getConnectionProfile } from './profiles.js';
import { config } from '../lib/config.js';
import { logEvent } from '../services/auditLog.js';
import { setAuditContext } from '../lib/auditMiddleware.js';

const router = express.Router();
const schedulesQuery = `SELECT s.id, s.name, s.profile_id AS profileId, p.name AS profileName, s.cron_expression AS cronExpression,
  s.retention_days AS retentionDays, s.enabled, s.created_at AS createdAt, s.updated_at AS updatedAt
  FROM backup_schedules s JOIN connection_profiles p ON p.id = s.profile_id ORDER BY s.name`;

router.get('/backup-schedules', (_req, res) => res.json({ ok: true, schedules: getDatabase().prepare(schedulesQuery).all() }));

router.post('/backup-schedules', (req, res) => {
  const schedule = sanitizeSchedule(req.body);
  if (!schedule) return res.status(400).json({ ok: false, error: 'A name, profile, valid cron expression, and retention period are required' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(schedule.profileId);
  if (!profile) return res.status(400).json({ ok: false, error: 'Selected profile does not exist' });
  const result = getDatabase().prepare(`INSERT INTO backup_schedules (profile_id, name, cron_expression, retention_days, enabled)
    VALUES (@profileId, @name, @cronExpression, @retentionDays, @enabled)`).run(schedule);
  reloadSchedules();
  const saved = getDatabase().prepare(`SELECT s.id, s.name, s.profile_id AS profileId, p.name AS profileName, s.cron_expression AS cronExpression,
    s.retention_days AS retentionDays, s.enabled, s.created_at AS createdAt, s.updated_at AS updatedAt
    FROM backup_schedules s JOIN connection_profiles p ON p.id = s.profile_id WHERE s.id = ?`).get(result.lastInsertRowid);
  res.status(201).json({ ok: true, schedule: saved });
});

router.delete('/backup-schedules/:id', (req, res) => {
  const result = getDatabase().prepare('DELETE FROM backup_schedules WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  reloadSchedules();
  res.json({ ok: true });
});

router.patch('/backup-schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = getDatabase().prepare('SELECT * FROM backup_schedules WHERE id = ?').get(id);
  if (!current) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  const schedule = sanitizeSchedule({ ...current, ...req.body, profileId: req.body.profileId ?? current.profile_id, cronExpression: req.body.cronExpression ?? current.cron_expression, retentionDays: req.body.retentionDays ?? current.retention_days });
  if (!schedule) return res.status(400).json({ ok: false, error: 'A name, profile, valid cron expression, and retention period are required' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(schedule.profileId);
  if (!profile) return res.status(400).json({ ok: false, error: 'Selected profile does not exist' });
  getDatabase().prepare(`UPDATE backup_schedules SET profile_id = @profileId, name = @name, cron_expression = @cronExpression,
    retention_days = @retentionDays, enabled = @enabled, updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ ...schedule, id });
  reloadSchedules();
  res.json({ ok: true });
});

router.post('/backup-schedules/:id/run', async (req, res) => {
  const scheduleId = Number(req.params.id);
  const schedule = getDatabase().prepare('SELECT id, profile_id FROM backup_schedules WHERE id = ?').get(scheduleId);
  if (!schedule) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  try {
    const run = await runBackup(schedule.profile_id, schedule.id);
    applyRetention();
    setAuditContext(req, 'backup_created', 'backup', run.id.toString(), 'Backup created', {
      scheduleId,
      profileId: schedule.profile_id,
      status: run.status,
    });
    res.json({ ok: true, run });
  } catch (error) { 
    res.status(500).json({ ok: false, error: error.message }); 
  }
});

router.get('/backup-runs', (_req, res) => {
  const runs = getDatabase().prepare(`SELECT r.id, r.schedule_id AS scheduleId, r.profile_id AS profileId, p.name AS profileName, r.status,
    r.file_path AS filePath, r.size_bytes AS sizeBytes, r.started_at AS startedAt, r.finished_at AS finishedAt, r.log_text AS logText
    FROM backup_runs r JOIN connection_profiles p ON p.id = r.profile_id ORDER BY r.id DESC LIMIT 100`).all();
  res.json({ ok: true, runs });
});

function sanitizeSchedule(input = {}) {
  const name = String(input.name || '').trim();
  const profileId = Number(input.profileId);
  const cronExpression = String(input.cronExpression || '').trim();
  const retentionDays = Number(input.retentionDays);
  if (!name || name.length > 120 || !Number.isInteger(profileId) || !cron.validate(cronExpression) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) return null;
  return { name, profileId, cronExpression, retentionDays, enabled: input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1 };
}

/**
 * GET /backups/:id/download
 * Stream backup file with authentication, path traversal protection, and range request support
 */
router.get('/backups/:id/download', async (req, res) => {
  try {
    // 1. AUTHENTICATE: User must be logged in
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const userId = req.session.userId;
    const userRole = req.session.userRole || 'operator';
    const backupIdParam = req.params.id;

    // 2. VALIDATE ID & RESOLVE PATH
    const validation = validateBackupPath(backupIdParam);
    if (!validation.valid) {
      recordDownloadEvent(null, userId, 0, 404, validation.error, req.get('User-Agent'), req.ip);
      return res.status(404).json({ ok: false, error: 'Backup not found' });
    }

    const backupId = validation.backupId;
    const filePath = validation.filePath;

    // 3. ACCESS CONTROL: Verify user can download this backup
    if (!canDownloadBackup(backupId, userId, userRole)) {
      recordDownloadEvent(backupId, userId, 0, 403, 'Access denied', req.get('User-Agent'), req.ip);
      return res.status(403).json({ ok: false, error: 'Access denied' });
    }

    // 4. GET FILE INFO
    const stats = fs.statSync(filePath);
    const fileSize = stats.size;

    // 5. HANDLE RANGE REQUESTS
    const rangeHeader = req.get('Range');
    let statusCode = 200;
    let contentLength = fileSize;
    let streamStart = 0;
    let streamEnd = fileSize - 1;

    if (rangeHeader) {
      const rangeData = parseRangeHeader(rangeHeader, fileSize);
      if (rangeData.valid) {
        statusCode = 206;
        streamStart = rangeData.range.start;
        streamEnd = rangeData.range.end;
        contentLength = streamEnd - streamStart + 1;
        res.setHeader('Content-Range', `bytes ${streamStart}-${streamEnd}/${fileSize}`);
      } else {
        // Invalid range request
        recordDownloadEvent(backupId, userId, 0, 416, rangeData.error, req.get('User-Agent'), req.ip);
        return res.status(416).json({ ok: false, error: 'Range not satisfiable' });
      }
    }

    // 6. SET RESPONSE HEADERS
    res.status(statusCode);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', contentLength);
    res.setHeader('Content-Disposition', `attachment; filename="backup_${backupId}.sql.gz"`);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    // 7. STREAM FILE
    const stream = fs.createReadStream(filePath, { start: streamStart, end: streamEnd });

    stream.on('end', () => {
      recordDownloadEvent(backupId, userId, contentLength, statusCode, null, req.get('User-Agent'), req.ip);
    });

    stream.on('error', (err) => {
      recordDownloadEvent(backupId, userId, 0, 500, err.message, req.get('User-Agent'), req.ip);
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: 'Failed to read backup file' });
      }
    });

    stream.pipe(res);
  } catch (error) {
    console.error('Download endpoint error:', error);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

/**
 * GET /backups/:id/metadata
 * Return backup metadata (size, dates, compression ratio)
 */
router.get('/backups/:id/metadata', (req, res) => {
  try {
    // Authenticate
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const userId = req.session.userId;
    const userRole = req.session.userRole || 'operator';
    const backupIdParam = req.params.id;

    // Validate path
    const validation = validateBackupPath(backupIdParam);
    if (!validation.valid) {
      return res.status(404).json({ ok: false, error: 'Backup not found' });
    }

    const backupId = validation.backupId;

    // Check access
    if (!canDownloadBackup(backupId, userId, userRole)) {
      return res.status(403).json({ ok: false, error: 'Access denied' });
    }

    // Get metadata
    const backup = getBackupMetadata(backupId);
    if (!backup) {
      return res.status(404).json({ ok: false, error: 'Backup not found' });
    }

    // Calculate compression metrics
    const compression = calculateCompressionMetrics(backup.sizeBytes || 0, backup);

    const metadata = {
      id: backup.id,
      profileName: backup.profileName,
      sourceHost: backup.sourceHost,
      sourceDatabase: backup.sourceDatabase,
      status: backup.status,
      fileSize: backup.sizeBytes,
      createdAt: backup.startedAt,
      finishedAt: backup.finishedAt,
      compressedSize: compression.compressedSize,
      estimatedUncompressed: compression.estimatedUncompressed,
      compressionRatio: compression.compressionRatio,
      downloadable: backup.status === 'completed'
    };

    res.json({ ok: true, metadata });
  } catch (error) {
    console.error('Metadata endpoint error:', error);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

/**
 * GET /backups/:id/download-history
 * Return download history and audit trail
 */
router.get('/backups/:id/download-history', (req, res) => {
  try {
    // Authenticate
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const userId = req.session.userId;
    const userRole = req.session.userRole || 'operator';
    const backupIdParam = req.params.id;

    // Validate path
    const validation = validateBackupPath(backupIdParam);
    if (!validation.valid) {
      return res.status(404).json({ ok: false, error: 'Backup not found' });
    }

    const backupId = validation.backupId;

    // Check access - only admin or backup owner can view history
    if (userRole !== 'admin' && !canDownloadBackup(backupId, userId, userRole)) {
      return res.status(403).json({ ok: false, error: 'Access denied' });
    }

    // Get history
    const history = getBackupDownloadHistory(backupId);

    res.json({ ok: true, history, count: history.length });
  } catch (error) {
    console.error('Download history endpoint error:', error);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

export default router;
