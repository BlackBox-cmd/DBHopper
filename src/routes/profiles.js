import express from 'express';
import { getDatabase } from '../lib/database.js';
import { testConnection } from '../lib/mysql.js';
import { decrypt, encrypt } from '../lib/security.js';
import { logEvent } from '../services/auditLog.js';
import { setAuditContext } from '../lib/auditMiddleware.js';

const router = express.Router();
const selectProfiles = `SELECT id, name,
  host, port, username, database_name AS database, ssl, encrypted_password,
  target_host AS targetHost, target_port AS targetPort, target_username AS targetUsername,
  target_database_name AS targetDatabase, target_ssl AS targetSsl, target_encrypted_password,
  created_at AS createdAt, updated_at AS updatedAt
  FROM connection_profiles`;

export function canAccessProfile(user, profileId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const profile = getDatabase().prepare('SELECT created_by_user_id FROM connection_profiles WHERE id = ?').get(profileId);
  return Boolean(profile && profile.created_by_user_id === user.id);
}

router.get('/profiles', (req, res) => {
  const query = req.session.user.role === 'admin'
    ? `${selectProfiles} ORDER BY name`
    : `${selectProfiles} WHERE created_by_user_id = ? ORDER BY name`;
  const profiles = getDatabase().prepare(query).all(...(req.session.user.role === 'admin' ? [] : [req.session.user.id])).map(toProfileResponse);
  res.json({ ok: true, profiles });
});

router.post('/profiles', (req, res) => {
  const profile = sanitizeProfile(req.body);
  if (!profile) return res.status(400).json({ ok: false, error: 'A name plus complete source and target connection details are required' });
  try {
    const result = getDatabase().prepare(`INSERT INTO connection_profiles (
      name, host, port, username, database_name, ssl, encrypted_password,
      target_host, target_port, target_username, target_database_name, target_ssl, target_encrypted_password, created_by_user_id
    ) VALUES (
      @name, @sourceHost, @sourcePort, @sourceUsername, @sourceDatabase, @sourceSsl, @sourceEncryptedPassword,
      @targetHost, @targetPort, @targetUsername, @targetDatabase, @targetSsl, @targetEncryptedPassword, @ownerId
    )`).run({ ...profile, ownerId: req.session.user.id });
    const saved = getDatabase().prepare(`${selectProfiles} WHERE id = ?`).get(result.lastInsertRowid);
    setAuditContext(req, 'profile_created', 'profile', result.lastInsertRowid.toString(), 'Profile created', {
      name: profile.name,
    });
    res.status(201).json({ ok: true, profile: toProfileResponse(saved) });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message.includes('UNIQUE') ? 'A profile with that name already exists' : 'Could not save profile' });
  }
});

