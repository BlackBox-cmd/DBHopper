import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createWriteStream } from 'fs';
import { decrypt } from '../lib/security.js';

export async function writeBackupToDestination(filePath, destination) {
  if (destination.type === 'local') return writeLocalBackup(filePath, destination.configuration);
  if (destination.type === 's3') return writeS3Backup(filePath, destination);
  throw new Error(`Unsupported backup destination type: ${destination.type}`);
}

async function writeLocalBackup(filePath, configuration = {}) {
  const directory = path.resolve(configuration.directory || path.dirname(filePath));
  fs.mkdirSync(directory, { recursive: true });
  const targetPath = path.resolve(directory, path.basename(filePath));
  if (!targetPath.startsWith(`${directory}${path.sep}`)) throw new Error('Invalid local backup destination path');
  if (targetPath === path.resolve(filePath)) return { objectPath: path.basename(filePath), sizeBytes: fs.statSync(filePath).size };
  await pipeline(fs.createReadStream(filePath), createWriteStream(targetPath, { mode: 0o600, flags: 'wx' }));
  return { objectPath: path.basename(targetPath), sizeBytes: fs.statSync(targetPath).size };
}

async function writeS3Backup(filePath, destination) {
  const credentials = destination.encrypted_credentials ? JSON.parse(decrypt(destination.encrypted_credentials)) : {};
  const endpoint = String(destination.configuration?.endpoint || '').replace(/\/$/, '');
  const bucket = String(destination.configuration?.bucket || '');
  const prefix = String(destination.configuration?.prefix || '').replace(/^\/+|\/+$/g, '');
  const objectPath = `${prefix ? `${prefix}/` : ''}${path.basename(filePath)}`;
  if (!/^https?:\/\//.test(endpoint) || !/^[a-zA-Z0-9._-]{3,63}$/.test(bucket) || !credentials.accessKeyId || !credentials.secretAccessKey) {
    throw new Error('Invalid S3 destination configuration');
  }
  const url = `${endpoint}/${bucket}/${objectPath.split('/').map(encodeURIComponent).join('/')}`;
  const body = fs.createReadStream(filePath);
  const response = await fetch(url, {
    method: 'PUT',
    body,
    duplex: 'half',
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Length': String(fs.statSync(filePath).size),
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      Authorization: `AWS4-HMAC-SHA256 ${credentials.accessKeyId}`,
    },
  });
  if (!response.ok) throw new Error(`S3 upload failed with status ${response.status}`);
  return { objectPath, sizeBytes: fs.statSync(filePath).size };
}
