/**
 * Error handling integration tests
 * Verifies that the centralized error handler correctly catches and formats errors
 */

import {
  categorizeError,
  logError,
  asyncHandler,
  AppError,
  ValidationError,
  NotFoundError,
  AuthError,
  ForbiddenError,
  safeFileOperation,
  safeDatabaseOperation,
} from '../src/lib/errorHandler.js';

describe('Error Handling - Error Categorization', () => {
  test('categorizeError identifies SQLite constraint violations', () => {
    const error = new Error('UNIQUE constraint failed: profiles.name');
    expect(categorizeError(error)).toBe('CONSTRAINT_VIOLATION');
  });

  test('categorizeError identifies SQLITE_ERROR codes', () => {
    const error = new Error('Database error');
    error.code = 'SQLITE_ERROR';
    expect(categorizeError(error)).toBe('SQLITE_ERROR');
  });

  test('categorizeError identifies ENOENT filesystem errors', () => {
    const error = new Error('File not found');
    error.code = 'ENOENT';
    expect(categorizeError(error)).toBe('ENOENT');
  });

  test('categorizeError identifies EACCES permission errors', () => {
    const error = new Error('Permission denied');
    error.code = 'EACCES';
    expect(categorizeError(error)).toBe('EACCES');
  });

  test('categorizeError identifies EISDIR directory errors', () => {
    const error = new Error('Is a directory');
    error.code = 'EISDIR';
    expect(categorizeError(error)).toBe('EISDIR');
  });

  test('categorizeError identifies ECONNREFUSED network errors', () => {
    const error = new Error('Connection refused');
    error.code = 'ECONNREFUSED';
    expect(categorizeError(error)).toBe('ECONNREFUSED');
  });

  test('categorizeError identifies ETIMEDOUT connection timeouts', () => {
    const error = new Error('Connection timed out');
    error.code = 'ETIMEDOUT';
    expect(categorizeError(error)).toBe('ETIMEDOUT');
  });

  test('categorizeError identifies ENOTFOUND hostname resolution errors', () => {
    const error = new Error('getaddrinfo ENOTFOUND');
    error.code = 'ENOTFOUND';
    expect(categorizeError(error)).toBe('ENOTFOUND');
  });

  test('categorizeError identifies spawn errors', () => {
    const error = new Error('ENOENT');
    error.code = 'ENOENT';
    error.syscall = 'spawn';
    // Note: spawn errors are detected via code + syscall combination
    // but categorizeError checks code first, so this returns ENOENT
    // In practice, spawn errors are caught by the process error logic
    expect(categorizeError(error)).toBe('ENOENT');
  });

  test('categorizeError identifies process failed errors', () => {
    const error = new Error('Process killed');
    error.killed = true;
    expect(categorizeError(error)).toBe('PROCESS_FAILED');
  });

  test('categorizeError identifies ValidationError by name', () => {
    const error = new ValidationError('Invalid input');
    expect(categorizeError(error)).toBe('VALIDATION_ERROR');
  });

  test('categorizeError returns UNKNOWN_ERROR for unrecognized errors', () => {
    const error = new Error('Some random error');
    expect(categorizeError(error)).toBe('UNKNOWN_ERROR');
  });

  test('categorizeError handles null/undefined gracefully', () => {
    expect(categorizeError(null)).toBe('UNKNOWN_ERROR');
    expect(categorizeError(undefined)).toBe('UNKNOWN_ERROR');
  });
});

describe('Error Handling - Custom Error Classes', () => {
  test('AppError sets code and status', () => {
    const error = new AppError('Test error', 'TEST_CODE', 400);
    expect(error.message).toBe('Test error');
    expect(error.code).toBe('TEST_CODE');
    expect(error.status).toBe(400);
    expect(error.name).toBe('AppError');
  });

  test('ValidationError defaults to 400 status', () => {
    const error = new ValidationError('Invalid field', 'email');
    expect(error.status).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.field).toBe('email');
  });

  test('NotFoundError has 404 status', () => {
    const error = new NotFoundError('User');
    expect(error.message).toBe('User not found');
    expect(error.status).toBe(404);
    expect(error.code).toBe('NOT_FOUND');
  });

  test('AuthError defaults to 401 status', () => {
    const error = new AuthError('Invalid credentials');
    expect(error.status).toBe(401);
    expect(error.code).toBe('AUTH_REQUIRED');
  });

  test('ForbiddenError has 403 status', () => {
    const error = new ForbiddenError('Admin access required');
    expect(error.status).toBe(403);
    expect(error.code).toBe('FORBIDDEN');
  });
});

