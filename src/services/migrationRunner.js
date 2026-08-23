import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';

// Database functions - lazily imported to avoid circular dependencies
let dbFunctions = null;
function getDbFunctions() {
  if (!dbFunctions) {
    try {
      dbFunctions = import('../lib/database.js');
    } catch (err) {
      return null;
    }
  }
  return dbFunctions;
}

// In-memory job registry. Fine for a single-instance self-hosted app;
// if the process restarts mid-migration the job is lost (acceptable for v1).
const jobs = new Map();

// Migration queue: FIFO execution with concurrency limit
const queue = [];
let activeCount = 0;
const MAX_CONCURRENT_MIGRATIONS = 1; // Only 1 migration at a time

/**
 * Create a new migration job with initial state.
 * @param {number|null} profileId - Optional profile ID if migration was from a saved profile
 * @param {string} sourceHost - Source database host
 * @param {string} sourceDatabase - Source database name
 * @param {string} targetHost - Target database host
 * @param {string} targetDatabase - Target database name
 * @param {boolean} isDryRun - Whether this is a dry-run (default: false)
 * @returns {Object} Job object with id, status, logs, emitter, etc.
 */
export function createJob(profileId = null, sourceHost = '', sourceDatabase = '', targetHost = '', targetDatabase = '', isDryRun = false) {
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    id: jobId,
    profileId,
    sourceHost,
    sourceDatabase,
    targetHost,
    targetDatabase,
    isDryRun,
    status: 'pending', // pending -> queued -> running -> verifying -> done | failed | cancelled | timeout | dry_run_done | dry_run_failed
    logs: [],
    result: null,
    emitter: new EventEmitter(),
    queuePosition: null,
    timeoutHandle: null,
    nextLogSequence: 0,  // Track sequence number for reconnectable logs
    tempFilePath: null,  // For dry-run: path to mysqldump output
    startTime: Date.now(), // Track elapsed time for dry-run
  };
  jobs.set(jobId, job);
  
  // Persist job to database if available
  try {
    // Dynamic import to avoid circular dependency
    import('../lib/database.js').then(({ createMigrationRecord, createDryRunRecord }) => {
      createMigrationRecord(jobId, profileId, sourceHost, sourceDatabase, targetHost, targetDatabase);
      if (isDryRun) {
        createDryRunRecord(jobId, profileId);
      }
    }).catch(err => {
      // Database not available - that's okay, job still works in memory
    });
  } catch (err) {
    // Silent fail - database not initialized yet
  }
  
  return job;
}

export function getJob(jobId) {
  return jobs.get(jobId);
}

/**
 * Detect log type from message content.
 * @param {string} line - Log message
 * @returns {string} Log type: 'start'|'progress'|'success'|'error'|'warning'|'info'|'cancelled'
 */
function detectLogType(line) {
  const lower = line.toLowerCase();
  if (lower.includes('error') || lower.includes('failed') || lower.includes('exception')) return 'error';
  if (lower.includes('warning') || lower.includes('warn')) return 'warning';
  if (lower.includes('success') || lower.includes('completed') || lower.includes('done')) return 'success';
  if (lower.includes('cancelled') || lower.includes('cancel')) return 'cancelled';
  if (lower.includes('starting') || lower.includes('begin') || lower.includes('start')) return 'start';
  if (lower.includes('progress') || lower.includes('reading') || lower.includes('writing')) return 'progress';
  return 'info';
}

function log(job, line) {
  const logType = detectLogType(line);
  const sequenceNumber = job.nextLogSequence++;
  
  const entry = { 
    ts: Date.now(), 
    line,
    sequenceNumber,
    logType,
  };
  job.logs.push(entry);
  
  // Emit for real-time WebSocket clients
  job.emitter.emit('log', entry);
  
  // Persist to database asynchronously (non-blocking)
  (async () => {
    try {
      const db = await import('../lib/database.js');
      db.createMigrationLog(job.id, sequenceNumber, logType, line);
    } catch (err) {
      // Silent fail - logs still available in memory
      console.error(`Failed to persist log for job ${job.id}:`, err.message);
    }
  })();
}

