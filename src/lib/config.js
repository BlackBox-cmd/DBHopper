import 'dotenv/config';
import path from 'path';

const dataDirectory = process.env.DBHOPPER_DATA_DIR || path.resolve('data');

const internalPort = Number(process.env.PORT || 8080);

export const config = {
  // PORT is the container/listening port. DBHOPPER_PORT is intentionally only
  // used by Docker Compose for the external host mapping.
  port: internalPort,
  databasePath: process.env.DBHOPPER_DATABASE_PATH || path.join(dataDirectory, 'dbhopper.sqlite'),
  backupDirectory: process.env.BACKUP_DIR || path.join(dataDirectory, 'backups'),
  sessionSecret: process.env.SESSION_SECRET || 'development-only-session-secret-change-me',
  encryptionKey: process.env.CREDENTIAL_ENCRYPTION_KEY || 'development-only-encryption-key-change-me',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'change-this-strong-password',
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  loginWindowMs: Number(process.env.LOGIN_RATE_WINDOW_MS || 15 * 60 * 1000),
  loginMaxAttempts: Number(process.env.LOGIN_RATE_MAX_ATTEMPTS || 10),
  backupEncryptionKey: process.env.BACKUP_ENCRYPTION_KEY || null,
  maxConcurrentMigrations: Number(process.env.MAX_CONCURRENT_MIGRATIONS || 1),
  maxConcurrentBackups: Number(process.env.MAX_CONCURRENT_BACKUPS || 2),
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || null,
  replicationLagAlertSeconds: Number(process.env.REPLICATION_LAG_ALERT_SECONDS || 300),
  backupStaleHours: Number(process.env.BACKUP_STALE_HOURS || 24),
  alertCooldownMs: Number(process.env.ALERT_COOLDOWN_MS || 15 * 60 * 1000),
};

export function validateProductionConfig() {
  if (process.env.NODE_ENV !== 'production') return;
  const missing = [];
  if (!process.env.SESSION_SECRET) missing.push('SESSION_SECRET');
  if (!process.env.CREDENTIAL_ENCRYPTION_KEY) missing.push('CREDENTIAL_ENCRYPTION_KEY');
  if (!process.env.ADMIN_PASSWORD) missing.push('ADMIN_PASSWORD');
  if (missing.length) throw new Error(`Missing required production environment variables: ${missing.join(', ')}`);
  if (config.sessionSecret.includes('change-me') || config.encryptionKey.includes('change-me')) {
    throw new Error('SESSION_SECRET and CREDENTIAL_ENCRYPTION_KEY must not use placeholder values');
  }
  if (config.adminPassword.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters in production');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('PORT must be a valid TCP port');
}
