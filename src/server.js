import express from 'express';
import http from 'http';
import session from 'express-session';
import { WebSocketServer } from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { version } from './lib/version.js';

import { config, validateProductionConfig } from './lib/config.js';
import { initializeDatabase, getDatabase } from './lib/database.js';
import { SqliteSessionStore } from './lib/sqliteSessionStore.js';
import { requireAuth } from './lib/auth.js';
import { createErrorHandler } from './lib/errorHandler.js';
import { auditLoggingMiddleware } from './lib/auditMiddleware.js';
import { csrfMiddleware } from './lib/csrfMiddleware.js';
import authRouter from './routes/auth.js';
import backupsRouter from './routes/backups.js';
import connectionsRouter from './routes/connections.js';
import migrateRouter, { attachJobSocket } from './routes/migrate.js';
import profilesRouter from './routes/profiles.js';
import settingsRouter from './routes/settings.js';
import adminRouter from './routes/admin.js';
import syncRouter from './routes/sync.js';
import replicationRouter from './routes/replication.js';
import { startScheduler } from './services/scheduler.js';

validateProductionConfig();
initializeDatabase();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const sessionMiddleware = session({
  name: 'dbhopper.sid',
  secret: config.sessionSecret,
  store: new SqliteSessionStore(),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', maxAge: 24 * 60 * 60 * 1000 },
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:",
  });
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(sessionMiddleware);
app.use(auditLoggingMiddleware());
app.use(csrfMiddleware());

// Health check endpoint (no auth required, used by Docker healthcheck)
app.get('/health', (req, res) => {
  try {
    // Verify database is accessible
    getDatabase().prepare('SELECT 1').get();
    res.json({
      ok: true,
      status: 'healthy',
      timestamp: new Date().toISOString(),
      db: 'ready',
      version,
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

app.use('/api', authRouter);
app.use('/api', requireAuth, connectionsRouter, migrateRouter, profilesRouter, backupsRouter, settingsRouter, adminRouter, syncRouter, replicationRouter);
// Serve the SPA index with the version injected from package.json (single source of truth)
const indexPath = path.join(__dirname, 'public', 'index.html');
const indexTemplate = fs.readFileSync(indexPath, 'utf8');
app.get('/', (req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(indexTemplate.replace('{{VERSION}}', version));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// Error handling middleware - must be last
app.use(createErrorHandler());

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, `http://${req.headers.host}`).pathname !== '/ws') return socket.destroy();
  sessionMiddleware(req, {
    getHeader: () => undefined,
    setHeader: () => undefined,
    writeHead: () => undefined,
    end: () => undefined,
  }, (error) => {
    if (error || !req.session?.user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const jobId = url.searchParams.get('jobId');
  if (!jobId) return ws.close(1008, 'jobId query param required');
  attachJobSocket(jobId, ws);
});

startScheduler();
server.listen(config.port, () => {
  console.log(`DBHopper listening on http://localhost:${config.port}`);
});
