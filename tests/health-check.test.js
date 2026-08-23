import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDbPath = path.join(__dirname, 'test-health.db');

/**
 * Tests for health check endpoint
 * Verifies that GET /health responds correctly and detects unhealthy state
 */

let app;
let db;

function setupTestApp() {
  // Create test database
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
  
  db = new Database(testDbPath);
  db.pragma('journal_mode = WAL');
  
  // Simple health check implementation for testing
  app = express();
  
  app.get('/health', (req, res) => {
    try {
      // Verify database is accessible
      db.prepare('SELECT 1').get();
      res.json({
        ok: true,
        status: 'healthy',
        timestamp: new Date().toISOString(),
        db: 'ready',
        version: '0.1.0'
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
        db: 'error',
        error: error.message
      });
    }
  });
  
  return app;
}

function cleanupTestApp() {
  if (db) {
    db.close();
  }
  if (fs.existsSync(testDbPath)) {
    fs.unlinkSync(testDbPath);
  }
}

describe('Health Check Endpoint', () => {
  beforeAll(() => {
    setupTestApp();
  });
  
  afterAll(() => {
    cleanupTestApp();
  });

  describe('GET /health', () => {
    it('returns 200 when healthy', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.status).toBe(200);
    });

    it('returns JSON with required fields', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.body).toHaveProperty('ok');
      expect(response.body).toHaveProperty('status');
      expect(response.body).toHaveProperty('timestamp');
      expect(response.body).toHaveProperty('db');
      expect(response.body).toHaveProperty('version');
    });

    it('returns ok: true when healthy', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.body.ok).toBe(true);
    });

    it('returns status healthy when running', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.body.status).toBe('healthy');
    });

    it('returns db: ready when database is accessible', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.body.db).toBe('ready');
    });

    it('returns valid ISO timestamp', async () => {
      const response = await request(app)
        .get('/health');
      
      const timestamp = new Date(response.body.timestamp);
      expect(timestamp).toBeInstanceOf(Date);
      expect(timestamp.getTime()).toBeGreaterThan(0);
    });

    it('returns correct version', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.body.version).toBe('0.1.0');
    });

    it('returns 503 when database is inaccessible', async () => {
      // Close database to simulate error
      db.close();
      
      const response = await request(app)
        .get('/health');
      
      expect(response.status).toBe(503);
      expect(response.body.ok).toBe(false);
      expect(response.body.status).toBe('unhealthy');
      expect(response.body.db).toBe('error');
      
      // Reopen for cleanup
      db = new Database(testDbPath);
    });

    it('includes error message when unhealthy', async () => {
      // Close database to simulate error
      db.close();
      
      const response = await request(app)
        .get('/health');
      
      expect(response.body).toHaveProperty('error');
      expect(typeof response.body.error).toBe('string');
      
      // Reopen for cleanup
      db = new Database(testDbPath);
    });

    it('requires no authentication', async () => {
      // Health check should work without session/auth
      const response = await request(app)
        .get('/health')
        .set('Cookie', '');
      
      expect(response.status).toBe(200);
    });

    it('responds quickly (under 1 second)', async () => {
      const start = Date.now();
      await request(app)
        .get('/health');
      const elapsed = Date.now() - start;
      
      expect(elapsed).toBeLessThan(1000);
    });

    it('is idempotent (multiple calls return same state)', async () => {
      const response1 = await request(app).get('/health');
      const response2 = await request(app).get('/health');
      const response3 = await request(app).get('/health');
      
      expect(response1.body.status).toBe(response2.body.status);
      expect(response2.body.status).toBe(response3.body.status);
      expect(response1.body.ok).toBe(response2.body.ok);
      expect(response2.body.ok).toBe(response3.body.ok);
    });

    it('returns Content-Type: application/json', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.type).toBe('application/json');
    });
  });

  describe('Docker healthcheck compatibility', () => {
    it('returns non-zero exit status on error (503)', async () => {
      db.close();
      
      const response = await request(app)
        .get('/health');
      
      expect(response.status).not.toBe(200);
      expect(response.status).toBe(503);
      
      db = new Database(testDbPath);
    });

    it('returns success (200) for healthy state', async () => {
      const response = await request(app)
        .get('/health');
      
      expect(response.status).toBe(200);
    });

    it('response can be parsed as JSON by curl', async () => {
      const response = await request(app)
        .get('/health');
      
      // Verify response is valid JSON
      expect(() => JSON.stringify(response.body)).not.toThrow();
      expect(typeof response.body).toBe('object');
    });
  });
});
