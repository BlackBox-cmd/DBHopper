import session from 'express-session';
import { getDatabase } from './database.js';

export class SqliteSessionStore extends session.Store {
  get(sid, callback) {
    try {
      const row = getDatabase().prepare('SELECT data, expires_at FROM sessions WHERE sid = ?').get(sid);
      if (!row || row.expires_at < Date.now()) {
        if (row) getDatabase().prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
        return callback(null, null);
      }
      callback(null, JSON.parse(row.data));
    } catch (error) { callback(error); }
  }

  set(sid, sessionData, callback = () => {}) {
    try {
      const expiresAt = sessionData.cookie?.expires ? new Date(sessionData.cookie.expires).getTime() : Date.now() + 24 * 60 * 60 * 1000;
      getDatabase().prepare(`INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`).run(sid, JSON.stringify(sessionData), expiresAt);
      callback(null);
    } catch (error) { callback(error); }
  }

  destroy(sid, callback = () => {}) {
    try { getDatabase().prepare('DELETE FROM sessions WHERE sid = ?').run(sid); callback(null); } catch (error) { callback(error); }
  }
}