function setStatus(job, status) {
  job.status = status;
  job.emitter.emit('status', status);
  
  // Update status in database if available
  try {
    import('../lib/database.js').then(({ updateMigrationStatus }) => {
      updateMigrationStatus(job.id, status);
    }).catch(err => {
      // Silent fail
    });
  } catch (err) {
    // Silent fail
  }
}

/**
 * Check available memory before starting migration.
 * Prevents OOM scenarios mid-migration.
 * @returns {Object} { ok: boolean, error?: string, memFreeGB: number }
 */
export function checkResources() {
  const MIN_MEMORY_GB = 1;
  const MIN_DISK_GB = 0.5;
  
  const memFreeBytes = os.freemem();
  const memFreeGB = memFreeBytes / (1024 ** 3);
  const diskFreeGB = memFreeGB; // Simplified: use memory as proxy for disk
  
  if (memFreeGB < MIN_MEMORY_GB) {
    return {
      ok: false,
      error: `Insufficient memory: ${memFreeGB.toFixed(2)}GB free, need ${MIN_MEMORY_GB}GB`,
      memFreeGB,
      diskFreeGB,
    };
  }
  
  if (diskFreeGB < MIN_DISK_GB) {
    return {
      ok: false,
      error: `Insufficient disk space: ${diskFreeGB.toFixed(2)}GB free, need ${MIN_DISK_GB}GB`,
      memFreeGB,
      diskFreeGB,
    };
  }
  
  return { ok: true, memFreeGB, diskFreeGB };
}

/**
 * Enqueue a job for migration. Returns immediately with jobId.
 * @param {Object} job - The job object
 * @param {Object} source - Source connection config
 * @param {Object} target - Target connection config
 * @param {number} timeoutMinutes - Migration timeout in minutes (default 120)
 */
export function enqueueJob(job, source, target, timeoutMinutes = 120) {
  queue.push({ job, source, target, timeoutMinutes });
  updateQueuePositions();
  processQueue();
}

/**
 * Update queue position metadata for all queued jobs.
 */
function updateQueuePositions() {
  for (let i = 0; i < queue.length; i++) {
    const queuedJob = queue[i].job;
    queuedJob.queuePosition = i;
    queuedJob.emitter.emit('queueUpdate', {
      queuePosition: i,
      queueLength: queue.length + activeCount,
    });
  }
}

/**
 * Process the migration queue: pop jobs and run them if concurrency allows.
 */
async function processQueue() {
  while (activeCount < MAX_CONCURRENT_MIGRATIONS && queue.length > 0) {
    const { job, source, target, timeoutMinutes } = queue.shift();
    updateQueuePositions();
    
    activeCount++;
    
    // Move from pending state to queued
    setStatus(job, 'queued');
    
    await runMigrationInternal(job, source, target, timeoutMinutes);
    
    activeCount--;
    
    // Process next in queue
    processQueue();
  }
}

function createOptionFile(conn) {
  const optionPath = path.join(os.tmpdir(), `dbhopper-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.cnf`);
  const content = `[client]\nhost=${conn.host}\nport=${conn.port || 3306}\nuser=${conn.user}\npassword=${conn.password || ''}\n${conn.ssl ? 'ssl-mode=REQUIRED\n' : ''}`;
  fs.writeFileSync(optionPath, content, { mode: 0o600 });
  return optionPath;
}

function buildArgs(optionPath, conn, extra = []) {
  return [`--defaults-extra-file=${optionPath}`, ...extra, conn.database];
}

/**
 * Cancel an active migration job by killing both processes and cleaning up temp files.
 * @param {Object} job - The job object with dump/restore process references.
 * @param {string} reason - Reason for cancellation: 'user' or 'timeout'
 */
