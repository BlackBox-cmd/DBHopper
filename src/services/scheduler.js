import cron from 'node-cron';
import { getDatabase } from '../lib/database.js';
import { runBackup, applyRetention } from './backupRunner.js';
import { evaluateOperationalAlerts } from './operationsAlerts.js';

const tasks = new Map(); // Map of { taskKey: cronTask }
let syncRunnerModule = null; // Lazy-loaded to avoid circular imports

export function startScheduler() {
  reloadSchedules();
  applyRetention();
  const alertTask = cron.schedule('*/5 * * * *', async () => {
    try { await evaluateOperationalAlerts(); }
    catch (error) { console.error(`Operational alert delivery failed: ${error.message}`); }
  }, { name: 'operations-alerts' });
  tasks.set('operations-alerts', alertTask);
}

/**
 * Load and register all enabled backup and sync schedules.
 * Clears existing cron tasks and rebuilds from database state.
 */
export function reloadSchedules() {
  // Stop all existing tasks
  for (const task of tasks.values()) task.stop();
  tasks.clear();

  const db = getDatabase();
  let loadedCount = 0;

  // Load backup schedules
  const backupSchedules = db.prepare('SELECT id, profile_id, cron_expression FROM backup_schedules WHERE enabled = 1').all();
  for (const schedule of backupSchedules) {
    if (!cron.validate(schedule.cron_expression)) {
      console.warn(`Invalid cron expression in backup schedule ${schedule.id}: ${schedule.cron_expression}`);
      continue;
    }
    const taskKey = `backup-${schedule.id}`;
    const task = cron.schedule(schedule.cron_expression, async () => {
      try { 
        await runBackup(schedule.profile_id, schedule.id);
        applyRetention();
      }
      catch (error) { 
        console.error(`Scheduled backup ${schedule.id} failed: ${error.message}`);
      }
    }, { name: taskKey });
    tasks.set(taskKey, task);
    loadedCount++;
  }

  // Load sync schedules
  const syncSchedules = db.prepare('SELECT id, profile_id, sync_type, cron_expression FROM sync_schedules WHERE enabled = 1').all();
  for (const schedule of syncSchedules) {
    if (!cron.validate(schedule.cron_expression)) {
      console.warn(`Invalid cron expression in sync schedule ${schedule.id}: ${schedule.cron_expression}`);
      continue;
    }
    registerSyncCron(schedule);
    loadedCount++;
  }

  console.log(`Loaded ${loadedCount} enabled schedule(s) (${backupSchedules.length} backup + ${syncSchedules.length} sync)`);
}

/**
 * Register a sync schedule cron job.
 * Called when a sync schedule is created or enabled.
 * 
 * @param {object} schedule - Sync schedule record { id, profile_id, sync_type, cron_expression, ... }
 */
export function registerSyncCron(schedule) {
  if (!cron.validate(schedule.cron_expression)) {
    console.warn(`Cannot register invalid cron: ${schedule.cron_expression}`);
    return;
  }

  const taskKey = `sync-${schedule.id}`;

  // Remove existing task if any
  const existing = tasks.get(taskKey);
  if (existing) existing.stop();

  // Create and register new task
  const task = cron.schedule(schedule.cron_expression, async () => {
    try {
      // Lazy-load sync runner to avoid circular imports
      if (!syncRunnerModule) {
        syncRunnerModule = await import('./syncRunner.js');
      }
      await syncRunnerModule.runSync(schedule.id);
    } catch (error) {
      console.error(`Scheduled sync ${schedule.id} failed: ${error.message}`);
    }
  }, { name: taskKey });

  tasks.set(taskKey, task);
  console.log(`Registered sync cron: schedule_id=${schedule.id}, cron="${schedule.cron_expression}"`);
}

/**
 * Deregister a sync schedule cron job.
 * Called when a sync schedule is disabled or deleted.
 * 
 * @param {number} scheduleId - Sync schedule ID
 */
export function deregisterSyncCron(scheduleId) {
  const taskKey = `sync-${scheduleId}`;
  const task = tasks.get(taskKey);
  if (task) {
    task.stop();
    tasks.delete(taskKey);
    console.log(`Deregistered sync cron: schedule_id=${scheduleId}`);
  }
}

/**
 * Update a sync schedule cron expression.
 * Deregisters old task and registers new one.
 * 
 * @param {number} scheduleId - Sync schedule ID
 * @param {string} newCronExpression - New cron expression
 */
export function updateSyncCron(scheduleId, newCronExpression) {
  if (!cron.validate(newCronExpression)) {
    console.warn(`Cannot update to invalid cron: ${newCronExpression}`);
    return;
  }

  const db = getDatabase();
  const schedule = db.prepare('SELECT * FROM sync_schedules WHERE id = ?').get(scheduleId);

  if (!schedule) {
    console.warn(`Sync schedule ${scheduleId} not found`);
    return;
  }

  // Deregister old and register new
  deregisterSyncCron(scheduleId);
  schedule.cron_expression = newCronExpression;
  registerSyncCron(schedule);
}