router.patch('/profiles/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = getDatabase().prepare('SELECT * FROM connection_profiles WHERE id = ?').get(id);
  if (!current || !canAccessProfile(req.session.user, id)) return res.status(404).json({ ok: false, error: 'Profile not found' });
  const profile = sanitizeProfile({
    name: req.body?.name ?? current.name,
    source: mergeConnection(req.body?.source, current, 'source'),
    target: mergeConnection(req.body?.target, current, 'target'),
  });
  if (!profile) return res.status(400).json({ ok: false, error: 'A name plus complete source and target connection details are required' });
  try {
    getDatabase().prepare(`UPDATE connection_profiles SET
      name = @name, host = @sourceHost, port = @sourcePort, username = @sourceUsername,
      database_name = @sourceDatabase, ssl = @sourceSsl, encrypted_password = @sourceEncryptedPassword,
      target_host = @targetHost, target_port = @targetPort, target_username = @targetUsername,
      target_database_name = @targetDatabase, target_ssl = @targetSsl, target_encrypted_password = @targetEncryptedPassword,
      updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ ...profile, id });
    const saved = getDatabase().prepare(`${selectProfiles} WHERE id = ?`).get(id);
    setAuditContext(req, 'profile_updated', 'profile', id.toString(), 'Profile updated', {
      name: profile.name,
    });
    res.json({ ok: true, profile: toProfileResponse(saved) });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message.includes('UNIQUE') ? 'A profile with that name already exists' : 'Could not update profile' });
  }
});

router.delete('/profiles/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!canAccessProfile(req.session.user, id)) return res.status(404).json({ ok: false, error: 'Profile not found' });
  const result = getDatabase().prepare('DELETE FROM connection_profiles WHERE id = ?').run(id);
  if (!result.changes) return res.status(404).json({ ok: false, error: 'Profile not found' });
  setAuditContext(req, 'profile_deleted', 'profile', id.toString(), 'Profile deleted', {});
  res.json({ ok: true });
});

router.post('/profiles/:id/test', async (req, res) => {
  const id = Number(req.params.id);
  const role = req.body?.role || 'source';
  if (role !== 'source' && role !== 'target') return res.status(400).json({ ok: false, error: 'Connection role must be source or target' });
  if (!canAccessProfile(req.session.user, id)) return res.status(404).json({ ok: false, error: 'Profile not found' });
  const connection = getConnectionProfile(id, role);
  if (!connection) return res.status(404).json({ ok: false, error: 'Profile or connection role not found' });
  const result = await testConnection(connection);
  setAuditContext(req, 'profile_tested', 'profile', id.toString(), `Profile ${role} connection tested`, {
    role,
    success: result.ok,
  });
  res.json(result);
});

export function getConnectionProfile(id, role = 'source', user = null) {
  if (role !== 'source' && role !== 'target') return null;
  const row = getDatabase().prepare('SELECT * FROM connection_profiles WHERE id = ?').get(id);
  if (user && (!row || (user.role !== 'admin' && row.created_by_user_id !== user.id))) return null;
  if (!row) return null;
  return role === 'target' ? getTargetConnection(row) : getSourceConnection(row);
}

function safeDecrypt(value) {
  try { return decrypt(value); } catch { return null; }
}

function toProfileResponse(row) {
  const sourcePassword = safeDecrypt(row.encrypted_password);
  const targetPassword = row.target_encrypted_password ? safeDecrypt(row.target_encrypted_password) : null;
  return {
    id: row.id,
    name: row.name,
    source: { host: row.host, port: row.port, user: row.username, password: sourcePassword, database: row.database, ssl: Boolean(row.ssl) },
    target: row.targetHost ? { host: row.targetHost, port: row.targetPort, user: row.targetUsername, password: targetPassword, database: row.targetDatabase, ssl: Boolean(row.targetSsl) } : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mergeConnection(input, current, role) {
  const stored = role === 'target' ? getTargetConnection(current) : getSourceConnection(current);
  return {
    host: input?.host ?? stored?.host,
    port: input?.port ?? stored?.port,
    user: input?.user ?? input?.username ?? stored?.user,
    password: input?.password || stored?.password,
    database: input?.database ?? stored?.database,
    ssl: input?.ssl ?? stored?.ssl,
  };
}

function getSourceConnection(row) {
  return { host: row.host, port: row.port, user: row.username, password: decrypt(row.encrypted_password), database: row.database_name, ssl: Boolean(row.ssl) };
}

function getTargetConnection(row) {
  if (!row.target_host || !row.target_encrypted_password) return null;
  return { host: row.target_host, port: row.target_port, user: row.target_username, password: decrypt(row.target_encrypted_password), database: row.target_database_name, ssl: Boolean(row.target_ssl) };
}

function sanitizeProfile(input = {}) {
  const name = String(input.name || '').trim();
  const source = sanitizeConnection(input.source);
  const target = sanitizeConnection(input.target);
  if (!name || name.length > 120 || !source || !target) return null;
  return {
    name,
    sourceHost: source.host, sourcePort: source.port, sourceUsername: source.user, sourceDatabase: source.database,
    sourceSsl: source.ssl ? 1 : 0, sourceEncryptedPassword: encrypt(source.password),
    targetHost: target.host, targetPort: target.port, targetUsername: target.user, targetDatabase: target.database,
    targetSsl: target.ssl ? 1 : 0, targetEncryptedPassword: encrypt(target.password),
  };
}

function sanitizeConnection(input = {}) {
  const host = String(input.host || '').trim();
  const user = String(input.user || input.username || '').trim();
  const password = String(input.password || '');
  const database = String(input.database || '').trim();
  const port = Number(input.port) || 3306;
  if (!host || host.length > 253 || !user || user.length > 128 || !password || !database || database.length > 128 || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if ([host, user, password, database].some((value) => /[\r\n]/.test(value))) return null;
  return { host, port, user, password, database, ssl: Boolean(input.ssl) };
}

export default router;