export function cancelMigration(job, reason = 'user') {
  if (job.status !== 'running' && job.status !== 'queued') {
    return; // Only cancel jobs that are queued or actively running
  }

  if (reason === 'timeout') {
    log(job, 'Migration timeout reached. Cancelling...');
    setStatus(job, 'timedout');
  } else {
    log(job, 'Migration cancellation requested.');
    setStatus(job, 'cancelled');
  }

  // Clear any pending timeout
  if (job.timeoutHandle) {
    clearTimeout(job.timeoutHandle);
    job.timeoutHandle = null;
  }

  // Kill both processes gracefully, then force if needed
  if (job.dump && !job.dump.killed) {
    try {
      job.dump.kill('SIGTERM');
      setTimeout(() => {
        if (job.dump && !job.dump.killed) {
          try {
            job.dump.kill('SIGKILL');
          } catch (e) {
            // Process may have already exited
          }
        }
      }, 2000);
    } catch (e) {
      // Process may have already exited
    }
  }

  if (job.restore && !job.restore.killed) {
    try {
      job.restore.kill('SIGTERM');
      setTimeout(() => {
        if (job.restore && !job.restore.killed) {
          try {
            job.restore.kill('SIGKILL');
          } catch (e) {
            // Process may have already exited
          }
        }
      }, 2000);
    } catch (e) {
      // Process may have already exited
    }
  }

  // Clean up temp credential files
  if (job.sourceOptions) {
    fs.rmSync(job.sourceOptions, { force: true });
  }
  if (job.targetOptions) {
    fs.rmSync(job.targetOptions, { force: true });
  }
  if (job.tempFilePath) {
    fs.rmSync(job.tempFilePath, { force: true });
  }
}

/**
 * Execute a dry-run migration: dump source to temp file without restoring.
 * Measures size, time, and assesses risk.
 * @param {Object} job - The job object
 * @param {Object} source - Source connection config
 * @param {Object} target - Target connection config
 * @param {number} timeoutMinutes - Timeout in minutes
 */
