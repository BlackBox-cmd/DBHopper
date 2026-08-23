import path from 'path';
import fs from 'fs';
import { config } from './config.js';
import { getDatabase } from './database.js';

/**
 * Validate backup ID and resolve safe file path
 * Defense-in-depth: 5-layer protection against path traversal
 * @param {string} backupId - Untrusted backup ID from URL
 * @returns {object} {valid: boolean, backupId: number, filePath: string, error?: string}
 */
export function validateBackupPath(backupId) {
  // STEP 1: Parse and validate ID format (numeric only)
  const parsed = parseInt(backupId, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { valid: false, error: 'Invalid backup ID format' };
  }

  // STEP 2: Query database to get actual file path
  const db = getDatabase();
  const backup = db.prepare('SELECT file_path, status FROM backup_runs WHERE id = ?').get(parsed);
  if (!backup || !backup.file_path) {
    return { valid: false, error: 'Backup not found' };
  }

  // Only allow completed backups to be downloaded
  if (backup.status !== 'completed') {
    return { valid: false, error: 'Backup is not ready for download' };
  }

  // STEP 3: Normalize file path to eliminate .. and .
  const requestedPath = path.normalize(backup.file_path);
  const backupDir = path.normalize(config.backupDirectory);

  // STEP 4: Resolve to absolute paths and verify boundary
  const resolvedPath = path.resolve(requestedPath);
  const resolvedDir = path.resolve(backupDir);

  // Ensure path stays within backup directory
  if (!resolvedPath.startsWith(resolvedDir + path.sep) && resolvedPath !== resolvedDir) {
    return { valid: false, error: 'Path traversal detected' };
  }

  // STEP 5: Verify file exists and is readable
  if (!fs.existsSync(resolvedPath)) {
    return { valid: false, error: 'Backup file not found on disk' };
  }

  try {
    fs.accessSync(resolvedPath, fs.constants.R_OK);
  } catch {
    return { valid: false, error: 'Cannot read backup file' };
  }

  return {
    valid: true,
    backupId: parsed,
    filePath: resolvedPath
  };
}

/**
 * Verify user can download this backup
 * @param {number} backupId - backup_runs.id
 * @param {number} userId - authenticated user.id
 * @param {string} userRole - 'admin' or 'operator'
 * @returns {boolean} True if access granted
 */
export function canDownloadBackup(backupId, userId, userRole) {
  const db = getDatabase();
  const backup = db.prepare(`
    SELECT br.id, br.profile_id, cp.created_by_user_id
    FROM backup_runs br
    LEFT JOIN connection_profiles cp ON cp.id = br.profile_id
    WHERE br.id = ?
  `).get(backupId);

  if (!backup) return false;

  // Admins can download any backup
  if (userRole === 'admin') return true;

  // Operators can only download backups from profiles they created
  // For backwards compatibility, if created_by_user_id is null, allow operators
  // (This handles legacy backups created before user tracking)
  return backup.created_by_user_id === userId || backup.created_by_user_id === null;
}

/**
 * Parse and validate HTTP Range header
 * @param {string} rangeHeader - 'bytes=0-99' or 'bytes=1000-'
 * @param {number} fileSize - Total file size in bytes
 * @returns {object} {valid: boolean, range?: {start, end}, error?: string}
 */
export function parseRangeHeader(rangeHeader, fileSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
    return { valid: false };
  }

  const rangeStr = rangeHeader.slice(6);
  const parts = rangeStr.split('-');

  if (parts.length !== 2) {
    return { valid: false, error: 'Invalid Range header format' };
  }

  const startStr = parts[0].trim();
  const endStr = parts[1].trim();

  // Handle "bytes=0-99" (both start and end)
  if (startStr && endStr) {
    const start = parseInt(startStr, 10);
    const end = parseInt(endStr, 10);

    if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || end < start || end >= fileSize) {
      return { valid: false, error: 'Range out of bounds' };
    }
    return { valid: true, range: { start, end } };
  }

  // Handle "bytes=100-" (from 100 to end)
  if (startStr && !endStr) {
    const start = parseInt(startStr, 10);
    if (isNaN(start) || start < 0 || start >= fileSize) {
      return { valid: false, error: 'Range start out of bounds' };
    }
    return { valid: true, range: { start, end: fileSize - 1 } };
  }

  // Handle "bytes=-100" (last 100 bytes)
  if (!startStr && endStr) {
    const suffix = parseInt(endStr, 10);
    if (isNaN(suffix) || suffix <= 0) {
      return { valid: false, error: 'Invalid Range suffix' };
    }
    const start = Math.max(0, fileSize - suffix);
    return { valid: true, range: { start, end: fileSize - 1 } };
  }

  return { valid: false, error: 'Invalid Range header format' };
}

/**
 * Calculate compression metrics (estimated ratio)
 * @param {number} compressedSize - Actual file size in bytes
 * @param {Object} backupMetadata - Backup metadata with profile info
 * @returns {Object} {compressedSize, estimatedUncompressed, ratio}
 */
export function calculateCompressionMetrics(compressedSize, backupMetadata) {
  // Estimate uncompressed size based on common SQL compression ratios
  // Typical SQL data compresses 3-10x; use conservative estimate of 5x
  const estimatedUncompressed = compressedSize * 5;
  const ratio = (compressedSize / estimatedUncompressed * 100).toFixed(2);

  return {
    compressedSize,
    estimatedUncompressed,
    compressionRatio: `${ratio}%`
  };
}
