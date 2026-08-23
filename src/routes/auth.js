import express from 'express';
import { config } from '../lib/config.js';
import { authenticate } from '../lib/auth.js';
import { getDatabase } from '../lib/database.js';
import { logEvent } from '../services/auditLog.js';
import { setAuditContext } from '../lib/auditMiddleware.js';
import { generateCSRFToken } from '../lib/csrfMiddleware.js';

const router = express.Router();

/**
 * Check and update login rate limit for a given key (IP:username combination).
 * Persists attempts to SQLite to survive container restarts.
 * @param {string} key - Rate limit key (IP:username)
 * @returns {object} { allowed: boolean, retryAfter: number|null }
 */
function checkLoginRateLimit(key) {
  const now = Date.now();
  const db = getDatabase();
  
  // Clean up expired entries for this key
  db.prepare('DELETE FROM rate_limits WHERE key = ? AND expires_at < ?').run(key, now);
  
  // Get current attempt record
  let record = db.prepare('SELECT attempts, window_start, expires_at FROM rate_limits WHERE key = ?').get(key);
  
  if (!record) {
    // No record yet; create a new one
    const expiresAt = now + config.loginWindowMs;
    db.prepare('INSERT INTO rate_limits (key, attempts, window_start, expires_at) VALUES (?, 1, ?, ?)')
      .run(key, now, expiresAt);
    return { allowed: true, retryAfter: null };
  }
  
  // Check if the window has expired
  if (now >= record.expires_at) {
    // Window expired; reset counter
    const newExpiresAt = now + config.loginWindowMs;
    db.prepare('UPDATE rate_limits SET attempts = 1, window_start = ?, expires_at = ? WHERE key = ?')
      .run(now, newExpiresAt, key);
    return { allowed: true, retryAfter: null };
  }
  
  // Window is active; check if limit exceeded
  if (record.attempts >= config.loginMaxAttempts) {
    const retryAfter = Math.ceil((record.expires_at - now) / 1000);
    return { allowed: false, retryAfter };
  }
  
  // Increment attempts
  db.prepare('UPDATE rate_limits SET attempts = attempts + 1 WHERE key = ?').run(key);
  return { allowed: true, retryAfter: null };
}

router.get('/auth/me', (req, res) => {
  res.json({ ok: true, user: req.session?.user || null });
});

router.post('/auth/login', (req, res, next) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ ok: false, error: 'Username and password are required' });
  const key = `${req.ip}:${String(username).toLowerCase()}`;
  
  // Check rate limit
  const { allowed, retryAfter } = checkLoginRateLimit(key);
  if (!allowed) {
    // Log failed login attempt (rate limited)
    logEvent(null, 'failed_login', 'user', username, 'Rate limit exceeded', {}, 429, req);
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ ok: false, error: 'Too many login attempts. Try again later.' });
  }
  
  const user = authenticate(username, password);
  if (!user) {
    // Log failed login attempt (invalid credentials)
    logEvent(null, 'failed_login', 'user', username, 'Invalid credentials', {}, 401, req);
    return res.status(401).json({ ok: false, error: 'Invalid username or password' });
  }
  
  // Successful login; clear rate limit
  getDatabase().prepare('DELETE FROM rate_limits WHERE key = ?').run(key);
  
  req.session.regenerate((error) => {
    if (error) return next(error);
    req.session.user = user;
    req.session.userId = user.id;
    req.session.save((saveError) => {
      if (saveError) return next(saveError);
      // Set audit context for successful login
      setAuditContext(req, 'login', 'user', user.id.toString(), 'User login', {
        username: user.username,
        role: user.role,
      });
      res.json({ ok: true, user });
    });
  });
});

router.post('/auth/logout', (req, res, next) => {
  const userId = req.session?.userId;
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie('dbhopper.sid');
    // Log logout event
    if (userId) {
      logEvent(userId, 'logout', 'user', userId.toString(), 'User logout', {}, 200, req);
    }
    res.json({ ok: true });
  });
});

router.get('/csrf-token', (req, res) => {
  // Generate or retrieve CSRF token for this session
  if (!req.session.csrfToken) {
    req.session.csrfToken = generateCSRFToken();
  }
  res.json({ csrfToken: req.session.csrfToken });
});

export default router;
