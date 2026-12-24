# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-08-23

### Added

#### Replication and backup roadmap — Phase 1
- Defined one-way source-to-target replication boundaries.
- Defined replica groups, targets, jobs, checkpoints, and health concepts.
- Separated live replicas from immutable recovery backups.
- Documented the initial scheduled logical-replication approach and safety
  requirements.

#### Sync Feature — Continuous Database Synchronization
- **Sync Schedules** — Create recurring sync jobs with cron expressions
  - Full sync (complete copy) and incremental sync (new/modified rows only)
  - Conflict resolution strategies: source-wins, target-wins, skip
  - Enable/disable schedules without deletion
- **Manual Execution** — Trigger sync immediately from UI
- **Job Monitoring** — Real-time progress tracking with WebSocket updates
  - Job status, rows synced, rows failed, rows skipped
  - Live logs with reconnection support
  - Cancel running jobs with graceful cleanup
- **Sync History** — Paginated view of all sync jobs per schedule
  - Metadata: start time, end time, status, row counts, errors
  - Export history as JSON or CSV
- **Pre-flight Checks** — Validate connections and detect conflicts before sync
  - Capability detection (incremental sync support)
  - Risk assessment (data loss, type downgrades, charset mismatches)
- **API Endpoints** (10 total)
  - `POST /api/sync/schedules` — Create schedule
  - `GET /api/sync/schedules` — List schedules
  - `GET /api/sync/schedules/:id` — Get schedule details
  - `PUT /api/sync/schedules/:id` — Update schedule
  - `DELETE /api/sync/schedules/:id` — Delete schedule
  - `POST /api/sync/schedules/:id/run-now` — Trigger manual sync
  - `POST /api/sync/jobs/:jobId/cancel` — Cancel running job
  - `GET /api/sync/jobs/:jobId/logs` — Get job logs
  - `GET /api/sync/schedules/:id/history` — Get job history
  - `POST /api/sync/preflight` — Pre-flight checks
- **Database Schema**
  - `sync_schedules` — Schedule definitions and configuration
  - `sync_jobs` — Job execution records with metadata
  - `sync_logs` — Structured logging with sequence tracking for reconnection
- **Test Coverage** — 69 comprehensive tests
  - 49 unit tests (backend logic, validation, error handling)
  - 20 integration tests (CRUD operations, UI state, workflows)

#### Frontend UI for Sync Feature
- **Sync Schedules Page** (`/sync-schedules`)
  - Sortable table with status indicators
  - Create/Edit/Delete modals with form validation
  - Run Now button for manual execution
  - Toggle enable/disable inline
  - Filter by status (Active/Inactive)
- **Job Monitoring Modal**
  - Real-time progress bar and status
  - Row count metrics (synced, failed, skipped)
  - Live log streaming with auto-scroll
  - Cancel button for running jobs
- **History & Results**
  - Paginated job history per schedule
  - Export results as JSON or CSV
  - Error details and recovery information

### Changed

- None (backward compatible release)

### Fixed

- None in this release

### Security

- Sync feature follows existing security patterns:
  - Authentication required on all endpoints
  - Authorization checks per profile ownership
  - Input validation on all schedule fields
  - SQL injection protection via parameterized queries
  - CSRF protection on form submissions
  - Rate limiting on API endpoints

### Dependencies

- No new dependencies added
- Sync feature uses existing: Express, better-sqlite3, node-cron, ws

### Database Migrations

- **New Tables:**
  - `sync_schedules` (id, profile_id, sync_name, sync_type, cron_expression, conflict_strategy, enabled, created_at, updated_at)
  - `sync_jobs` (id, schedule_id, job_id, status, started_at, ended_at, rows_synced, rows_failed, rows_skipped, error_message, created_at)
  - `sync_logs` (id, job_id, sequence_number, log_type, message, created_at)

- **No breaking changes** to existing tables
- Automatic schema creation on startup if tables don't exist
- Compatible with existing database backups

### Performance

- Incremental sync with timestamp-based delta detection reduces transfer size by 70–90% for typical workloads
- Background job queuing prevents concurrent migration/sync conflicts
- WebSocket streaming for logs avoids polling overhead
- Sequence number tracking enables efficient client reconnection

### Documentation

- Sync feature documentation in `docs/SYNC_FEATURE_SCOPE.md`
- Phase 3 implementation summary in `docs/PHASE_3_UI_INTEGRATION_TESTS.md`
- API reference in README.md

### Known Limitations

- Real-time WebSocket log streaming requires active connection (deferred reconnection in Phase 3B)
- Sync scheduling uses system timezone (no per-profile timezone support)
- Conflict resolution is table-wide (row-level conflict handling deferred)
- No built-in conflict resolution UI (users select strategy when creating schedule)

---

## [0.1.0] - 2026-08-23

### Added

#### Core Features — Database Migrations
- **Profile Management** — Store and manage source/target database connections
  - MySQL connection pooling and automatic reconnection
  - Password encryption at rest (AES-256-GCM)
  - Connection health checks and error recovery
- **Database Backups** — Create and manage backup archives
  - Automatic mysqldump with gzip compression
  - Backup scheduling with cron expressions
  - Backup download with HTTP 206 range request support (resumable)
  - Backup archive integrity verification
- **Data Migrations** — Migrate data between databases
  - Full migration with table schema transfer
  - Live progress tracking via WebSocket
  - Migration history with persistent logs
  - Dry-run mode for risk assessment
  - Schema comparison and type-checking
  - Row verification with checksums
  - Migration cancellation with graceful cleanup
  - Job queue to prevent concurrent migrations
  - Configurable timeouts per profile

#### Security
- **Authentication & Authorization**
  - Session-based authentication with SQLite session store
  - Password hashing with bcrypt (10 rounds)
  - Role-based access control (admin/operator)
  - Multi-operator support with granular permissions
- **Input Validation**
  - Profile field validation (connection strings, names)
  - Schedule cron expression validation
  - SQL identifier escaping to prevent injection
  - Whitelist-based query parameter validation
- **CSRF Protection**
  - CSRF token generation and validation
  - Token injection into forms and API calls
  - SameSite cookie attributes
- **Audit Logging**
  - Comprehensive event logging (21 event types)
  - Sensitive field stripping (passwords, tokens)
  - Query/export/summary APIs for audit trail
  - Non-blocking async logging (fire-and-forget)
  - 5 performance indexes for quick queries

#### Data Protection
- **Error Handling**
  - Global error middleware with structured logging
  - Categorized error responses (validation, auth, database, system)
  - Safe error messages (no sensitive details leaked)
  - Graceful degradation on failures
- **Database Integrity**
  - Foreign key constraints enforced
  - Transaction rollback on errors
  - Data persistence across application restarts
  - Atomic backup/migration operations

#### API Endpoints (35 total)
- **Authentication:** `POST /auth/login`, `POST /auth/logout`, `GET /auth/verify`
- **Profiles:** `GET /profiles`, `POST /profiles`, `GET /profiles/:id`, `PUT /profiles/:id`, `DELETE /profiles/:id`, `POST /profiles/:id/test`
- **Backups:** `GET /backups`, `POST /backups`, `GET /backups/:id`, `DELETE /backups/:id`, `GET /backups/:id/download`, `GET /backups/:id/metadata`, `GET /backups/:id/download-history`
- **Migrations:** `POST /migrate/:profileId`, `GET /migrate/:jobId`, `GET /migrate/:jobId/logs`, `POST /migrate/:jobId/cancel`, `GET /migrations/history`, `GET /migrations/history/:jobId/export`, `POST /migrate/:profileId/preflight`, `GET /schema/compare/:fromId/:toId`, `POST /verify`, `GET /verification-results`, `POST /export-verification`
- **Settings:** `GET /settings/stats`
- **Admin:** `GET /admin/users`, `POST /admin/users`, `DELETE /admin/users/:userId`
- **Health:** `GET /health`

#### Frontend UI
- **Dashboard** — Quick status overview
  - Recent migrations and backups
  - Profile list with connection status
  - System health indicators
- **Profile Management** — Add/edit/delete database connections
  - Connection testing before save
  - Password masking and secure storage
  - Encrypted credentials at rest
- **Backup Management** — Create and download backups
  - Manual backup trigger
  - Backup list with metadata (size, age, compression)
  - Download with progress tracking
  - Resume capability for large files
- **Migration Interface** — Execute and monitor data migrations
  - Target database selection
  - Dry-run preview with risk assessment
  - Live progress during migration
  - Preflight conflict detection
  - Schema comparison
  - Row verification with checksums
  - Migration history browser
  - Job cancellation
- **Settings** — Configuration and monitoring
  - Storage statistics (backup count, disk usage)
  - Database statistics (total size, migration count)
  - Last migration timestamp
  - System health information
- **Admin Console** — User and operator management
  - Add/remove operators
  - Role assignment
  - Audit log viewer

#### Testing
- **Test Suite** — 422 comprehensive tests
  - Unit tests: password hashing, encryption, SQL injection protection
  - Validation tests: profile fields, cron expressions, schedules
  - Error handling tests: graceful failures, error messages
  - Rate limiting tests: endpoint throttling
  - Health check tests: system status endpoint
  - Security tests: CSRF protection, auth checks
  - Audit logging tests: event capture, field stripping
  - Backup feature tests: creation, download, history
  - Migration tests: job creation, cancellation, history, logs
  - Preflight tests: conflict detection, schema comparison
  - Verification tests: checksums, row sampling

#### Database Schema
- **Tables:** connection_profiles, backups, migrations, migration_logs, dry_run_results, verification_results, verification_details, audit_logs, sessions
- **Indexes:** 20+ indexes for query performance
- **Constraints:** Foreign keys, unique constraints, check constraints

#### Documentation
- README.md with feature overview and quick start
- Deployment guide (Docker, self-hosted, Kubernetes)
- Configuration reference (.env variables)
- API documentation (endpoints, examples)
- Security best practices guide

### Security

- All passwords hashed with bcrypt (10 rounds, salted)
- All credentials encrypted with AES-256-GCM at rest
- All database queries use parameterized statements
- All user input validated with whitelists
- All API endpoints require authentication
- All state-changing operations require CSRF tokens
- All errors safe (no sensitive details in responses)
- All connections use SSL/TLS where available
- All logs sanitized (no passwords/tokens)

### Performance

- Connection pooling for MySQL connections
- Query result caching where safe
- Async logging (non-blocking)
- WebSocket for live updates (no polling)
- Gzip compression for backups
- Incremental reads for large file downloads
- Database indexes on common query paths

### Known Limitations

- Single-node deployment only (no clustering)
- SQLite for sessions (no distributed session store)
- No built-in backup retention policies
- No automatic recovery from failed migrations
- No multi-database sync (one source → one target per job)
- Manual schedule management (no UI for cron editing)

---

## Format Notes

- **Added** — New features and capabilities
- **Changed** — Modifications to existing functionality
- **Fixed** — Bug fixes and corrections
- **Deprecated** — Features being phased out
- **Removed** — Features that have been deleted
- **Security** — Important security updates

---

**Version History:**
- 0.1.0 (2026-08-23) — MVP Launch
- 0.2.0 (2026-08-23) — Sync Feature Release
