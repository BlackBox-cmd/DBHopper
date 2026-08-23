import { getDatabase } from './database.js';
import { verifyPassword } from './security.js';

export function authenticate(username, password) {
  const user = getDatabase().prepare('SELECT id, username, password_hash, role, disabled FROM users WHERE username = ?').get(username);
  if (!user || user.disabled || !verifyPassword(password, user.password_hash)) return null;
  return { id: user.id, username: user.username, role: user.role };
}

export function requireAuth(req, res, next) {
  const sessionUser = req.session?.user;
  if (!sessionUser) return res.status(401).json({ ok: false, error: 'Authentication required' });
  const user = getDatabase().prepare('SELECT id, username, role, disabled FROM users WHERE id = ?').get(sessionUser.id);
  if (!user || user.disabled) {
    return req.session.destroy(() => res.status(401).json({ ok: false, error: 'Authentication required' }));
  }
  req.session.user = { id: user.id, username: user.username, role: user.role };
  next();
}

export function requireAdmin(req, res, next) {
  if (req.session?.user?.role !== 'admin') return res.status(403).json({ ok: false, error: 'Administrator access is required' });
  next();
}

export function invalidateSessionsForUser(userId, exceptSessionId = null) {
  const db = getDatabase();
  const rows = db.prepare('SELECT sid, data FROM sessions').all();
  const remove = db.prepare('DELETE FROM sessions WHERE sid = ?');
  for (const row of rows) {
    try {
      if (JSON.parse(row.data)?.user?.id === userId && row.sid !== exceptSessionId) remove.run(row.sid);
    } catch {
      remove.run(row.sid);
    }
  }
}

export function invalidateAllSessions() {
  getDatabase().prepare('DELETE FROM sessions').run();
}
