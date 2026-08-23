import { logEvent, getClientIP, getUserAgent } from '../services/auditLog.js';

/**
 * Express middleware that automatically logs requests after they complete.
 * Attaches audit context to req.auditLog if it needs to be customized.
 * Non-blocking synchronous logging.
 */
export function auditLoggingMiddleware() {
  return async (req, res, next) => {
    // Store original response methods
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    
    // Wrap res.json to log after response is sent
    res.json = function(data) {
      // Queue logging (non-blocking)
      if (req.auditLog) {
        logEvent(
          req.session?.userId || null,
          req.auditLog.eventType,
          req.auditLog.resourceType,
          req.auditLog.resourceId,
          req.auditLog.action,
          req.auditLog.details || {},
          res.statusCode,
          req
        );
      }
      return originalJson(data);
    };
    
    // Wrap res.send to log after response is sent
    res.send = function(data) {
      // Queue logging (non-blocking)
      if (req.auditLog) {
        logEvent(
          req.session?.userId || null,
          req.auditLog.eventType,
          req.auditLog.resourceType,
          req.auditLog.resourceId,
          req.auditLog.action,
          req.auditLog.details || {},
          res.statusCode,
          req
        );
      }
      return originalSend(data);
    };
    
    next();
  };
}

/**
 * Set audit context on the request object.
 * This context will be logged when the response is sent.
 * Call this in route handlers before sending the response.
 *
 * @param {Object} req - Express request object
 * @param {string} eventType - Type of event to log
 * @param {string} resourceType - Type of resource affected
 * @param {string|null} resourceId - Identifier of the resource
 * @param {string} action - Description of the action
 * @param {Object} details - Optional event-specific metadata
 */
export function setAuditContext(req, eventType, resourceType, resourceId, action, details = {}) {
  req.auditLog = {
    eventType,
    resourceType,
    resourceId,
    action,
    details,
  };
}