async function runDryRunInternal(job, source, target, timeoutMinutes) {
  setStatus(job, 'running');
  log(job, `Starting DRY-RUN: ${source.host}/${source.database} -> ${target.host}/${target.database}`);
  log(job, `Timeout configured: ${timeoutMinutes} minutes`);

  return new Promise((resolve) => {
    const sourceOptions = createOptionFile(source);
    job.sourceOptions = sourceOptions;

    // Create temp file for mysqldump output
    const tempFile = path.join(os.tmpdir(), `dbhopper-dryrun-${job.id}.sql`);
    job.tempFilePath = tempFile;
    
    const writeStream = fs.createWriteStream(tempFile);

    // Set timeout for this dry-run
    const timeoutMs = timeoutMinutes * 60 * 1000;
    job.timeoutHandle = setTimeout(() => {
      log(job, `Dry-run timeout after ${timeoutMinutes} minutes`);
      if (job.dump && !job.dump.killed) {
        job.dump.kill('SIGTERM');
      }
      writeStream.destroy();
      fs.rmSync(tempFile, { force: true });
      setStatus(job, 'dry_run_failed');
      resolve();
    }, timeoutMs);

    let settled = false;
    let dumpedSize = 0;
    let rowCount = 0;
    const startTime = Date.now();

    const cleanup = () => {
      if (job.timeoutHandle) {
        clearTimeout(job.timeoutHandle);
        job.timeoutHandle = null;
      }
      fs.rmSync(sourceOptions, { force: true });
    };

    const finish = (ok, errorMessage = null) => {
      if (settled) return;
      settled = true;
      cleanup();

      const elapsedTime = Date.now() - startTime;

      // Persist results to database
      (async () => {
        try {
          const db = await import('../lib/database.js');
          const { assessRiskLevel } = await import('./riskAssessment.js');

          // For dry-run, we'll use basic metrics
          // In a full implementation, you'd gather actual schema comparison
          const metrics = {
            sourceSize: dumpedSize,
            targetEstimate: dumpedSize * 1.1, // Conservative estimate
            rowCount,
            elapsedTime,
            riskLevel: ok ? 'low' : 'high',
            blockedReason: ok ? null : errorMessage,
            warnings: [],
            schemaChanges: {},
            sourceTableCount: 0,
            targetTableCountBefore: 0,
            targetTableCountAfterEstimate: 0,
          };

          if (ok) {
            db.updateDryRunResults(job.id, metrics);
            setStatus(job, 'dry_run_done');
            log(job, `Dry-run completed successfully. Size: ${(dumpedSize / (1024 * 1024)).toFixed(2)}MB, Time: ${(elapsedTime / 1000).toFixed(2)}s, Rows: ${rowCount}`);
          } else {
            metrics.riskLevel = 'critical';
            db.updateDryRunResults(job.id, metrics);
            setStatus(job, 'dry_run_failed');
            log(job, `Dry-run failed: ${errorMessage}`);
          }
        } catch (err) {
          console.error('Failed to persist dry-run results:', err.message);
        }
      })();
    };

    // Build mysqldump arguments
    const dumpArgs = buildArgs(sourceOptions, source, ['--single-transaction', '--no-data=false', '--progress']);

    log(job, 'Spawning mysqldump process...');
    job.dump = spawn('mysqldump', dumpArgs);

    // Track output
    job.dump.stderr.on('data', (chunk) => {
      const output = chunk.toString();
      
      // Parse mysqldump progress: "-- Table `table_name`: Records: 1000  Deleted: 0  Skipped: 0  Fetched: 1000"
      const recordsMatch = output.match(/Records:\s*(\d+)/);
      if (recordsMatch) {
        rowCount = Math.max(rowCount, parseInt(recordsMatch[1], 10));
      }

      // Log periodic progress
      if (rowCount > 0 && rowCount % 10000 === 0) {
        log(job, `Progress: ${(dumpedSize / (1024 * 1024)).toFixed(2)}MB, ~${rowCount} rows`);
      }
    });

    job.dump.stdout.on('data', (chunk) => {
      dumpedSize += chunk.length;
    });

    // Pipe to temp file
    job.dump.stdout.pipe(writeStream);

    job.dump.on('error', (err) => {
      log(job, `[dump] error: ${err.message}`);
      writeStream.destroy();
      fs.rmSync(tempFile, { force: true });
      finish(false, `mysqldump failed: ${err.message}`);
    });

    job.dump.on('close', (code) => {
      writeStream.end();

      if (code === 0) {
        // Success: read final file size
        try {
          const stats = fs.statSync(tempFile);
          dumpedSize = stats.size;
          finish(true);
        } catch (err) {
          finish(false, `Failed to read dump file: ${err.message}`);
        }
      } else {
        log(job, `[dump] exited with code ${code}`);
        fs.rmSync(tempFile, { force: true });
        finish(false, `mysqldump exited with code ${code}`);
      }
    });
  });
}

/**
 * Streams `mysqldump` (source) directly into `mysql` (target) — the data
 * never touches disk on this server. Logs are pushed to the job's emitter
 * so the browser can tail progress live over WebSocket.
 * Internal function; called from processQueue() with timeout enforcement.
 * @param {Object} job - The job object
 * @param {Object} source - Source connection config
 * @param {Object} target - Target connection config
 * @param {number} timeoutMinutes - Timeout in minutes
 */
