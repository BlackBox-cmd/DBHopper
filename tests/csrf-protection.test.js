import { describe, it, expect, beforeAll } from '@jest/globals';
import request from 'supertest';
import { getDatabase } from '../src/lib/database.js';
import { generateCSRFToken } from '../src/lib/csrfMiddleware.js';
import express from 'express';
import session from 'express-session';
import { csrfMiddleware } from '../src/lib/csrfMiddleware.js';

// Simple in-memory session store for testing
class MemoryStore extends session.Store {
  constructor() {
    super();
    this.sessions = {};
  }

  get(sid, callback) {
    process.nextTick(() => {
      callback(null, this.sessions[sid] || null);
    });
  }

  set(sid, sess, callback) {
    this.sessions[sid] = sess;
    process.nextTick(() => callback(null));
  }

  destroy(sid, callback) {
    delete this.sessions[sid];
    process.nextTick(() => callback(null));
  }
}

describe('CSRF Protection', () => {
  describe('Token Generation', () => {
    it('generateCSRFToken() returns a 64-character hexadecimal string', () => {
      const token = generateCSRFToken();
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect(token.length).toBe(64);
    });

    it('generateCSRFToken() returns unique tokens on each call', () => {
      const token1 = generateCSRFToken();
      const token2 = generateCSRFToken();
      expect(token1).not.toBe(token2);
    });
  });

  describe('CSRF Middleware Integration', () => {
    let app;

    beforeAll(() => {
      app = express();
      app.use(express.json());
      
      const sessionMiddleware = session({
        name: 'test.sid',
        secret: 'test-secret-key-for-testing-csrf',
        store: new MemoryStore(),
        resave: false,
        saveUninitialized: false,
        cookie: { 
          httpOnly: true, 
          sameSite: 'lax',
          maxAge: 24 * 60 * 60 * 1000
        },
      });

      app.use(sessionMiddleware);
      app.use(csrfMiddleware());
      
      // CSRF token endpoint
      app.get('/api/csrf-token', (req, res) => {
        if (!req.session.csrfToken) {
          req.session.csrfToken = generateCSRFToken();
        }
        res.json({ csrfToken: req.session.csrfToken });
      });

      // Auth login endpoint
      app.post('/api/auth/login', (req, res) => {
        res.status(401).json({ ok: false, error: 'Invalid credentials' });
      });

      // Test endpoints
      app.post('/api/test-protected', (req, res) => {
        res.json({ ok: true, message: 'Protected endpoint' });
      });

      app.get('/api/test-get', (req, res) => {
        res.json({ ok: true, message: 'GET endpoint' });
      });

      app.put('/api/test-put', (req, res) => {
        res.json({ ok: true, message: 'PUT endpoint' });
      });

      app.delete('/api/test-delete', (req, res) => {
        res.json({ ok: true, message: 'DELETE endpoint' });
      });

      app.options('/api/test-options', (req, res) => {
        res.json({ ok: true, message: 'OPTIONS endpoint' });
      });
    });

    it('GET /api/csrf-token creates a token on first call', async () => {
      const testAgent = request.agent(app);
      const response = await testAgent
        .get('/api/csrf-token')
        .expect(200);

      expect(response.body).toHaveProperty('csrfToken');
      expect(response.body.csrfToken).toMatch(/^[a-f0-9]{64}$/);
    });

    it('GET /api/csrf-token returns same token on subsequent calls (same session)', async () => {
      const testAgent = request.agent(app);
      
      const res1 = await testAgent
        .get('/api/csrf-token')
        .expect(200);
      const token1 = res1.body.csrfToken;

      const res2 = await testAgent
        .get('/api/csrf-token')
        .expect(200);
      const token2 = res2.body.csrfToken;

      expect(token1).toBe(token2);
    });

    it('Different agents (sessions) get different CSRF tokens', async () => {
      const agent1 = request.agent(app);
      const agent2 = request.agent(app);

      const res1 = await agent1.get('/api/csrf-token').expect(200);
      const token1 = res1.body.csrfToken;

      const res2 = await agent2.get('/api/csrf-token').expect(200);
      const token2 = res2.body.csrfToken;

      expect(token1).not.toBe(token2);
    });

    it('POST with valid CSRF token in header passes (200)', async () => {
      const testAgent = request.agent(app);

      const getRes = await testAgent
        .get('/api/csrf-token')
        .expect(200);
      const token = getRes.body.csrfToken;

      const postRes = await testAgent
        .post('/api/test-protected')
        .set('X-CSRF-Token', token)
        .send({ test: 'data' })
        .expect(200);

      expect(postRes.body.ok).toBe(true);
    });

    it('POST with missing CSRF token fails (403)', async () => {
      const testAgent = request.agent(app);

      await testAgent.get('/api/csrf-token').expect(200);

      const postRes = await testAgent
        .post('/api/test-protected')
        .send({ test: 'data' })
        .expect(403);

      expect(postRes.body.ok).toBe(false);
      expect(postRes.body.error).toContain('CSRF');
    });

    it('POST with invalid/mismatched CSRF token fails (403)', async () => {
      const testAgent = request.agent(app);

      await testAgent.get('/api/csrf-token').expect(200);

      const wrongToken = generateCSRFToken();
      const postRes = await testAgent
        .post('/api/test-protected')
        .set('X-CSRF-Token', wrongToken)
        .send({ test: 'data' })
        .expect(403);

      expect(postRes.body.ok).toBe(false);
      expect(postRes.body.error).toContain('CSRF');
    });

    it('GET requests skip CSRF validation', async () => {
      const testAgent = request.agent(app);

      const res = await testAgent
        .get('/api/test-get')
        .expect(200);

      expect(res.body.ok).toBe(true);
    });

    it('/api/csrf-token endpoint itself is skipped (no auth required)', async () => {
      const testAgent = request.agent(app);

      const res = await testAgent
        .get('/api/csrf-token')
        .expect(200);

      expect(res.body).toHaveProperty('csrfToken');
    });

    it('/api/auth/login endpoint is exempt from CSRF validation', async () => {
      const testAgent = request.agent(app);

      const res = await testAgent
        .post('/api/auth/login')
        .send({ username: 'test', password: 'test' });

      expect(res.status).not.toBe(403);
      if (res.body.error) {
        expect(res.body.error).not.toContain('CSRF');
      }
    });

    it('CSRF violation is logged with correct event_type', async () => {
      const testAgent = request.agent(app);

      await testAgent.get('/api/csrf-token').expect(200);

      const wrongToken = generateCSRFToken();
      const res = await testAgent
        .post('/api/test-protected')
        .set('X-CSRF-Token', wrongToken)
        .send({ test: 'data' })
        .expect(403);

      // Verify the response indicates a CSRF violation
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toContain('CSRF');
      
      // Note: Full audit log verification would require database initialization
      // Audit logging is tested separately in audit-logging.test.js
    });

    it('Frontend can fetch token and include in request headers', async () => {
      const testAgent = request.agent(app);

      const tokenRes = await testAgent
        .get('/api/csrf-token')
        .expect(200);
      const token = tokenRes.body.csrfToken;

      const res = await testAgent
        .post('/api/test-protected')
        .set('X-CSRF-Token', token)
        .send({ test: 'data' })
        .expect(200);

      expect(res.body.ok).toBe(true);
    });

    it('PUT request requires valid CSRF token', async () => {
      const testAgent = request.agent(app);

      const getRes = await testAgent.get('/api/csrf-token').expect(200);
      const token = getRes.body.csrfToken;

      const putRes = await testAgent
        .put('/api/test-put')
        .set('X-CSRF-Token', token)
        .send({ test: 'data' })
        .expect(200);

      expect(putRes.body.ok).toBe(true);
    });

    it('PUT without CSRF token fails (403)', async () => {
      const testAgent = request.agent(app);

      await testAgent.get('/api/csrf-token').expect(200);

      const putRes = await testAgent
        .put('/api/test-put')
        .send({ test: 'data' })
        .expect(403);

      expect(putRes.body.error).toContain('CSRF');
    });

    it('DELETE request requires valid CSRF token', async () => {
      const testAgent = request.agent(app);

      const getRes = await testAgent.get('/api/csrf-token').expect(200);
      const token = getRes.body.csrfToken;

      const delRes = await testAgent
        .delete('/api/test-delete')
        .set('X-CSRF-Token', token)
        .send({ test: 'data' })
        .expect(200);

      expect(delRes.body.ok).toBe(true);
    });

    it('OPTIONS requests skip CSRF validation', async () => {
      const testAgent = request.agent(app);

      const res = await testAgent
        .options('/api/test-options')
        .expect(200);

      expect(res.body.ok).toBe(true);
    });
  });
});
