import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { pipeline } from 'stream/promises';
import { createReadStream } from 'fs';
import mysql from 'mysql2/promise';
import { config } from '../lib/config.js';
import { getDatabase, createRestoreRun, updateRestoreRun } from '../lib/database.js';
import { getConnectionProfile } from '../routes/profiles.js';
import { createDecryptTransform, verifyBackupChecksum } from './backupRunner.js';

const runningRestores = new Set();

export async function restoreBackup(backupId, targetProfileId, options = {}) {
  const db = getDatabase();
  const backup = db.prepare("SELECT id, file_path, status, profile_id FROM backup_runs WHERE id = ?").get(Number(backupId));
  if (!backup || backup.status !== 'completed' || !backup.file_path) throw new Error('Completed backup not found');
  if (runningRestores.has(backup.id)) throw new Error('A restore for this backup is already running');
  if (!options.confirmTarget) throw new Error('Explicit target confirmation is required');

  const target = getConnectionProfile(Number(targetProfileId), 'source');
  if (!target) throw new Error('Target profile not found');
  const backupPath = path.resolve(config.backupDirectory, backup.file_path);
  const configuredBackupDir = path.resolve(config.backupDirectory);
  if (!backupPath.startsWith(`${configuredBackupDir}${path.sep}`) || !fs.existsSync(backupPath)) throw new Error('Backup file is not available');

  const checksum = await verifyBackupChecksum(backupPath);
  if (checksum && !checksum.valid) throw new Error('Backup checksum verification failed');
  if (checksum === null && options.requireChecksum) throw new Error('Backup checksum is unavailable');

  const restore = createRestoreRun(backup.id, Number(targetProfileId));
  runningRestores.add(backup.id);
  try {
    await executeRestore(backupPath, target, options.timeoutMinutes || 120);
    const completed = updateRestoreRun(restore.id, 'completed', { checksumValid: checksum ? (checksum.valid ? 1 : 0) : null, logText: 'Backup restored successfully' });
    return completed;
  } catch (error) {
    updateRestoreRun(restore.id, 'failed', { checksumValid: checksum ? (checksum.valid ? 1 : 0) : null, errorMessage: error.message, logText: error.message });
    throw error;
  } finally {
    runningRestores.delete(backup.id);
  }
}

function createOptionFile(connection) {
  const filePath = path.join(os.tmpdir(), `dbhopper-restore-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.cnf`);
  fs.writeFileSync(filePath, `[client]\nhost=${connection.host}\nport=${connection.port || 3306}\nuser=${connection.user}\npassword=${connection.password || ''}\n${connection.ssl ? 'ssl-mode=REQUIRED\n' : ''}`, { mode: 0o600 });
  return filePath;
}

function executeRestore(backupPath, target, timeoutMinutes) {
  return new Promise((resolve, reject) => {
    const optionsPath = createOptionFile(target);
    const restore = spawn('mysql', [`--defaults-extra-file=${optionsPath}`, target.database], { stdio: ['pipe', 'ignore', 'pipe'] });
    const decrypt = createDecryptTransform(backupPath);
    let settled = false;
    let errorMessage = null;
    const timeout = setTimeout(() => { restore.kill('SIGTERM'); finish(new Error(`Restore timeout after ${timeoutMinutes} minutes`)); }, timeoutMinutes * 60 * 1000);
    const finish = (error) => { if (settled) return; settled = true; clearTimeout(timeout); fs.rmSync(optionsPath, { force: true }); error ? reject(error) : resolve(); };
    restore.stderr.on('data', (chunk) => { errorMessage = chunk.toString().trim() || errorMessage; });
    restore.on('error', (error) => finish(new Error(`mysql restore failed: ${error.message}`)));
    restore.on('close', (code) => finish(code === 0 ? null : new Error(errorMessage || `mysql exited with code ${code}`)));
    const source = createReadStream(backupPath);
    source.on('error', (error) => { restore.kill(); finish(error); });
    if (decrypt) pipeline(source, decrypt, restore.stdin).catch(finish);
    else pipeline(source, restore.stdin).catch(finish);
  });
}
