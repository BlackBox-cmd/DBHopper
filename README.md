# DBHopper

[![Docker Hub pulls](https://img.shields.io/docker/pulls/blackboxcmd/dbhopper)](https://hub.docker.com/r/blackboxcmd/dbhopper)
[![GitHub Container Registry](https://img.shields.io/badge/ghcr.io-blackbox--cmd/dbhopper-blue)](https://github.com/BlackBox-cmd/dbhopper/pkgs/container/dbhopper)

**Version:** `0.3.1`

DBHopper is a self-hosted MySQL tool for:

- streaming a migration from one MySQL database to another;
- testing database connectivity before a migration;
- saving encrypted connection profiles;
- scheduling compressed MySQL backups with retention; and
- administering the app through one local administrator account.

## Installation

Choose one of these installation methods:

- **Source with npm** — install the project dependencies and run locally with
  Node.js. DBHopper is not currently published as an npm package.
- **Docker** — recommended deployment; includes the `mysql` and `mysqldump`
  clients required for migrations and backups.

See **Local development** below for the source setup, and **Docker quick start**
below for the Docker setup.


## Before you start

- Docker Desktop with Docker Compose
- Network access from the DBHopper container to every MySQL server
- MySQL accounts with the permissions required to read source databases and
  write target databases

> DBHopper does not include a MySQL server. Its SQLite database stores app
> settings, encrypted profile credentials, session data, schedules, and backup
> history. Backup archives are stored alongside it in the persistent volume.

## Docker quick start (Pull from Registry)

The fastest way to get started is to use the automatically built and published
Docker image:

1. Create a local configuration file from the example:

   ```bash
   cp .env.example .env
   ```

   In PowerShell:

   ```powershell
   Copy-Item .env.example .env
   ```

2. Edit `.env` **before the first launch**:

   - Set `ADMIN_USERNAME` and a strong `ADMIN_PASSWORD`.
   - Replace `SESSION_SECRET` and `CREDENTIAL_ENCRYPTION_KEY` with distinct,
     random values. Generate each value with:

     ```bash
     node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
     ```

   - Set `DBHOPPER_PORT` to an available host port. For example,
     `DBHOPPER_PORT=8090` exposes the app at `http://localhost:8090` while the
     container still uses port 8080.

3. Start the app (pulls the latest image from GitHub Container Registry as
   configured in `docker-compose.yml`):

   ```bash
   docker compose up -d
   ```

4. Open `http://localhost:<DBHOPPER_PORT>` and sign in with the administrator
   credentials from `.env`.

5. View startup logs when needed:

   ```bash
   docker compose logs -f dbhopper
   ```

6. Stop the app:

   ```bash
   docker compose down
   ```

   Data persists in the `dbhopper-data` volume and survives container restarts.

### Local Development (Build Locally)

To build and test from source:

1. Follow steps 1–2 above.

2. Build and start the app locally:

   ```bash
   docker compose up -d --build
   ```

   The `--build` flag forces a local build from the `Dockerfile` instead of
   pulling the pre-built image.

3. When finished:

   ```bash
   docker compose down
   ```

## Published Images

DBHopper images are automatically built and published to GitHub Container
Registry (GHCR) and Docker Hub whenever code is pushed to the `master` branch.

**Images:**
- GHCR: `ghcr.io/blackbox-cmd/dbhopper`
- Docker Hub: `blackboxcmd/dbhopper`

**Available tags:**
- `latest` — the most recent build from the `master` branch
- `master` — the most recent build from the `master` branch
- `master-<commit-sha>` — specific commit builds for reproducibility

**Public access:** No authentication required to pull images.

Docker Hub publishing uses the GitHub Actions repository secrets
`DOCKERHUB_USERNAME` (`blackboxcmd`) and `DOCKERHUB_TOKEN`. Never put the token
in the repository or README.

### Using a Specific Image Version

To pin a specific build (recommended for production):

```yaml
# docker-compose.yml
services:
  dbhopper:
    image: blackboxcmd/dbhopper:master-abc1234def5678
    # ... rest of configuration
```

The checked-in Compose file defaults to GHCR. To pull directly from Docker Hub:

```bash
docker pull blackboxcmd/dbhopper:master-abc1234def5678
docker run -d --env-file .env -p 8080:8080 -v dbhopper-data:/data \
  blackboxcmd/dbhopper:master-abc1234def5678
```

### Continuous Deployment

Every push to `master` triggers an automated Docker build:

1. New code is pushed to `master`
2. GitHub Actions runs the `.github/workflows/docker-build.yml` workflow
3. The Docker image is built and tagged with:
   - `latest`
   - `master`
   - `master-<commit-sha>` (for reproducibility)
4. The image is pushed to both GHCR and Docker Hub
5. Within minutes, deployments pulling from either registry can use the new
   version. The checked-in `docker-compose.yml` pulls from GHCR by default.

This ensures your deployment always has access to the latest code without
manual image management.

## Persistence and recovery

Docker Compose creates the named `dbhopper-data` volume and mounts it at
`/data`. It contains:

- `dbhopper.sqlite` — users, sessions, encrypted profiles, schedules, and run
  history;
- `backups/` — compressed `.sql.gz` backup archives; and
- SQLite WAL files while the app is active.

Normal `docker compose stop`, `start`, `restart`, `up --build`, and
container recreation preserve this data. **Do not run** `docker compose down -v`
unless intentionally deleting all DBHopper settings, sessions, and backups.

Keep the encryption key unchanged for as long as saved profiles are needed.
Changing `CREDENTIAL_ENCRYPTION_KEY` makes existing saved passwords impossible
to decrypt.

### Move saved profiles to another host

DBHopper can export and import profiles without moving the whole SQLite
application database:

1. On the old host, open **Settings → Portable profiles** and enter your current
   administrator password to export the profile JSON.
2. Transfer the file securely; it contains encrypted credentials and connection
   metadata.
3. Configure the new host with the **same** `CREDENTIAL_ENCRYPTION_KEY` used on
   the old host. Keep this key in your deployment secret store; do not put it in
   the export file or source control.
4. Sign in on the new host, open **Settings → Portable profiles**, select the
   exported JSON, and enter the administrator password to import it.
5. Test each imported Source and Target connection.

Import adds profiles and rejects name conflicts rather than overwriting existing
profiles. Profile export does not include backup archives, users, sessions, or
schedules. To move the complete DBHopper installation, migrate the `/data`
volume and preserve the same encryption key instead.

## Using DBHopper

### Migrate a database

1. Sign in and open **Migration**.
2. Either enter source and target MySQL connection details, or choose a saved
   migration profile and select **Load profile**.
3. Test both Source and Target connections after entering or loading them.
4. (Optional) Run a **dry-run** first to preview the migration and assess risks.
5. Select **Migrate** to start the transfer.
6. Watch the live log. When the transfer completes, DBHopper compares row
   counts for each table in the source and target.

Loading a saved profile fills its non-secret connection details into the forms.
Its stored passwords remain in the server: profile-based testing and migration
requests reference the profile ID, and DBHopper decrypts the saved credentials
only while it uses that profile. Editing a loaded form switches back to manual
connection mode, so changed visible values cannot silently run with saved
credentials.

The migration is a streamed `mysqldump | mysql` transfer. DBHopper does not
persist the dumped migration data on disk. The target database is not cleared
first; use an empty target or plan for existing data and conflicts.

#### Dry-Run Mode

Before running a live migration, use dry-run mode to preview the operation:

1. After loading or entering connection details, select **Dry-Run**.
2. DBHopper executes `mysqldump` and compares schemas without modifying the
   target database.
3. Review the risk assessment (low/medium/high/critical) and estimated size.
4. If satisfied, return to the Migration page and select **Migrate** to proceed
   with the real transfer.

Dry-run results are stored for reference and can be promoted to a full migration.

#### Migration Verification

After migration completes, verify data integrity:

1. Open **Verification** after a migration finishes.
2. DBHopper checks:
   - Table existence and structure
   - Column names, types, and constraints
   - Indexes and foreign keys
   - Row count and sampled data (checksums)
3. Review the verification report for any discrepancies.
4. Export results as JSON or CSV for documentation.

#### Migration History and Logs

All migrations are recorded with complete logs:

1. Open **History** to view past migrations.
2. Inspect individual migration logs with live reconnection (if interrupted).
3. Export migration records and logs for compliance and troubleshooting.

### Save migration profiles

1. Open **Profiles**.
2. Provide a profile name plus complete **Source** and **Target** MySQL
   connection settings.
3. Save the profile, then use **Test Source** and **Test Target** to verify it.

A migration profile represents a named source-to-target pair. Use **Save as
profile** on the Migration page to copy the currently entered pair to the
profile form for review before saving.

Both passwords are encrypted before storage in SQLite and are excluded from
profile API responses. Existing source-only profiles remain usable for backups,
but must be re-saved with Target details before they can be selected for a
migration.

### Schedule backups

1. Open **Backups**.
2. Choose a saved profile's **Source** connection.
3. Enter a cron expression and retention period in days.
4. Create the schedule.

Each schedule writes compressed `.sql.gz` archives under `/data/backups`.
Backups always use the profile's Source connection; the Target side is not used
for backup operations. Retention removes completed backups and their history
after the configured number of days. Manual **Run now** backups belong to the
selected schedule and follow that schedule's retention policy.

#### Backup Management

- **Download backups:** Click the download icon to retrieve compressed archives
  with optional resume support.
- **View metadata:** See archive size, creation date, and compression ratio.
- **Access control:** Operators can download only their own backups; admins can
  download any backup.
- **Audit trail:** All backup downloads are logged for compliance.

Cron expressions use the format accepted by `node-cron`, for example:

- `0 2 * * *` — every day at 02:00
- `0 */6 * * *` — every six hours
- `0 3 * * 0` — every Sunday at 03:00

The container timezone controls when schedules run. Configure the host/container
timezone according to the deployment environment.

## Replication and backup roadmap

DBHopper treats **replicas** and **backups** as separate recovery and availability
features:

- A **replica** is a one-way, source-to-target MySQL copy intended to stay
  available for reads or failover. Replica targets are managed by DBHopper and
  are not treated as independent writable sources.
- A **backup** is an immutable, point-in-time archive intended for recovery,
  compliance, and restore testing. A backup does not participate in replication.

### Phase 1 decisions

The first replication release follows these boundaries:

- Replication is one-way: **source -> target**.
- One source may have multiple replica targets.
- The initial implementation supports full database replication first; table
  selection and transformations are future extensions.
- Replication is application-managed logical replication. DBHopper will not
  automatically configure MySQL server-level binlog replication in the first
  release because hosted MySQL providers expose different privileges and
  settings.
- Scheduled replication is the initial operating mode. Near-real-time binlog
  replication is a later extension.
- Replica targets are expected to be read-only from DBHopper's perspective.
- A replica run must complete preflight checks and post-copy verification before
  the target is reported healthy.
- Incremental replication must preserve inserts, updates, and deletes. Tables
  that cannot safely support the selected change-detection method must require
  a full resynchronization instead of silently skipping changes.
- Destructive target operations are never implicit. A non-empty target requires
  an explicit confirmation before it can be replaced.

The existing **Sync** feature remains available for general scheduled
source-to-target synchronization. A future replica feature will introduce an
explicit replica lifecycle (create, pause, resume, repair, verify, and remove)
without changing the meaning of existing sync schedules.

### Planned replica concepts

The implementation will use these concepts:

- **Replication group** — one source and its replica policy.
- **Replication target** — one destination database belonging to a group.
- **Replication job** — one initial copy, full resync, incremental run, repair,
  or verification operation.
- **Replication checkpoint** — the durable source position or timestamp used to
  resume incremental work safely.
- **Replication health** — last successful run, lag, verification state, and
  last error for each target.

The first schema change will add these concepts alongside the existing profile,
backup, and sync tables. Existing profiles and schedules will remain
backward-compatible.

### Planned backup concepts

Backups will remain independent from replica targets. The existing local backup
directory is the first destination. Additional destinations such as
S3-compatible object storage may be added later, with per-destination checksum,
retention, and upload status. A backup is fully successful only when every
destination marked as required has been verified.

### Audit Logging

All user actions are logged for compliance and troubleshooting:

- **Login attempts** — successful and failed authentications
- **Profile changes** — create, update, delete operations
- **Migration operations** — start, cancel, complete with status
- **Backup operations** — schedule creation, runs, downloads
- **Settings changes** — configuration updates

Access the audit log via the **Settings** page:

1. Open **Settings**.
2. Click **Audit Log** to view a paginated list of all events.
3. Filter by event type, user, or date range.
4. Export logs as JSON or CSV for external analysis.

Sensitive fields (passwords, encryption keys, tokens) are automatically stripped
from logged details.

### Migration Cancellation

Long-running migrations can be safely cancelled:

1. During a migration, click the **Cancel** button in the live log.
2. DBHopper gracefully terminates both `mysqldump` and `mysql` processes.
3. The cancellation is logged with timestamp and user information.
4. Migration history records the cancellation status for future reference.

### Migration Queuing

Only one migration can run at a time. Subsequent migration requests are queued:

1. Submit a second migration while one is in progress.
2. The UI shows your queue position and estimated wait time.
3. Your migration starts automatically when the current one completes.
4. Queue state persists across application restarts.

### Security Features

- **CSRF Protection:** All state-changing requests are protected by CSRF tokens.
- **Rate Limiting:** Failed login attempts are rate-limited per username and IP.
- **Encrypted Credentials:** Database passwords are encrypted at rest using a
  configurable encryption key.
- **Access Control:** Operator accounts have limited privileges; only admins can
  manage users and global settings.
- **Path Traversal Protection:** Backup download endpoints validate all file
  paths to prevent directory traversal attacks.

### Operations alerts and Discord

DBHopper checks replica health, replication lag, recent backup success, backup
destination failures, and restore failures every five minutes. Set
`DISCORD_WEBHOOK_URL` to a Discord incoming-webhook URL to send alert summaries
to a channel. The webhook URL is a secret: store it only in the deployment
`.env` or secret manager, never in source control. Discord mentions are disabled
in alert payloads. Repeated unchanged alert sets are rate-limited by
`ALERT_COOLDOWN_MS`.

Tune thresholds with `REPLICATION_LAG_ALERT_SECONDS` and `BACKUP_STALE_HOURS`.
The **Send Discord test alert** action sends the current alert set; to verify
configuration before any issues exist, temporarily create a known alert (such
as a short backup-stale threshold) and restore the normal value afterward.

## Environment variables

See `.env.example` for the full list.

| Variable | Purpose |
| --- | --- |
| `DBHOPPER_PORT` | External host port mapped to the container's port 8080. |
| `DBHOPPER_DATA_DIR` | Base directory for SQLite state when not overridden. |
| `DBHOPPER_DATABASE_PATH` | SQLite database location. Use `/data/dbhopper.sqlite` in Docker. |
| `BACKUP_DIR` | Directory for compressed backup archives. Use `/data/backups` in Docker. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Initial administrator credentials, created only if no user exists. |
| `SESSION_SECRET` | Cookie-signing secret; required in production. |
| `CREDENTIAL_ENCRYPTION_KEY` | Encryption secret for saved database passwords; required in production. |
| `COOKIE_SECURE` | Set to `true` only when HTTPS is terminated before DBHopper. |
| `LOGIN_RATE_WINDOW_MS` | Login-attempt window in milliseconds (default: 900000 / 15 minutes). |
| `LOGIN_RATE_MAX_ATTEMPTS` | Maximum failed login attempts per username/IP in the window (default: 10). |

## Local development

A local run needs Node.js 22+ plus `mysql` and `mysqldump` available on `PATH`.
On Windows, use Docker if these MySQL client tools are not installed locally.

```bash
npm install
cp .env.example .env
npm start
```

For local development, choose a non-production `NODE_ENV`; production mode
rejects missing session, encryption, and administrator password configuration.

## Troubleshooting

**`spawn mysqldump ENOENT` or `spawn mysql ENOENT`**  
Run DBHopper with Docker, or install a MySQL client package and ensure both
binaries are on `PATH`.

**Could not reach a MySQL host**  
Confirm hostname, port, credentials, TLS setting, and firewall/security-group
rules. The container, not the browser, must be able to reach the database.

**SSL errors**  
Enable **Require SSL** for the profile or migration connection when the MySQL
provider requires TLS.

**Backup or migration fails after a rebuild**  
Confirm `.env` still contains the same encryption key and that the
`dbhopper-data` Docker volume was not deleted.

## Security notes

- Do not expose DBHopper directly to the public internet.
- Use a strong, unique administrator password and random secrets.
- Prefer an HTTPS reverse proxy and set `COOKIE_SECURE=true` in that setup.
- Create narrowly scoped MySQL accounts for migration and backup operations.
- Treat `/data/backups` as sensitive data; backup archives contain database
  contents.

## License

MIT
