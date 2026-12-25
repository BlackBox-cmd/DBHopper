import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { pipeline } from 'stream/promises';
import { createGzip, createGunzip } from 'zlib';
import crypto from 'crypto';
import { getDatabase, getBackupScheduleDestinations, recordBackupDestinationRun } from '../lib/database.js';
import { writeBackupToDestination } from './backupDestinations.js';
import { config } from '../lib/config.js';
import { getConnectionProfile } from '../routes/profiles.js';

const runningProfiles = new Set();
const runningBackups = new Set();

// Initialize backup encryption key if configured
let backupEncryptionKey = null;
if (config.backupEncryptionKey) {
  backupEncryptionKey = crypto.createHash('sha256').update(config.backupEncryptionKey).digest();
}

/**
 * Create encryption transform for backup pipeline
 */
function createEncryptTransform() {
  if (!backupEncryptionKey) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupEncryptionKey, iv);
  return { cipher, iv, getAuthTag: () => cipher.getAuthTag() };
}

/**
 * Save backup metadata (IV, auth tag) for later decryption
 */
function saveBackupMetadata(outputPath, iv, authTag) {
  const metaPath = `${outputPath}.meta.json`;
  fs.writeFileSync(metaPath, JSON.stringify({ encrypted: true, iv: iv.toString('base64'), authTag: authTag.toString('base64') }), { mode: 0o600 });
}

/**
 * Load backup metadata for decryption
 */
