import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import mysql from 'mysql2/promise';
import { getDatabase, getReplicationGroup, getReplicationTarget, createReplicationJob, updateReplicationJob, upsertReplicationCheckpoint, upsertReplicationHealth } from '../lib/database.js';
import { getConnectionProfile } from '../routes/profiles.js';

const runningTargets = new Set();

export async function preflightReplica(groupId, targetId) {
  const context = getReplicaContext(groupId, targetId);
  const [source, target] = await Promise.all([inspectDatabase(context.source), inspectDatabase(context.destination)]);
  return {
    ok: source.ok && target.ok && target.tableCount === 0,
    source,
    target,
    warning: target.ok && target.tableCount > 0 ? 'Target database is not empty. An explicit replacement confirmation is required.' : null,
  };
}

export async function runReplica(groupId, targetId, options = {}) {
  const context = getReplicaContext(groupId, targetId);
  if (runningTargets.has(targetId)) throw new Error('A replication job for this target is already running');
  const preflight = await preflightReplica(groupId, targetId);
  if (!preflight.ok && !(options.allowReplace && preflight.source.ok && preflight.target.ok)) {
    throw new Error(preflight.warning || 'Replica preflight failed');
  }

  const jobId = `replication_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const job = createReplicationJob(groupId, targetId, jobId, options.type || 'initial');
  runningTargets.add(targetId);
  upsertReplicationHealth(targetId, { status: 'degraded', lastError: null });

  try {
    await executeStream(jobId, context.source, context.destination, options.timeoutMinutes || 120);
    const verification = await verifyReplica(context.source, context.destination);
    if (!verification.ok) throw new Error(`Replica verification failed: ${verification.error}`);
    upsertReplicationCheckpoint(targetId, {
      sourceTimestamp: new Date().toISOString(),
      checksum: `${verification.sourceTableCount}:${verification.targetTableCount}`,
    });
    upsertReplicationHealth(targetId, { status: 'healthy', lagSeconds: 0, lastError: null });
    const completed = updateReplicationJob(jobId, 'done', { rowsSynced: 0, logText: `Verified ${verification.targetTableCount} tables` });
    getDatabase().prepare('UPDATE replication_targets SET last_success_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(targetId);
    return { job: completed, verification };
  } catch (error) {
    updateReplicationJob(jobId, 'failed', { errorMessage: error.message, logText: error.message });
    upsertReplicationHealth(targetId, { status: 'failed', lastError: error.message });
    getDatabase().prepare('UPDATE replication_targets SET last_failure_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(targetId);
    throw error;
  } finally {
    runningTargets.delete(targetId);
  }
}

function getReplicaContext(groupId, targetId) {
  const group = getReplicationGroup(Number(groupId));
  const target = getReplicationTarget(Number(targetId));
  if (!group) throw new Error('Replication group not found');
  if (!target || target.group_id !== group.id) throw new Error('Replication target not found');
  const source = getConnectionProfile(group.source_profile_id, 'source');
  const destination = getConnectionProfile(target.profile_id, 'source');
  if (!source || !destination) throw new Error('Source or target connection profile is not available');
  return { group, target, source, destination };
}

async function inspectDatabase(connection) {
  let conn;
  try {
    conn = await mysql.createConnection({ host: connection.host, port: Number(connection.port || 3306), user: connection.user, password: connection.password, database: connection.database, ssl: connection.ssl ? {} : undefined, connectTimeout: 8000 });
    const [rows] = await conn.query('SHOW TABLES');
    return { ok: true, tableCount: rows.length };
  } catch (error) {
    return { ok: false, tableCount: null, error: error.message };
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

async function verifyReplica(source, target) {
  const [sourceInfo, targetInfo] = await Promise.all([inspectDatabase(source), inspectDatabase(target)]);
  if (!sourceInfo.ok || !targetInfo.ok) return { ok: false, error: sourceInfo.error || targetInfo.error };
  return { ok: sourceInfo.tableCount === targetInfo.tableCount, sourceTableCount: sourceInfo.tableCount, targetTableCount: targetInfo.tableCount, error: sourceInfo.tableCount === targetInfo.tableCount ? null : 'Source and target table counts differ' };
}

function createOptionFile(connection) {
  const filePath = path.join(os.tmpdir(), `dbhopper-replication-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.cnf`);
  fs.writeFileSync(filePath, `[client]\nhost=${connection.host}\nport=${connection.port || 3306}\nuser=${connection.user}\npassword=${connection.password || ''}\n${connection.ssl ? 'ssl-mode=REQUIRED\n' : ''}`, { mode: 0o600 });
  return filePath;
}

function executeStream(jobId, source, target, timeoutMinutes) {
  return new Promise((resolve, reject) => {
    const sourceOptions = createOptionFile(source);
    const targetOptions = createOptionFile(target);
    const dump = spawn('mysqldump', [`--defaults-extra-file=${sourceOptions}`, '--single-transaction', '--routines', '--triggers', '--events', '--skip-lock-tables', source.database], { stdio: ['ignore', 'pipe', 'pipe'] });
    const restore = spawn('mysql', [`--defaults-extra-file=${targetOptions}`, target.database], { stdio: ['pipe', 'ignore', 'pipe'] });
    let settled = false;
    let dumpCode = null;
    let restoreCode = null;
    const timeout = setTimeout(() => {
      dump.kill('SIGTERM');
      restore.kill('SIGTERM');
      finish(new Error(`Replication timeout after ${timeoutMinutes} minutes`));
    }, timeoutMinutes * 60 * 1000);
    const cleanup = () => { clearTimeout(timeout); fs.rmSync(sourceOptions, { force: true }); fs.rmSync(targetOptions, { force: true }); };
    const finish = (error) => { if (settled) return; settled = true; cleanup(); error ? reject(error) : resolve(); };
    dump.stdout.pipe(restore.stdin);
    let dumpError = null;
    let restoreError = null;
    dump.stderr.on('data', (chunk) => { dumpError = chunk.toString().trim() || dumpError; });
    restore.stderr.on('data', (chunk) => { restoreError = chunk.toString().trim() || restoreError; });
    dump.on('error', (error) => { dumpError = error.message; restore.kill(); finish(new Error(`mysqldump failed: ${error.message}`)); });
    restore.on('error', (error) => { restoreError = error.message; dump.kill(); finish(new Error(`mysql restore failed: ${error.message}`)); });
    dump.on('close', (code) => { dumpCode = code; if (code !== 0) { restore.kill(); finish(new Error(dumpError || `mysqldump exited with code ${code}`)); } else if (restoreCode !== null) finish(restoreCode === 0 ? null : new Error(restoreError || `mysql exited with code ${restoreCode}`)); });
    restore.on('close', (code) => { restoreCode = code; if (code !== 0) { dump.kill(); finish(new Error(restoreError || `mysql exited with code ${code}`)); } else if (dumpCode !== null) finish(dumpCode === 0 ? null : new Error(dumpError || `mysqldump exited with code ${dumpCode}`)); });
  });
}