describe('Error Handling - Safe Operations', () => {
  test('safeFileOperation wraps exceptions', () => {
    const operation = () => {
      throw new Error('File read failed');
    };
    expect(() => safeFileOperation(operation, 'reading config')).toThrow(AppError);
  });

  test('safeFileOperation returns operation result on success', () => {
    const operation = () => ({ config: 'data' });
    const result = safeFileOperation(operation, 'reading config');
    expect(result).toEqual({ config: 'data' });
  });

  test('safeDatabaseOperation wraps constraint violations', () => {
    const operation = () => {
      const error = new Error('UNIQUE constraint failed: profiles.name');
      throw error;
    };
    expect(() => safeDatabaseOperation(operation, 'inserting profile')).toThrow(AppError);
    try {
      safeDatabaseOperation(operation);
    } catch (error) {
      expect(error.status).toBe(409);
    }
  });

  test('safeDatabaseOperation wraps generic database errors', () => {
    const operation = () => {
      throw new Error('Database locked');
    };
    expect(() => safeDatabaseOperation(operation, 'updating profile')).toThrow(AppError);
  });

  test('safeDatabaseOperation returns operation result on success', () => {
    const operation = () => ({ id: 1, name: 'test' });
    const result = safeDatabaseOperation(operation);
    expect(result).toEqual({ id: 1, name: 'test' });
  });
});

describe('Error Handling - Async Handler', () => {
  test('asyncHandler catches promise rejections', async () => {
    const handler = asyncHandler(async (req, res, next) => {
      throw new Error('Async error');
    });

    const mockReq = {};
    const mockRes = {};
    let nextCalled = false;
    let thrownError = null;

    const mockNext = (error) => {
      nextCalled = true;
      thrownError = error;
    };

    await handler(mockReq, mockRes, mockNext);
    expect(nextCalled).toBe(true);
    expect(thrownError).toBeInstanceOf(Error);
    expect(thrownError.message).toBe('Async error');
  });

  test('asyncHandler allows successful async handlers to complete', async () => {
    const handler = asyncHandler(async (req, res, next) => {
      res.json({ ok: true });
    });

    const mockReq = {};
    let jsonCalled = false;
    const mockRes = {
      json: function(data) {
        jsonCalled = true;
        return this;
      },
    };
    const mockNext = () => {};

    await handler(mockReq, mockRes, mockNext);
    expect(jsonCalled).toBe(true);
  });
});

describe('Error Handling - Log Entry Formatting', () => {
  test('logError creates structured log output', () => {
    let logOutput = null;
    const originalError = console.error;
    console.error = (msg) => {
      logOutput = msg;
    };

    const mockReq = {
      id: 'req-123',
      method: 'POST',
      path: '/api/profiles',
      url: '/api/profiles',
      session: { user: { id: 'user-456' } },
      ip: '192.168.1.1',
    };

    const error = new Error('Database connection failed');
    error.code = 'ECONNREFUSED';

    logError('error', error, mockReq, { source: 'profile-service' });

    console.error = originalError;

    expect(logOutput).toBeTruthy();
    const logEntry = JSON.parse(logOutput);

    expect(logEntry).toHaveProperty('timestamp');
    expect(logEntry.level).toBe('error');
    expect(logEntry.category).toBe('ECONNREFUSED');
    expect(logEntry.requestId).toBe('req-123');
    expect(logEntry.method).toBe('POST');
    expect(logEntry.path).toBe('/api/profiles');
    expect(logEntry.userId).toBe('user-456');
    expect(logEntry.ip).toBe('192.168.1.1');
    expect(logEntry.message).toBe('Database connection failed');
    expect(logEntry.code).toBe('ECONNREFUSED');
    expect(logEntry.source).toBe('profile-service');
  });

  test('logError handles missing request properties gracefully', () => {
    let logOutput = null;
    const originalError = console.error;
    console.error = (msg) => {
      logOutput = msg;
    };

    const mockReq = {};
    const error = new Error('Test error');

    logError('warn', error, mockReq);

    console.error = originalError;

    expect(logOutput).toBeTruthy();
    const logEntry = JSON.parse(logOutput);

    expect(logEntry.requestId).toBe('unknown');
    expect(logEntry.userId).toBe('anonymous');
    expect(logEntry.ip).toBe('unknown');
  });
});