function loadBackupMetadata(outputPath) {
  const metaPath = `${outputPath}.meta.json`;
  if (!fs.existsSync(metaPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  return { iv: Buffer.from(meta.iv, 'base64'), authTag: Buffer.from(meta.authTag, 'base64') };
}

export async function runBackup(profileId, scheduleId = null) {
  if (runningProfiles.has(profileId)) throw new Error('A backup for this profile is already running');
  if (runningBackups.size >= config.maxConcurrentBackups) throw new Error('Maximum concurrent backups reached');
  const profile = getConnectionProfile(profileId);
  if (!profile) throw new Error('Profile not found');
  runningProfiles.add(profileId);
  const backupToken = crypto.randomBytes(16).toString('hex');
  runningBackups.add(backupToken);
  const db = getDatabase();
  const run = db.prepare('INSERT INTO backup_runs (schedule_id, profile_id, status) VALUES (?, ?, ?)').run(scheduleId, profileId, 'running');
  const runId = Number(run.lastInsertRowid);
  const lines = [`Starting backup for ${profile.host}/${profile.database}`];
  const appendLog = (line) => lines.push(line);
  const filename = `${safeName(profile.database)}-${timestamp()}.sql.gz`;
  const outputPath = path.join(config.backupDirectory, filename);
  const optionPath = path.join(config.backupDirectory, `.mysql-${crypto.randomBytes(16).toString('hex')}.cnf`);

  try {
    fs.writeFileSync(optionPath, mysqlOptions(profile), { mode: 0o600, flag: 'wx' });
    const process = spawn('mysqldump', [
      `--defaults-extra-file=${optionPath}`, '--single-transaction', '--routines', '--triggers', '--events', '--skip-lock-tables', profile.database,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    process.stderr.on('data', (chunk) => appendLog(chunk.toString().trim()));
    const output = fs.createWriteStream(outputPath, { mode: 0o600 });
    
    // Build pipeline: mysqldump -> gzip -> [encrypt] -> file
    const pipeline_streams = [process.stdout, createGzip()];
    let encrypt_meta = null;
    if (backupEncryptionKey) {
      encrypt_meta = createEncryptTransform();
      pipeline_streams.push(encrypt_meta.cipher);
    }
    pipeline_streams.push(output);
    
    const exitCode = await Promise.all([
      pipeline(...pipeline_streams),
      new Promise((resolve, reject) => { process.once('error', reject); process.once('close', resolve); }),
    ]).then(([, code]) => code);
    
    if (exitCode !== 0) throw new Error(`mysqldump exited with code ${exitCode}`);
    
    // Save encryption metadata if needed
    if (encrypt_meta) {
      saveBackupMetadata(outputPath, encrypt_meta.iv, encrypt_meta.getAuthTag());
      appendLog('Backup encrypted with AES-256-GCM');
    }
    
    const size = fs.statSync(outputPath).size;
    appendLog(`Backup completed: ${filename} (${size} bytes)${backupEncryptionKey ? ' [encrypted]' : ''}`);

    const destinations = scheduleId ? getBackupScheduleDestinations(scheduleId) : [];
    let requiredDestinationFailed = false;
    for (const destination of destinations) {
      try {
        const uploaded = await writeBackupToDestination(outputPath, destination);
        recordBackupDestinationRun(runId, destination.id, 'completed', uploaded.objectPath);
        appendLog(`Backup copied to ${destination.name}: ${uploaded.objectPath}`);
      } catch (destinationError) {
        recordBackupDestinationRun(runId, destination.id, 'failed', null, destinationError.message);
        appendLog(`Backup destination ${destination.name} failed: ${destinationError.message}`);
        if (destination.required) requiredDestinationFailed = true;
      }
    }
    if (requiredDestinationFailed) throw new Error('One or more required backup destinations failed');
    
    // Generate checksum after backup completes
    try {
      const checksum = await generateBackupChecksum(outputPath);
      appendLog(`Checksum (SHA256): ${checksum}`);
    } catch (checksumError) {
      appendLog(`Warning: Failed to generate checksum: ${checksumError.message}`);
    }
    
    db.prepare("UPDATE backup_runs SET status = 'completed', file_path = ?, size_bytes = ?, finished_at = CURRENT_TIMESTAMP, log_text = ? WHERE id = ?")
      .run(filename, size, lines.join('\n'), runId);
    return { id: runId, status: 'completed', filePath: filename, sizeBytes: size, logText: lines.join('\n') };
  } catch (error) {
    appendLog(`Backup failed: ${error.message}`);
    fs.rmSync(outputPath, { force: true });
    fs.rmSync(`${outputPath}.meta.json`, { force: true });
    fs.rmSync(`${outputPath}.sha256`, { force: true });
    db.prepare("UPDATE backup_runs SET status = 'failed', finished_at = CURRENT_TIMESTAMP, log_text = ? WHERE id = ?").run(lines.join('\n'), runId);
    throw error;
  } finally {
    fs.rmSync(optionPath, { force: true });
    runningProfiles.delete(profileId);
    runningBackups.delete(backupToken);
  }
}

export function applyRetention() {
  const db = getDatabase();
  for (const schedule of db.prepare('SELECT id, retention_days FROM backup_schedules').all()) {
    const cutoff = new Date(Date.now() - schedule.retention_days * 86_400_000).toISOString();
    const expired = db.prepare("SELECT id, file_path FROM backup_runs WHERE schedule_id = ? AND status = 'completed' AND started_at < ?").all(schedule.id, cutoff);
    for (const run of expired) removeRun(db, run);
  }
  // Clean up orphaned runs whose profile or schedule no longer exists
  const orphaned = db.prepare(`SELECT r.id, r.file_path FROM backup_runs r
    LEFT JOIN connection_profiles p ON r.profile_id = p.id
    WHERE p.id IS NULL`).all();
  for (const run of orphaned) removeRun(db, run);
}

function removeRun(db, run) {
  if (run.file_path) {
    const resolved = path.resolve(config.backupDirectory, run.file_path);
    if (resolved.startsWith(`${path.resolve(config.backupDirectory)}${path.sep}`)) {
      fs.rmSync(resolved, { force: true });
      fs.rmSync(`${resolved}.meta.json`, { force: true });
      fs.rmSync(`${resolved}.sha256`, { force: true });
    }
  }
  db.prepare('DELETE FROM backup_runs WHERE id = ?').run(run.id);
}

/**
 * Create decryption transform for restore operations
 * Automatically detects encryption from metadata
 */
export function createDecryptTransform(backupPath) {
  const meta = loadBackupMetadata(backupPath);
  if (!meta) return null;
  if (!backupEncryptionKey) throw new Error('Backup is encrypted but BACKUP_ENCRYPTION_KEY is not configured');
  
  const decipher = crypto.createDecipheriv('aes-256-gcm', backupEncryptionKey, meta.iv);
  decipher.setAuthTag(meta.authTag);
  return decipher;
}

/**
 * Generate and store SHA256 checksum for a backup file
 */
export async function generateBackupChecksum(backupPath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(backupPath);
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      const checksum = hash.digest('hex');
      fs.writeFileSync(`${backupPath}.sha256`, checksum, { mode: 0o600 });
      resolve(checksum);
    });
    stream.on('error', reject);
  });
}

/**
 * Verify backup file integrity using stored checksum
 */
export async function verifyBackupChecksum(backupPath) {
  const checksumPath = `${backupPath}.sha256`;
  if (!fs.existsSync(checksumPath)) return null;
  
  const storedChecksum = fs.readFileSync(checksumPath, 'utf8').trim();
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(backupPath);
  
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      const calculatedChecksum = hash.digest('hex');
      resolve({
        valid: storedChecksum === calculatedChecksum,
        stored: storedChecksum,
        calculated: calculatedChecksum
      });
    });
    stream.on('error', reject);
  });
}

function mysqlOptions(profile) {
  return `[client]\nhost=${profile.host}\nport=${profile.port}\nuser=${profile.user}\npassword=${profile.password}\n${profile.ssl ? 'ssl-mode=REQUIRED\n' : ''}`;
}
function safeName(value) { return value.replace(/[^a-zA-Z0-9_-]/g, '_'); }
function timestamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }
