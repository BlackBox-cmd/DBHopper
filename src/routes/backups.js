import express from 'express';
import cron from 'node-cron';
import path from 'path';
import fs from 'fs';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import { getDatabase, recordDownloadEvent, getBackupMetadata, getBackupDownloadHistory, createBackupDestination, getBackupDestinations, getBackupDestination, setBackupScheduleDestination, getBackupScheduleDestinations } from '../lib/database.js';
import { encrypt } from '../lib/security.js';
import { validateBackupPath, canDownloadBackup, parseRangeHeader, calculateCompressionMetrics } from '../lib/backupSecurity.js';
import { applyRetention, runBackup, createDecryptTransform, verifyBackupChecksum } from '../services/backupRunner.js';
import { reloadSchedules } from '../services/scheduler.js';
import { getConnectionProfile, canAccessProfile } from './profiles.js';
import { config } from '../lib/config.js';
import { logEvent } from '../services/auditLog.js';
import { setAuditContext } from '../lib/auditMiddleware.js';
import { restoreBackup } from '../services/restoreRunner.js';

const router = express.Router();
router.use((req, res, next) => req.session?.user ? next() : res.status(401).json({ ok: false, error: 'Authentication required' }));
const schedulesQuery = `SELECT s.id, s.name, s.profile_id AS profileId, p.name AS profileName, s.cron_expression AS cronExpression,
  s.retention_days AS retentionDays, s.enabled, s.created_at AS createdAt, s.updated_at AS updatedAt
  FROM backup_schedules s JOIN connection_profiles p ON p.id = s.profile_id ORDER BY s.name`;

router.get('/backup-destinations', (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ ok: false, error: 'Authentication required' });
  const destinations = getBackupDestinations().map(({ encrypted_credentials, configuration, ...destination }) => ({ ...destination, configuration }));
  if (user.role === 'admin') return res.json({ ok: true, destinations });
  const visibleIds = new Set(
    getDatabase().prepare(`
      SELECT DISTINCT d.id FROM backup_destinations d
      JOIN backup_run_destinations rd ON rd.destination_id = d.id
      JOIN backup_runs r ON r.id = rd.backup_id
      JOIN connection_profiles p ON p.id = r.profile_id
      WHERE p.created_by_user_id = ?
    `).all(user.id).map(row => row.id)
  );
  res.json({ ok: true, destinations: destinations.filter(d => visibleIds.has(d.id)) });
});

router.post('/backup-destinations', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const type = req.body?.type;
  const configuration = req.body?.configuration;
  const credentials = req.body?.credentials;
  if (!name || name.length > 120 || !['local', 's3'].includes(type) || !configuration || (type === 's3' && (!credentials?.accessKeyId || !credentials?.secretAccessKey))) {
    return res.status(400).json({ ok: false, error: 'A name, supported type, configuration, and valid credentials are required' });
  }
  try {
    const destination = createBackupDestination(name, type, configuration, credentials ? encrypt(JSON.stringify(credentials)) : null);
    res.status(201).json({ ok: true, destination: { id: destination.id, name: destination.name, type: destination.type, configuration: destination.configuration, enabled: destination.enabled } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message.includes('UNIQUE') ? 'A destination with that name already exists' : 'Could not create backup destination' });
  }
});

router.delete('/backup-destinations/:id', (req, res) => {
  const result = getDatabase().prepare('DELETE FROM backup_destinations WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Backup destination not found' });
  res.json({ ok: true });
});

router.put('/backup-schedules/:scheduleId/destinations/:destinationId', (req, res) => {
  const scheduleId = Number(req.params.scheduleId);
  const destinationId = Number(req.params.destinationId);
  const schedule = getDatabase().prepare('SELECT id, profile_id FROM backup_schedules WHERE id = ?').get(scheduleId);
  if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  if (!getBackupDestination(destinationId)) return res.status(404).json({ ok: false, error: 'Backup destination not found' });
  setBackupScheduleDestination(scheduleId, destinationId, req.body?.required !== false);
  res.json({ ok: true, destinations: getBackupScheduleDestinations(scheduleId) });
});

