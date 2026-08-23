import crypto from 'crypto';
import { logEvent } from '../services/auditLog.js';

/**
 * Generate a cryptographically secure CSRF token.
 * Returns a 64-character hexadecimal string (32 bytes).
 * @returns {string} CSRF token
 */
export function generateCSRFToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * CSRF middleware factory.
 * Returns a middleware function that validates CSRF tokens and auto-generates
 * tokens on first session access.
 * 
 * Usage: app.use(csrfMiddleware());
 * 
 * @returns {Function} Express middleware function
 */
export function csrfMiddleware() {
  return (req, res, next) => {
    const method = req.method.toUpperCase();
    const path = req.path;

    // Auto-generate token on first session access if it doesn't exist
    if (req.session && !req.session.csrfToken) {
      req.session.csrfToken = generateCSRFToken();
    }

    // Skip CSRF validation for safe methods
    if (method === 'GET' || method === 'OPTIONS') {
      return next();
    }

    // Skip validation for exempt endpoints
    // Check multiple path patterns since middleware can be mounted at different levels
    if (path === '/health' || path === '/csrf-token' || path === '/auth/login' ||
        path.endsWith('/csrf-token') || path.endsWith('/auth/login')) {
      return next();
    }

    // For state-changing requests, validate CSRF token
    const tokenFromHeader = req.headers['x-csrf-token'];
    const tokenFromSession = req.session?.csrfToken;

    if (!tokenFromHeader || tokenFromHeader !== tokenFromSession) {
      // Log CSRF violation (fire and forget, don't wait)
      // Only log if audit logging is available; silent fail if database not initialized
      try {
        logEvent(
          req.session?.userId || null,
          'csrf_violation',
          'system',
          'csrf_check',
          'CSRF token validation failed',
          { requestPath: path, method },
          403,
          req
        ).catch((error) => {
          // Silent fail - audit logging is optional
        });
      } catch (error) {
        // Silent fail - audit logging is optional
      }

      return res.status(403).json({
        ok: false,
        error: 'Invalid or missing CSRF token'
      });
    }

    next();
  };
}

