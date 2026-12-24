import express from 'express';
import { getDatabase } from '../lib/database.js';
import {
  createReplicationGroup,
  getReplicationGroup,
  getAllReplicationGroups,
  addReplicationTarget,
  getReplicationTargets,
  getReplicationHealth,
} from '../lib/database.js';
import { preflightReplica, runReplica } from '../services/replicationRunner.js';
import { collectOperationalAlerts, evaluateOperationalAlerts } from '../services/operationsAlerts.js';

const router = express.Router();

router.get('/replication/groups', (_req, res) => {
  const groups = getAllReplicationGroups().map(enrichGroup);
  res.json({ ok: true, groups });
});

router.get('/replication/alerts', (_req, res) => {
  res.json({ ok: true, alerts: collectOperationalAlerts(), discordConfigured: Boolean(process.env.DISCORD_WEBHOOK_URL) });
});

router.post('/replication/alerts/test-discord', async (_req, res) => {
  try {
    const result = await evaluateOperationalAlerts({ force: true });
    if (!result.discord.sent) return res.status(400).json({ ok: false, error: result.discord.reason === 'not_configured' ? 'DISCORD_WEBHOOK_URL is not configured' : 'There are no current alerts to send' });
    res.json({ ok: true, sent: true });
  } catch (error) {
    res.status(502).json({ ok: false, error: error.message });
  }
});

router.get('/replication/monitoring', (_req, res) => {
  const targets = getDatabase().prepare(`
    SELECT t.id, t.group_id AS groupId, t.target_name AS targetName, t.enabled,
      g.name AS groupName, h.status AS healthStatus, h.lag_seconds AS lagSeconds,
      h.last_error AS lastError, h.last_checked_at AS checkedAt,
      c.source_timestamp AS checkpointAt,
      (SELECT status FROM replication_jobs j WHERE j.target_id = t.id ORDER BY j.id DESC LIMIT 1) AS latestJobStatus,
      (SELECT started_at FROM replication_jobs j WHERE j.target_id = t.id ORDER BY j.id DESC LIMIT 1) AS latestJobAt
    FROM replication_targets t
    JOIN replication_groups g ON g.id = t.group_id
    LEFT JOIN replication_health h ON h.target_id = t.id
    LEFT JOIN replication_checkpoints c ON c.target_id = t.id
    ORDER BY g.name, t.priority, t.target_name
  `).all();
  const backupDestinations = getDatabase().prepare(`
    SELECT d.id, d.name, d.type, d.enabled,
      (SELECT rd.status FROM backup_run_destinations rd WHERE rd.destination_id = d.id ORDER BY rd.id DESC LIMIT 1) AS latestStatus,
      (SELECT rd.error_message FROM backup_run_destinations rd WHERE rd.destination_id = d.id ORDER BY rd.id DESC LIMIT 1) AS lastError,
      (SELECT rd.completed_at FROM backup_run_destinations rd WHERE rd.destination_id = d.id ORDER BY rd.id DESC LIMIT 1) AS lastSuccessAt
    FROM backup_destinations d ORDER BY d.name
  `).all();
  const backupRuns = getDatabase().prepare(`
    SELECT id, status, started_at AS startedAt, finished_at AS finishedAt, file_path AS filePath,
      size_bytes AS sizeBytes FROM backup_runs ORDER BY id DESC LIMIT 20
  `).all();
  res.json({ ok: true, targets, backupDestinations, backupRuns });
});

router.post('/replication/groups', (req, res) => {
  const input = sanitizeGroup(req.body);
  if (!input) return res.status(400).json({ ok: false, error: 'A name, source profile, valid mode, and conflict policy are required' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(input.sourceProfileId);
  if (!profile) return res.status(400).json({ ok: false, error: 'Source profile does not exist' });
  try {
    const group = createReplicationGroup(input.name, input.sourceProfileId, {
      mode: input.mode,
      conflictPolicy: input.conflictPolicy,
      createdByUserId: req.session.user.id,
    });
    res.status(201).json({ ok: true, group: enrichGroup(group) });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message.includes('UNIQUE') ? 'A replication group with that name already exists' : 'Could not create replication group' });
  }
});

router.get('/replication/groups/:id', (req, res) => {
  const group = getReplicationGroup(Number(req.params.id));
  if (!group) return res.status(404).json({ ok: false, error: 'Replication group not found' });
  res.json({ ok: true, group: enrichGroup(group) });
});