router.get('/backup-schedules/:id/destinations', (req, res) => {
  const schedule = getDatabase().prepare('SELECT profile_id FROM backup_schedules WHERE id = ?').get(Number(req.params.id));
  if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  res.json({ ok: true, destinations: getBackupScheduleDestinations(Number(req.params.id)) });
});

router.get('/backup-schedules', (req, res) => {
  const db = getDatabase();
  const schedules = req.session.user.role === 'admin'
    ? db.prepare(schedulesQuery).all()
    : db.prepare(`${schedulesQuery.replace(' ORDER BY s.name', ' WHERE p.created_by_user_id = ? ORDER BY s.name')}`).all(req.session.user.id);
  res.json({ ok: true, schedules });
});

router.post('/backup-schedules', (req, res) => {
  const schedule = sanitizeSchedule(req.body);
  if (!schedule) return res.status(400).json({ ok: false, error: 'A name, profile, valid cron expression, and retention period are required' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(schedule.profileId);
  if (!profile || !canAccessProfile(req.session.user, schedule.profileId)) return res.status(404).json({ ok: false, error: 'Profile not found' });
  const result = getDatabase().prepare(`INSERT INTO backup_schedules (profile_id, name, cron_expression, retention_days, enabled)
    VALUES (@profileId, @name, @cronExpression, @retentionDays, @enabled)`).run(schedule);
  reloadSchedules();
  const saved = getDatabase().prepare(`SELECT s.id, s.name, s.profile_id AS profileId, p.name AS profileName, s.cron_expression AS cronExpression,
    s.retention_days AS retentionDays, s.enabled, s.created_at AS createdAt, s.updated_at AS updatedAt
    FROM backup_schedules s JOIN connection_profiles p ON p.id = s.profile_id WHERE s.id = ?`).get(result.lastInsertRowid);
  res.status(201).json({ ok: true, schedule: saved });
});

router.delete('/backup-schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const schedule = getDatabase().prepare('SELECT profile_id FROM backup_schedules WHERE id = ?').get(id);
  if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  const result = getDatabase().prepare('DELETE FROM backup_schedules WHERE id = ?').run(id);
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  reloadSchedules();
  res.json({ ok: true });
});

router.patch('/backup-schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = getDatabase().prepare('SELECT * FROM backup_schedules WHERE id = ?').get(id);
  if (!current || !canAccessProfile(req.session.user, current.profile_id)) return res.status(404).json({ ok: false, error: 'Schedule not found' });
  const schedule = sanitizeSchedule({ ...current, ...req.body, profileId: req.body.profileId ?? current.profile_id, cronExpression: req.body.cronExpression ?? current.cron_expression, retentionDays: req.body.retentionDays ?? current.retention_days });
  if (!schedule) return res.status(400).json({ ok: false, error: 'A name, profile, valid cron expression, and retention period are required' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(schedule.profileId);
  if (!profile || !canAccessProfile(req.session.user, schedule.profileId)) return res.status(404).json({ ok: false, error: 'Profile not found' });
  getDatabase().prepare(`UPDATE backup_schedules SET profile_id = @profileId, name = @name, cron_expression = @cronExpression,
    retention_days = @retentionDays, enabled = @enabled, updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ ...schedule, id });
  reloadSchedules();
  res.json({ ok: true });
});

router.post('/backup-schedules/:id/run', async (req, res) => {
  const scheduleId = Number(req.params.id);
  const schedule = getDatabase().prepare('SELECT id, profile_id FROM backup_schedules WHERE id = ?').get(scheduleId);
  if (!schedule || !canAccessProfile(req.session.user, schedule.profile_id)) return res.status(404).json({ ok: false, error: 'Schedule not found' });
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

router.post('/backups/:id/restore', async (req, res) => {
  const backupId = Number(req.params.id);
  const targetProfileId = Number(req.body?.targetProfileId);
  if (!Number.isInteger(backupId) || !Number.isInteger(targetProfileId)) return res.status(400).json({ ok: false, error: 'A valid backup ID and target profile are required' });
  const backup = getDatabase().prepare('SELECT profile_id, status FROM backup_runs WHERE id = ?').get(backupId);
  if (!backup || backup.status !== 'completed' || !canAccessProfile(req.session.user, backup.profile_id) || !canAccessProfile(req.session.user, targetProfileId)) {
    return res.status(404).json({ ok: false, error: 'Backup or target profile not found' });
  }
  try {
    const restore = await restoreBackup(backupId, targetProfileId, {
      confirmTarget: req.body?.confirmTarget === true,
      requireChecksum: req.body?.requireChecksum !== false,
      timeoutMinutes: req.body?.timeoutMinutes,
    });
    setAuditContext(req, 'backup_restored', 'backup', backupId.toString(), 'Backup restored', { targetProfileId, restoreId: restore.id });
    res.json({ ok: true, restore });
  } catch (error) {
    res.status(409).json({ ok: false, error: error.message });
  }
});

router.get('/backups/:id/restore-history', (req, res) => {
  const backupId = Number(req.params.id);
  const backup = getDatabase().prepare('SELECT id FROM backup_runs WHERE id = ?').get(backupId);
  if (!backup) return res.status(404).json({ ok: false, error: 'Backup not found' });
  const history = getDatabase().prepare('SELECT * FROM restore_runs WHERE backup_id = ? ORDER BY id DESC').all(backupId);
  res.json({ ok: true, history });
});

router.get('/backup-monitoring', (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ ok: false, error: 'Authentication required' });
  const db = getDatabase();
  const baseFilter = user.role === 'admin' ? '' : ' WHERE p.created_by_user_id = ?';
  const backupParams = user.role === 'admin' ? [] : [user.id];
  const backupRuns = db.prepare(`
    SELECT r.id, r.status, r.started_at AS startedAt, r.finished_at AS finishedAt, r.size_bytes AS sizeBytes
    FROM backup_runs r JOIN connection_profiles p ON p.id = r.profile_id
    ${baseFilter} ORDER BY r.id DESC LIMIT 50
  `).all(...backupParams);
  const destinationRuns = db.prepare(`
    SELECT rd.id, rd.backup_id AS backupId, rd.status, rd.object_path AS objectPath,
      rd.error_message AS errorMessage, rd.completed_at AS completedAt,
      d.name AS destinationName, d.type AS destinationType
    FROM backup_run_destinations rd
    JOIN backup_destinations d ON d.id = rd.destination_id
    JOIN backup_runs r ON r.id = rd.backup_id
    JOIN connection_profiles p ON p.id = r.profile_id
    ${baseFilter} ORDER BY rd.id DESC LIMIT 100
  `).all(...backupParams);
  const restoreParams = user.role === 'admin' ? [] : [user.id];
  const restoreRuns = db.prepare(`
    SELECT id, backup_id AS backupId, target_profile_id AS targetProfileId, status,
      checksum_valid AS checksumValid, started_at AS startedAt, finished_at AS finishedAt,
      error_message AS errorMessage
    FROM restore_runs
    ${baseFilter ? 'WHERE target_profile_id IN (SELECT id FROM connection_profiles WHERE created_by_user_id = ?)' : ''}
    ORDER BY id DESC LIMIT 50
  `).all(...restoreParams);
  res.json({ ok: true, backupRuns, destinationRuns, restoreRuns });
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

    const userId = req.session.user.id;
    const userRole = req.session.user.role;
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

    const userId = req.session.user.id;
    const userRole = req.session.user.role;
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

    const userId = req.session.user.id;
    const userRole = req.session.user.role;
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
