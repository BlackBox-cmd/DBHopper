/**
 * Centralized error handling for DBHopper
 * Converts various error types into user-friendly responses with proper logging
 */

import fs from 'fs';

// Error categories and their user-friendly messages
const ERROR_MESSAGES = {
  // Database errors
  SQLITE_ERROR: {
    status: 500,
    userMessage: 'Database operation failed. Please try again.',
    severity: 'error',
  },
  CONSTRAINT_VIOLATION: {
    status: 409,
    userMessage: 'This resource already exists or violates a uniqueness constraint.',
    severity: 'warn',
  },
  NOT_FOUND: {
    status: 404,
    userMessage: 'The requested resource was not found.',
    severity: 'info',
  },

  // Filesystem errors
  ENOENT: {
    status: 500,
    userMessage: 'File or directory not found. Please verify the path.',
    severity: 'warn',
  },
  EACCES: {
    status: 500,
    userMessage: 'Permission denied. Cannot access the requested resource.',
    severity: 'warn',
  },
  EISDIR: {
    status: 400,
    userMessage: 'The specified path is a directory, not a file.',
    severity: 'warn',
  },

  // Network/Connection errors
  ECONNREFUSED: {
    status: 503,
    userMessage: 'Cannot connect to the database server. Please verify the connection details.',
    severity: 'error',
  },
  ETIMEDOUT: {
    status: 504,
    userMessage: 'Connection to the database server timed out.',
    severity: 'warn',
  },
  ENOTFOUND: {
    status: 503,
    userMessage: 'Cannot resolve the database hostname. Please verify the server address.',
    severity: 'error',
  },

  // Validation errors
  VALIDATION_ERROR: {
    status: 400,
    userMessage: 'Invalid input provided. Please check your data and try again.',
    severity: 'info',
  },

  // Authentication/Authorization errors
  AUTH_REQUIRED: {
    status: 401,
    userMessage: 'Authentication is required.',
    severity: 'info',
  },
  FORBIDDEN: {
    status: 403,
    userMessage: 'You do not have permission to perform this action.',
    severity: 'warn',
  },

  // Process errors (mysqldump, mysql, etc.)
  SPAWN_ERROR: {
    status: 500,
    userMessage: 'Failed to execute database operation. The required database client may not be available.',
    severity: 'error',
  },
  PROCESS_FAILED: {
    status: 500,
    userMessage: 'Database operation failed. Please check the server logs for details.',
    severity: 'error',
  },

  // Generic errors
  UNKNOWN_ERROR: {
    status: 500,
    userMessage: 'An unexpected error occurred. Please try again later.',
    severity: 'error',
  },
};

/**
 * Categorize an error and return its classification
 */
export function categorizeError(error) {
  if (!error) return 'UNKNOWN_ERROR';

  // Check error codes first (most specific)
  // Network errors
  if (error.code === 'ECONNREFUSED') return 'ECONNREFUSED';
  if (error.code === 'ETIMEDOUT') return 'ETIMEDOUT';
  if (error.code === 'ENOTFOUND') return 'ENOTFOUND';

  // Filesystem errors
  if (error.code === 'ENOENT') return 'ENOENT';
  if (error.code === 'EACCES') return 'EACCES';
  if (error.code === 'EISDIR') return 'EISDIR';

  // SQLite/Database error codes
  if (error.code === 'SQLITE_CANTOPEN' || error.code === 'SQLITE_ERROR') return 'SQLITE_ERROR';

  // Process errors
  if (error.signal || error.killed) return 'PROCESS_FAILED';

  // Check message content for SQLite constraint violations
  if (error.message?.includes('UNIQUE constraint failed')) return 'CONSTRAINT_VIOLATION';
  if (error.message?.toLowerCase().includes('database')) return 'SQLITE_ERROR';

  // Custom validation errors
  if (error.name === 'ValidationError') return 'VALIDATION_ERROR';

  return 'UNKNOWN_ERROR';
}

/**
 * Format structured log entry
 */
function formatLogEntry(level, errorCategory, error, req, additionalContext = {}) {
  const timestamp = new Date().toISOString();
  const requestId = req.id || 'unknown';
  const method = req.method || 'UNKNOWN';
  const path = req.path || req.url || 'unknown';
  const userId = req.session?.user?.id || 'anonymous';
  const ip = req.ip || 'unknown';

  return {
    timestamp,
    level,
    category: errorCategory,
    requestId,
    method,
    path,
    userId,
    ip,
    message: error?.message || 'Unknown error',
    code: error?.code,
    stack: error?.stack,
    ...additionalContext,
  };
}

/**
 * Log structured error information
 */
export function logError(level, error, req, context = {}) {
  const errorCategory = categorizeError(error);
  const logEntry = formatLogEntry(level, errorCategory, error, req, context);

  // In production, this could be sent to a logging service
  // For now, log to console with consistent format
  console.error(JSON.stringify(logEntry));
}

/**
 * Express error handling middleware
 * Should be attached as the last middleware in the app
 */
export function createErrorHandler() {
  return (err, req, res, next) => {
    // Ensure we have a proper error object
    const error = err instanceof Error ? err : new Error(String(err));
    const errorCategory = categorizeError(error);
    const errorInfo = ERROR_MESSAGES[errorCategory] || ERROR_MESSAGES.UNKNOWN_ERROR;

    // Log the error with full details
    logError(errorInfo.severity, error, req, {
      errorCategory,
      originalStatus: errorInfo.status,
    });

    // Don't leak sensitive error details in responses
    const responseBody = {
      ok: false,
      error: errorInfo.userMessage,
      errorCode: errorCategory,
    };

    // In development, include more details
    if (process.env.NODE_ENV === 'development') {
      responseBody.details = {
        message: error.message,
        code: error.code,
      };
    }

    res.status(errorInfo.status).json(responseBody);
  };
}

/**
 * Async route wrapper to catch errors
 * Usage: router.get('/path', asyncHandler(async (req, res) => { ... }))
 */
export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Custom error class for application errors
 */
export class AppError extends Error {
  constructor(message, code = 'APP_ERROR', status = 500) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validation error class
 */
export class ValidationError extends AppError {
  constructor(message, field = null) {
    super(message, 'VALIDATION_ERROR', 400);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/**
 * Not found error class
 */
export class NotFoundError extends AppError {
  constructor(resource = 'Resource') {
    super(`${resource} not found`, 'NOT_FOUND', 404);
    this.name = 'NotFoundError';
  }
}

/**
 * Authentication error class
 */
export class AuthError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, 'AUTH_REQUIRED', 401);
    this.name = 'AuthError';
  }
}

/**
 * Authorization error class
 */
export class ForbiddenError extends AppError {
  constructor(message = 'Access forbidden') {
    super(message, 'FORBIDDEN', 403);
    this.name = 'ForbiddenError';
  }
}

/**
 * Wrap filesystem operations with error handling
 */
export function safeFileOperation(operation, errorContext = '') {
  try {
    return operation();
  } catch (error) {
    const message = `File operation failed: ${errorContext}`;
    throw new AppError(message, error.code, 500);
  }
}

/**
 * Wrap database operations with error handling
 */
export function safeDatabaseOperation(operation, errorContext = '') {
  try {
    return operation();
  } catch (error) {
    if (error.message?.includes('UNIQUE constraint failed')) {
      throw new AppError('This resource already exists', 'CONSTRAINT_VIOLATION', 409);
    }
    const message = `Database operation failed: ${errorContext}`;
    throw new AppError(message, 'SQLITE_ERROR', 500);
  }
}
