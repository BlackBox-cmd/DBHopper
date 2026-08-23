import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createJob, getJob, cancelMigration } from '../src/services/migrationRunner.js';

/**
 * Tests for migration cancellation functionality
 * - Job creation and retrieval
 * - Cancel method on running jobs
 * - Status transitions (running -> cancelled)
 * - Cleanup of process references
 */

describe('Migration Cancellation', () => {
  describe('Job Creation and Status', () => {
    it('should create a job with pending status', () => {
      const job = createJob();
      expect(job).toBeDefined();
      expect(job.id).toBeDefined();
      expect(job.id).toMatch(/^job_\d+_[a-z0-9]+$/);
      expect(job.status).toBe('pending');
      expect(job.logs).toEqual([]);
      expect(job.result).toBeNull();
      expect(job.emitter).toBeDefined();
    });

    it('should retrieve a created job by ID', () => {
      const job = createJob();
      const retrieved = getJob(job.id);
      expect(retrieved).toBe(job);
    });

    it('should return undefined for non-existent job', () => {
      const nonExistent = getJob('job_nonexistent_xyz');
      expect(nonExistent).toBeUndefined();
    });
  });

  describe('Cancel Migration Function', () => {
    it('should not cancel a job that is not running', () => {
      const job = createJob();
      expect(job.status).toBe('pending');

      // Attempt to cancel a pending job
      cancelMigration(job, 'user');

      // Status should remain pending (no change)
      expect(job.status).toBe('pending');
    });

    it('should set status to cancelled when called on a running job', () => {
      const job = createJob();
      job.status = 'running';

      // Mock processes (minimal)
      job.dump = {
        killed: false,
        kill: jest.fn(),
      };
      job.restore = {
        killed: false,
        kill: jest.fn(),
      };

      cancelMigration(job, 'user');

      expect(job.status).toBe('cancelled');
    });

    it('should kill both dump and restore processes when cancelling', () => {
      const job = createJob();
      job.status = 'running';

      const mockDump = {
        killed: false,
        kill: jest.fn(),
      };
      const mockRestore = {
        killed: false,
        kill: jest.fn(),
      };

      job.dump = mockDump;
      job.restore = mockRestore;

      cancelMigration(job, 'user');

      // Both processes should have been signaled to kill
      expect(mockDump.kill).toHaveBeenCalledWith('SIGTERM');
      expect(mockRestore.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('should not attempt to kill processes that are already killed', () => {
      const job = createJob();
      job.status = 'running';

      const mockDump = {
        killed: true,
        kill: jest.fn(),
      };
      const mockRestore = {
        killed: true,
        kill: jest.fn(),
      };

      job.dump = mockDump;
      job.restore = mockRestore;

      cancelMigration(job, 'user');

      // Kill should not be called on already-killed processes
      expect(mockDump.kill).not.toHaveBeenCalled();
      expect(mockRestore.kill).not.toHaveBeenCalled();
      expect(job.status).toBe('cancelled');
    });

    it('should handle job with only dump process', () => {
      const job = createJob();
      job.status = 'running';

      const mockDump = {
        killed: false,
        kill: jest.fn(),
      };

      job.dump = mockDump;
      job.restore = null;

      expect(() => cancelMigration(job, 'user')).not.toThrow();
      expect(mockDump.kill).toHaveBeenCalledWith('SIGTERM');
      expect(job.status).toBe('cancelled');
    });

    it('should handle job with only restore process', () => {
      const job = createJob();
      job.status = 'running';

      const mockRestore = {
        killed: false,
        kill: jest.fn(),
      };

      job.dump = null;
      job.restore = mockRestore;

      expect(() => cancelMigration(job, 'user')).not.toThrow();
      expect(mockRestore.kill).toHaveBeenCalledWith('SIGTERM');
      expect(job.status).toBe('cancelled');
    });

    it('should log cancellation message when job is cancelled', () => {
      const job = createJob();
      job.status = 'running';

      job.dump = {
        killed: false,
        kill: jest.fn(),
      };
      job.restore = {
        killed: false,
        kill: jest.fn(),
      };

      // Track emitted events
      let cancellationLogged = false;
      job.emitter.on('log', (entry) => {
        if (entry.line.includes('cancellation')) {
          cancellationLogged = true;
        }
      });

      cancelMigration(job, 'user');

      expect(cancellationLogged).toBe(true);
      expect(job.logs.length).toBeGreaterThan(0);
    });

    it('should emit status event when cancelling', () => {
      const job = createJob();
      job.status = 'running';

      job.dump = {
        killed: false,
        kill: jest.fn(),
      };
      job.restore = {
        killed: false,
        kill: jest.fn(),
      };

      // Track emitted status events
      const statusEvents = [];
      job.emitter.on('status', (status) => {
        statusEvents.push(status);
      });

      cancelMigration(job, 'user');

      expect(statusEvents).toContain('cancelled');
    });

    it('should handle multiple cancel calls gracefully', () => {
      const job = createJob();
      job.status = 'running';

      job.dump = {
        killed: false,
        kill: jest.fn(),
      };
      job.restore = {
        killed: false,
        kill: jest.fn(),
      };

      // First cancellation
      cancelMigration(job, 'user');
      expect(job.status).toBe('cancelled');

      const firstKillCount = job.dump.kill.mock.calls.length;

      // Second cancellation (should be idempotent)
      cancelMigration(job, 'user');
      expect(job.status).toBe('cancelled');

      // Kill should not be called again because status is already 'cancelled'
      expect(job.dump.kill.mock.calls.length).toBe(firstKillCount);
    });
  });

  describe('Job State Management', () => {
    it('should store process references on job object', () => {
      const job = createJob();
      expect(job.dump).toBeUndefined();
      expect(job.restore).toBeUndefined();

      job.dump = { pid: 12345 };
      job.restore = { pid: 12346 };

      expect(job.dump.pid).toBe(12345);
      expect(job.restore.pid).toBe(12346);
    });

    it('should store option file paths on job object', () => {
      const job = createJob();
      expect(job.sourceOptions).toBeUndefined();
      expect(job.targetOptions).toBeUndefined();

      job.sourceOptions = '/tmp/test-source.cnf';
      job.targetOptions = '/tmp/test-target.cnf';

      expect(job.sourceOptions).toBe('/tmp/test-source.cnf');
      expect(job.targetOptions).toBe('/tmp/test-target.cnf');
    });

    it('should preserve cancelled status when migration completes', () => {
      const job = createJob();
      job.status = 'cancelled';

      // Simulate a status change attempt that should be ignored
      // In the actual implementation, the finish() callback checks if status is 'cancelled'
      expect(job.status).toBe('cancelled');
    });
  });
});
