import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import os from 'os';

let testDb;

beforeAll(async () => {
  // Initialize test database
  process.env.DB_PATH = path.join(os.tmpdir(), `test-dryrun-${Date.now()}.db`);
  const { initializeDatabase } = await import('../src/lib/database.js');
  testDb = initializeDatabase();
});

afterAll(async () => {
  // Clean up test database
  if (process.env.DB_PATH && fs.existsSync(process.env.DB_PATH)) {
    try {
      fs.unlinkSync(process.env.DB_PATH);
    } catch (e) {
      // Ignore cleanup errors
    }
  }
});

describe('Dry-Run Mode - Phase 3.C', () => {
  describe('Job Creation with isDryRun Flag', () => {
    it('should create a regular job with isDryRun = false', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const job = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', false);
      expect(job.isDryRun).toBe(false);
      expect(job.status).toBe('pending');
      expect(job.id).toBeDefined();
    });

    it('should create a dry-run job with isDryRun = true', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const job = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      expect(job.isDryRun).toBe(true);
      expect(job.status).toBe('pending');
      expect(job.tempFilePath).toBeNull();
    });

    it('should initialize startTime for tracking elapsed time', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const job = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      expect(job.startTime).toBeDefined();
      expect(typeof job.startTime).toBe('number');
    });

    it('should distinguish between dry-run and real jobs', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const dryRun = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      const real = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', false);
      expect(dryRun.isDryRun).toBe(true);
      expect(real.isDryRun).toBe(false);
    });
  });

  describe('Risk Assessment Logic', () => {
    it('should classify low-risk migration', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: 50 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBe('low');
      expect(result.canPromote).toBe(true);
    });

    it('should classify medium-risk migration (100-1000 MB)', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 10, rowCount: 10000, estimatedSize: 500 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBe('medium');
      expect(result.warnings.some(w => w.type === 'medium_transfer')).toBe(true);
    });

    it('should classify high-risk migration (1-10 GB)', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 50, rowCount: 1000000, estimatedSize: 5 * 1024 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBe('high');
      expect(result.warnings.some(w => w.type === 'large_transfer')).toBe(true);
    });

    it('should classify critical-risk migration (>10 GB)', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 100, rowCount: 10000000, estimatedSize: 15 * 1024 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBe('critical');
      expect(result.blockedReason).toBeDefined();
      expect(result.canPromote).toBe(false);
    });

    it('should flag risk when target has existing data', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: 50 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 5, rowCount: 1000, estimatedSize: 100 * 1024 * 1024, hasExistingData: true },
        { criticalIssues: [], issues: [] }
      );
      expect(['medium', 'high', 'critical']).toContain(result.riskLevel);
      expect(result.warnings.some(w => w.type === 'target_has_data')).toBe(true);
    });

    it('should detect data loss risks from critical issues', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: 50 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 5, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: ['Column user_id will be dropped'], issues: [] }
      );
      expect(result.riskLevel).toBe('critical');
      expect(result.warnings.some(w => w.type === 'data_loss_risk')).toBe(true);
    });

    it('should detect type downgrades', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: 50 * 1024 * 1024 },
        { charset: 'utf8mb4', tableCount: 5, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [{ type: 'type_downgrade', message: 'BIGINT → INT' }] }
      );
      expect(result.warnings.some(w => w.type === 'type_downgrade')).toBe(true);
    });

    it('should detect charset mismatches', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: 50 * 1024 * 1024 },
        { charset: 'latin1', tableCount: 5, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.warnings.some(w => w.type === 'charset_mismatch')).toBe(true);
    });
  });

  describe('Dry-Run Database Functions', () => {
    it('should create and retrieve dry-run results', async () => {
      const { createDryRunRecord, updateDryRunResults, getDryRunResults } = await import('../src/lib/database.js');
      const jobId = `test-job-${Date.now()}`;
      createDryRunRecord(jobId, null);

      updateDryRunResults(jobId, {
        sourceSize: 1024 * 1024,
        targetEstimate: 1024 * 1024 * 1.1,
        rowCount: 100,
        elapsedTime: 5000,
        riskLevel: 'low',
        warnings: [{ type: 'info', message: 'Test' }],
      });

      const result = getDryRunResults(jobId);
      expect(result.job_id).toBe(jobId);
      expect(result.source_size_bytes).toBe(1024 * 1024);
      expect(result.risk_level).toBe('low');
      expect(Array.isArray(result.warnings)).toBe(true);
    });

    it('should confirm dry-run results', async () => {
      const { createDryRunRecord, confirmDryRun, getDryRunResults } = await import('../src/lib/database.js');
      const jobId = `test-confirm-${Date.now()}`;
      createDryRunRecord(jobId, null);
      confirmDryRun(jobId, 'test-user');

      const result = getDryRunResults(jobId);
      expect(result.user_confirmed).toBe(1);
      expect(result.confirmed_by).toBe('test-user');
    });

    it('should parse JSON warnings correctly', async () => {
      const { createDryRunRecord, updateDryRunResults, getDryRunResults } = await import('../src/lib/database.js');
      const jobId = `test-warnings-${Date.now()}`;
      createDryRunRecord(jobId, null);

      const warnings = [
        { type: 'w1', severity: 'high', message: 'Warning 1' },
        { type: 'w2', severity: 'medium', message: 'Warning 2' },
      ];

      updateDryRunResults(jobId, { sourceSize: 1000, riskLevel: 'medium', warnings });
      const result = getDryRunResults(jobId);

      expect(Array.isArray(result.warnings)).toBe(true);
      expect(result.warnings.length).toBe(2);
      expect(result.warnings[0].type).toBe('w1');
    });
  });

  describe('Job Status Management', () => {
    it('should support dry-run job creation', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const job = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      expect(job.isDryRun).toBe(true);
      expect(job.status).toBe('pending');
    });

    it('should support dry-run status tracking', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const dryRun = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      const real = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', false);
      expect(dryRun.isDryRun).toBe(true);
      expect(real.isDryRun).toBe(false);
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty database dry-run', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0 },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: 0, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBe('low');
      expect(result.warnings.length).toBe(0);
    });

    it('should handle null/undefined metadata gracefully', async () => {
      const { assessRiskLevel } = await import('../src/services/riskAssessment.js');
      const result = await assessRiskLevel(
        { charset: 'utf8mb4', tableCount: 5, rowCount: 100, estimatedSize: null },
        { charset: 'utf8mb4', tableCount: 0, rowCount: 0, estimatedSize: undefined, hasExistingData: false },
        { criticalIssues: [], issues: [] }
      );
      expect(result.riskLevel).toBeDefined();
      expect(result.canPromote).toBeDefined();
    });

    it('should generate reasonable size estimates', async () => {
      const { createDryRunRecord, updateDryRunResults, getDryRunResults } = await import('../src/lib/database.js');
      const jobId = `test-estimate-${Date.now()}`;
      createDryRunRecord(jobId, null);

      const sourceSize = 100 * 1024 * 1024;
      updateDryRunResults(jobId, {
        sourceSize,
        targetEstimate: sourceSize * 1.1,
        rowCount: 50000,
        elapsedTime: 10000,
        riskLevel: 'low',
      });

      const result = getDryRunResults(jobId);
      expect(result.target_size_estimate_bytes).toBe(sourceSize * 1.1);
      expect(result.target_size_estimate_bytes > result.source_size_bytes).toBe(true);
    });
  });

  describe('Integration - Dry-Run Workflow', () => {
    it('should support full dry-run lifecycle', async () => {
      const { createJob } = await import('../src/services/migrationRunner.js');
      const { createDryRunRecord, updateDryRunResults, confirmDryRun, getDryRunResults } = await import('../src/lib/database.js');

      // 1. Create dry-run job
      const job = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', true);
      expect(job.isDryRun).toBe(true);

      // 2. Record results
      createDryRunRecord(job.id, null);
      updateDryRunResults(job.id, {
        sourceSize: 100 * 1024 * 1024,
        targetEstimate: 110 * 1024 * 1024,
        rowCount: 50000,
        elapsedTime: 5000,
        riskLevel: 'low',
        warnings: [],
      });

      // 3. Confirm
      confirmDryRun(job.id, 'test-user');

      // 4. Verify
      const results = getDryRunResults(job.id);
      expect(results.user_confirmed).toBe(1);
      expect(results.risk_level).toBe('low');

      // 5. Create real job for promotion
      const realJob = createJob(null, 'localhost', 'source_db', 'localhost', 'target_db', false);
      expect(realJob.isDryRun).toBe(false);
    });
  });
});