router.patch('/replication/groups/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = getReplicationGroup(id);
  if (!current) return res.status(404).json({ ok: false, error: 'Replication group not found' });
  const input = sanitizeGroup({ ...current, ...req.body, sourceProfileId: req.body.sourceProfileId ?? current.source_profile_id, conflictPolicy: req.body.conflictPolicy ?? current.conflict_policy });
  if (!input) return res.status(400).json({ ok: false, error: 'Invalid replication group settings' });
  const profile = getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(input.sourceProfileId);
  if (!profile) return res.status(400).json({ ok: false, error: 'Source profile does not exist' });
  getDatabase().prepare(`UPDATE replication_groups SET name = ?, source_profile_id = ?, mode = ?, conflict_policy = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(input.name, input.sourceProfileId, input.mode, input.conflictPolicy, input.enabled, id);
  res.json({ ok: true, group: enrichGroup(getReplicationGroup(id)) });
});

router.delete('/replication/groups/:id', (req, res) => {
  const result = getDatabase().prepare('DELETE FROM replication_groups WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Replication group not found' });
  res.json({ ok: true });
});

router.post('/replication/groups/:id/targets', (req, res) => {
  const groupId = Number(req.params.id);
  const group = getReplicationGroup(groupId);
  if (!group) return res.status(404).json({ ok: false, error: 'Replication group not found' });
  const targetName = String(req.body?.targetName || req.body?.name || '').trim();
  const profileId = Number(req.body?.profileId);
  const priority = Number(req.body?.priority ?? 0);
  if (!targetName || targetName.length > 120 || !Number.isInteger(profileId) || !Number.isInteger(priority) || priority < 0) {
    return res.status(400).json({ ok: false, error: 'A target name, profile, and non-negative priority are required' });
  }
  if (profileId === group.source_profile_id) return res.status(400).json({ ok: false, error: 'A replica target must use a different profile from its source' });
  if (!getDatabase().prepare('SELECT id FROM connection_profiles WHERE id = ?').get(profileId)) {
    return res.status(400).json({ ok: false, error: 'Target profile does not exist' });
  }
  try {
    const target = addReplicationTarget(groupId, profileId, targetName, priority);
    res.status(201).json({ ok: true, target: enrichTarget(target) });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message.includes('UNIQUE') ? 'This target is already in the replication group' : 'Could not add replication target' });
  }
});

router.get('/replication/groups/:id/targets', (req, res) => {
  if (!getReplicationGroup(Number(req.params.id))) return res.status(404).json({ ok: false, error: 'Replication group not found' });
  res.json({ ok: true, targets: getReplicationTargets(Number(req.params.id)).map(enrichTarget) });
});

router.post('/replication/groups/:groupId/targets/:targetId/preflight', async (req, res) => {
  try {
    const result = await preflightReplica(Number(req.params.groupId), Number(req.params.targetId));
    res.status(result.ok ? 200 : 409).json(result);
  } catch (error) {
    res.status(404).json({ ok: false, error: error.message });
  }
});

router.post('/replication/groups/:groupId/targets/:targetId/run', async (req, res) => {
  try {
    const result = await runReplica(Number(req.params.groupId), Number(req.params.targetId), {
      type: req.body?.type || 'initial',
      allowReplace: req.body?.confirmReplace === true,
      timeoutMinutes: req.body?.timeoutMinutes,
    });
    res.status(202).json({ ok: true, ...result });
  } catch (error) {
    res.status(409).json({ ok: false, error: error.message });
  }
});

router.delete('/replication/targets/:id', (req, res) => {
  const result = getDatabase().prepare('DELETE FROM replication_targets WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Replication target not found' });
  res.json({ ok: true });
});

function sanitizeGroup(input = {}) {
  const name = String(input.name || '').trim();
  const sourceProfileId = Number(input.sourceProfileId ?? input.source_profile_id);
  const mode = input.mode || 'scheduled';
  const conflictPolicy = input.conflictPolicy ?? input.conflict_policy ?? 'source_wins';
  if (!name || name.length > 120 || !Number.isInteger(sourceProfileId) || !['scheduled', 'continuous'].includes(mode) || !['source_wins', 'target_wins', 'skip'].includes(conflictPolicy)) return null;
  return { name, sourceProfileId, mode, conflictPolicy, enabled: input.enabled === false || input.enabled === 0 ? 0 : 1 };
}

function enrichGroup(group) {
  return { ...group, targets: getReplicationTargets(group.id).map(enrichTarget) };
}

function enrichTarget(target) {
  return { ...target, health: getReplicationHealth(target.id) };
}

export default router;
