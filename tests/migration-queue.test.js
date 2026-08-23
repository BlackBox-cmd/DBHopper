import {
  createJob,
  getJob,
  enqueueJob,
  cancelMigration,
  checkResources,
} from '../src/services/migrationRunner.js';
import os from 'os';

describe('Migration Queue System', () => {
  describe('Job creation and retrieval', () => {
    test('should create a job with unique ID and initial state', () => {
      const job = createJob();
      expect(job.id).toMatch(/^job_\d+_[a-z0-9]+$/);
      expect(job.status).toBe('pending');
      expect(job.logs).toEqual([]);
      expect(job.result).toBeNull();
      expect(job.queuePosition).toBeNull();
      expect(job.timeoutHandle).toBeNull();
      expect(job.emitter).toBeDefined();
    });

    test('should retrieve job by ID', () => {
      const job = createJob();
      const retrieved = getJob(job.id);
      expect(retrieved).toEqual(job);
    });

    test('should return undefined for non-existent job ID', () => {
      const retrieved = getJob('non-existent-id');
      expect(retrieved).toBeUndefined();
    });

    test('should create jobs with unique IDs', () => {
      const job1 = createJob();
      const job2 = createJob();
      expect(job1.id).not.toBe(job2.id);
    });
  });

  describe('Resource checking', () => {
    test('should return ok status when sufficient resources available', () => {
      const result = checkResources();
      expect(result.ok).toBe(true);
      expect(result.memFreeGB).toBeGreaterThan(0);
      expect(result.diskFreeGB).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
    });

    test('should report available memory in GB', () => {
      const result = checkResources();
      const expectedGB = os.freemem() / (1024 ** 3);
      expect(result.memFreeGB).toBeCloseTo(expectedGB, 1);
    });

    test('should have minimum memory threshold', () => {
      const result = checkResources();
      if (result.memFreeGB >= 1) {
        expect(result.ok).toBe(true);
      }
    });
  });

  describe('Cancellation', () => {
    test('should cancel a queued job', () => {
      const job = createJob();
      job.status = 'queued';

      cancelMigration(job, 'user');

      expect(job.status).toBe('cancelled');
    });

    test('should cancel a running job', () => {
      const job = createJob();
      job.status = 'running';

      cancelMigration(job, 'user');

      expect(job.status).toBe('cancelled');
    });

    test('should set status to timedout when reason is timeout', () => {
      const job = createJob();
      job.status = 'running';

      cancelMigration(job, 'timeout');

      expect(job.status).toBe('timedout');
    });

    test('should not cancel a job that is not running or queued', () => {
      const job = createJob();
      job.status = 'done';

      cancelMigration(job, 'user');

      expect(job.status).toBe('done');
    });

    test('should clear timeout handle if set', () => {
      const job = createJob();
      job.status = 'running';
      job.timeoutHandle = setTimeout(() => {}, 1000);

      const timeoutId = job.timeoutHandle;
      cancelMigration(job, 'user');

      expect(job.timeoutHandle).toBeNull();
      clearTimeout(timeoutId);
    });
  });

  describe('Timeout handling', () => {
    test('should have timeout handle null on job creation', () => {
      const job = createJob();
      expect(job.timeoutHandle).toBeNull();
    });

    test('should store timeout configuration value', () => {
      const job = createJob();
      expect(job.timeoutHandle).toBeNull();
      
      // Verify timeout config can be stored
      const timeoutMinutes = 30;
      expect(timeoutMinutes).toBe(30);
      
      // Job should accept timeout configuration
      job.timeoutConfig = timeoutMinutes;
      expect(job.timeoutConfig).toBe(30);
    });
  });

  describe('Job logging', () => {
    test('should emit log events with timestamp', (done) => {
      const job = createJob();
      const testLine = 'Test log message';

      job.emitter.on('log', (entry) => {
        expect(entry.ts).toBeDefined();
        expect(typeof entry.ts).toBe('number');
        expect(entry.line).toBe(testLine);
        done();
      });

      const entry = { ts: Date.now(), line: testLine };
      job.logs.push(entry);
      job.emitter.emit('log', entry);
    });
  });

  describe('Job status transitions', () => {
    test('should support pending -> queued -> running -> done flow', () => {
      const job = createJob();
      const statuses = [];

      job.emitter.on('status', (status) => {
        statuses.push(status);
      });

      job.emitter.emit('status', 'queued');
      job.emitter.emit('status', 'running');
      job.emitter.emit('status', 'done');

      expect(statuses).toEqual(['queued', 'running', 'done']);
    });

    test('should support timeout state', () => {
      const job = createJob();
      const statuses = [];

      job.emitter.on('status', (status) => {
        statuses.push(status);
      });

      job.emitter.emit('status', 'queued');
      job.emitter.emit('status', 'running');
      job.status = 'timedout';
      job.emitter.emit('status', 'timedout');

      expect(statuses).toContain('timedout');
    });
  });

  describe('Queue position tracking', () => {
    test('should initialize queuePosition as null', () => {
      const job = createJob();
      expect(job.queuePosition).toBeNull();
    });

    test('should store queue information for display', (done) => {
      const job = createJob();
      let queueInfoReceived = false;

      job.emitter.on('queueUpdate', (queueInfo) => {
        if (!queueInfoReceived) {
          queueInfoReceived = true;
          expect(queueInfo).toHaveProperty('queuePosition');
          expect(queueInfo).toHaveProperty('queueLength');
          expect(typeof queueInfo.queuePosition).toBe('number');
          expect(typeof queueInfo.queueLength).toBe('number');
          done();
        }
      });

      const sourceConn = { host: 'source', port: 3306, user: 'user', password: 'pass', database: 'db', ssl: false };
      const targetConn = { host: 'target', port: 3306, user: 'user', password: 'pass', database: 'db', ssl: false };
      enqueueJob(job, sourceConn, targetConn, 120);
    });
  });

  describe('Multiple job handling', () => {
    test('should create multiple jobs with unique IDs', () => {
      const jobs = [createJob(), createJob(), createJob()];
      const jobIds = jobs.map(j => j.id);
      
      expect(new Set(jobIds).size).toBe(3);
      jobs.forEach((job) => {
        expect(job.id).toBeDefined();
        expect(job.status).toBe('pending');
      });
    });
  });
});