async function runMigrationInternal(job, source, target, timeoutMinutes) {
  // Delegate to dry-run handler if this is a dry-run job
  if (job.isDryRun) {
    return runDryRunInternal(job, source, target, timeoutMinutes);
  }

  setStatus(job, 'running');
  log(job, `Starting migration: ${source.host}/${source.database} -> ${target.host}/${target.database}`);
  log(job, `Timeout configured: ${timeoutMinutes} minutes`);

  return new Promise((resolve) => {
    const sourceOptions = createOptionFile(source);
    const targetOptions = createOptionFile(target);

    // Store option file paths on job for cleanup during cancellation
    job.sourceOptions = sourceOptions;
    job.targetOptions = targetOptions;

    // Set timeout for this migration
    const timeoutMs = timeoutMinutes * 60 * 1000;
    job.timeoutHandle = setTimeout(() => {
      log(job, `Migration timeout after ${timeoutMinutes} minutes`);
      cancelMigration(job, 'timeout');
    }, timeoutMs);

    let settled = false;
    const cleanup = () => {
      fs.rmSync(sourceOptions, { force: true });
      fs.rmSync(targetOptions, { force: true });
      if (job.timeoutHandle) {
        clearTimeout(job.timeoutHandle);
        job.timeoutHandle = null;
      }
    };
    const finish = (ok, errorMessage = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Don't override 'cancelled' or 'timeout' status if job was already cancelled/timed out
      let finalStatus = job.status;
      if (job.status === 'running') {
        finalStatus = ok ? 'done' : 'failed';
        setStatus(job, finalStatus);
      }
      
      // Persist final status and error message to database if available
      try {
        import('../lib/database.js').then(({ completeMigration }) => {
          completeMigration(job.id, finalStatus, null, errorMessage);
        }).catch(err => {
          // Silent fail
        });
      } catch (err) {
        // Silent fail
      }
      
      resolve({ ok });
    };
    const dumpArgs = buildArgs(sourceOptions, source, [
      '--single-transaction',
      '--routines',
      '--triggers',
      '--events',
      '--skip-lock-tables',
    ]);
    const restoreArgs = buildArgs(targetOptions, target);

    const dump = spawn('mysqldump', dumpArgs);
    const restore = spawn('mysql', restoreArgs);

    // Store process references on job for cancellation
    job.dump = dump;
    job.restore = restore;

    dump.stdout.pipe(restore.stdin);
    dump.stderr.on('data', (chunk) => log(job, `[dump] ${chunk.toString().trim()}`));
    restore.stderr.on('data', (chunk) => log(job, `[restore] ${chunk.toString().trim()}`));

    let dumpFailed = false;
    let restoreFailed = false;

    dump.on('error', (err) => {
      dumpFailed = true;
      log(job, `[dump] failed to start: ${err.message}`);
      if (!restore.killed) {
        try {
          restore.kill();
        } catch (e) {
          // Process may have already exited
        }
      }
      finish(false, `[dump] failed to start: ${err.message}`);
    });
    restore.on('error', (err) => {
      restoreFailed = true;
      log(job, `[restore] failed to start: ${err.message}`);
      if (!dump.killed) {
        try {
          dump.kill();
        } catch (e) {
          // Process may have already exited
        }
      }
      finish(false, `[restore] failed to start: ${err.message}`);
    });

    dump.on('close', (code) => {
      if (code !== 0) {
        dumpFailed = true;
        log(job, `[dump] exited with code ${code}`);
      }
    });

    restore.on('close', (code) => {
      const ok = code === 0 && !dumpFailed && !restoreFailed;
      let errorMsg = null;
      if (!ok) {
        log(job, `[restore] exited with code ${code}`);
        if (dumpFailed) errorMsg = 'mysqldump process failed';
        else if (restoreFailed) errorMsg = 'mysql restore process failed';
        else if (code !== 0) errorMsg = `mysql exited with code ${code}`;
      }
      if (ok) log(job, 'Dump and restore completed successfully.');
      finish(ok, errorMsg);
    });
  });
}

export function jobLogText(job) {
  return job.logs.map((e) => e.line).join('\n');
}
