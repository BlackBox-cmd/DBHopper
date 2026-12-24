import { getDatabase } from '../lib/database.js';
import { config } from '../lib/config.js';

let lastAlertAt = 0;
let activeAlertKey = '';

export function collectOperationalAlerts() {
  const db = getDatabase();
  const alerts = [];
  const targets = db.prepare(`
    SELECT t.id, t.target_name, t.enabled, g.name AS group_name, h.status, h.lag_seconds, h.last_error,
      (SELECT MAX(j.ended_at) FROM replication_jobs j WHERE j.target_id = t.id AND j.status = 'done') AS last_success
    FROM replication_targets t JOIN replication_groups g ON g.id = t.group_id
    LEFT JOIN replication_health h ON h.target_id = t.id
  `).all();
  for (const target of targets) {
    if (target.enabled && ['failed', 'degraded'].includes(target.status)) alerts.push(`Replica ${target.group_name}/${target.target_name} is ${target.status}: ${target.last_error || 'no details'}`);
    if (target.enabled && target.lag_seconds !== null && target.lag_seconds > config.replicationLagAlertSeconds) alerts.push(`Replica ${target.target_name} lag is ${target.lag_seconds}s (threshold ${config.replicationLagAlertSeconds}s)`);
    if (target.enabled && !target.last_success) alerts.push(`Replica ${target.target_name} has no successful replication job`);
  }
  const latestBackup = db.prepare("SELECT id, started_at FROM backup_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1").get();
  if (!latestBackup || Date.now() - new Date(`${latestBackup.started_at}Z`).getTime() > config.backupStaleHours * 3600000) {
    alerts.push(`No successful backup within the last ${config.backupStaleHours} hours`);
  }
  const failedDestination = db.prepare(`
    SELECT d.name, rd.error_message FROM backup_run_destinations rd
    JOIN backup_destinations d ON d.id = rd.destination_id
    WHERE rd.status = 'failed' ORDER BY rd.id DESC LIMIT 1
  `).get();
  if (failedDestination) alerts.push(`Backup destination ${failedDestination.name} failed: ${failedDestination.error_message || 'no details'}`);
  const failedRestore = db.prepare("SELECT id, error_message FROM restore_runs WHERE status = 'failed' ORDER BY id DESC LIMIT 1").get();
  if (failedRestore) alerts.push(`Restore ${failedRestore.id} failed: ${failedRestore.error_message || 'no details'}`);
  return alerts;
}

export async function sendDiscordAlert(alerts, webhookUrl = config.discordWebhookUrl) {
  if (!webhookUrl || !alerts.length) return { sent: false, reason: !webhookUrl ? 'not_configured' : 'no_alerts' };
  const url = new URL(webhookUrl);
  if (url.protocol !== 'https:' || !['discord.com', 'discordapp.com'].includes(url.hostname) || !/^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(url.pathname)) {
    throw new Error('Discord webhook URL is invalid');
  }
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `**DBHopper operational alerts**\n${alerts.map((alert) => `• ${alert}`).join('\n')}`.slice(0, 1900), allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Discord webhook returned HTTP ${response.status}`);
  return { sent: true };
}

export async function evaluateOperationalAlerts({ force = false } = {}) {
  const alerts = collectOperationalAlerts();
  if (!alerts.length) {
    activeAlertKey = '';
    return { alerts, discord: { sent: false, reason: 'no_alerts' } };
  }
  const key = alerts.slice().sort().join('|');
  if (!force && key === activeAlertKey && Date.now() - lastAlertAt < config.alertCooldownMs) {
    return { alerts, discord: { sent: false, reason: 'cooldown' } };
  }
  const discord = await sendDiscordAlert(alerts);
  activeAlertKey = key;
  lastAlertAt = Date.now();
  return { alerts, discord };
}
