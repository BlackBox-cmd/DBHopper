# Contributing to DBHopper

Thanks for your interest in contributing to DBHopper! Here's how to get started.

## Development Setup

### Requirements
- **Node.js** 22 or later
- **Docker Desktop** (for local containerized testing)
- **MySQL** 8.0+ (if running without Docker)

### Installation

1. **Clone and install dependencies:**
   ```bash
   git clone https://github.com/your-org/dbhopper.git
   cd dbhopper
   npm install
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` with your test credentials (see file for guidance).

3. **Run locally (watch mode):**
   ```bash
   npm run dev          # Auto-reload on code changes
   npm test             # Run full test suite
   npm test:watch      # Watch mode for tests
   ```

## Local Docker Testing

The fastest way to test the full application with a fresh database:

```bash
docker compose up -d --build
open http://localhost:8080
docker compose logs -f app
docker compose down
```

## Submitting Changes

### Process

1. **Fork** the repository on GitHub
2. **Create a feature branch:**
   ```bash
   git checkout -b feature/my-feature
   git checkout -b fix/my-bugfix
   ```
3. **Make changes** with clear, focused commits
4. **Run tests** to ensure nothing breaks:
   ```bash
   npm test
   ```
5. **Commit with descriptive messages:**
   ```bash
   git commit -m "Add sync scheduling feature"
   ```
6. **Push your branch:**
   ```bash
   git push origin feature/my-feature
   ```
7. **Open a Pull Request** on GitHub with:
   - Clear description of changes
   - Why the change is needed
   - How to test the change
   - Any related issues (e.g., "Fixes #42")

### Testing Requirements

All contributions must:
- ✅ Pass the full test suite: `npm test` (489+ tests)
- ✅ Include tests for new features or bugfixes
- ✅ Not reduce overall test coverage
- ✅ Follow the existing code style

To verify coverage:
```bash
npm test -- --coverage
```

### Code Style

- **Module system:** ESM (import/export only, no CommonJS)
- **Async patterns:** async/await preferred; proper error handling required
- **Variable naming:** Clear, descriptive names (no single letters except loop counters)
- **Comments:** Explain "why", not "what"; code should be self-documenting
- **Security:** Input validation, prepared SQL statements, CSRF tokens, rate limiting
- **Error handling:** Meaningful error messages; no swallowing exceptions

### Security Considerations

When contributing, keep these in mind:

- **SQL Injection:** Always use parameterized queries (no string concatenation)
- **Authentication:** Validate credentials before granting access
- **Secrets:** Never commit credentials, API keys, or sensitive data
- **Input Validation:** Sanitize and validate all user inputs
- **Audit Logging:** Log sensitive operations (migrations, backups, logins)
- **Rate Limiting:** Protect endpoints from abuse (auth, API calls)

## Architecture Overview

```
src/
├── server.js           # Express app & WebSocket setup
├── routes/             # API endpoints (auth, profiles, migrations, etc.)
├── services/           # Business logic (migration runner, sync scheduler, etc.)
├── lib/                # Utilities (config, database, security, middleware)
└── public/             # Frontend (HTML, CSS, JS)
tests/
├── *.test.js          # Jest unit tests (489+ tests)
└── jest.config.js     # Test configuration
docs/
└── *.md               # Architecture, deployment, roadmap
```

## Key Systems

### Authentication
- Local admin login with PBKDF2 hashing
- Session cookies with secure, httpOnly flags
- Rate-limited login (10 attempts / 15 minutes)

### Migrations
- Queue system (max 1 concurrent)
- Dry-run mode with risk assessment
- Incremental sync with conflict detection
- Progress tracking via WebSocket
- History & audit logging

### Backups
- Automated scheduled backups
- Compression (gzip)
- Persistent storage with retention policies
- Download with range request support

### Sync Scheduling
- Cron-based scheduling
- Incremental delta sync
- Conflict resolution strategies
- Real-time progress monitoring

## Questions or Issues?

- **Bug reports:** Open a GitHub issue with reproduction steps
- **Feature requests:** Discuss in GitHub discussions before implementing
- **Questions:** Check existing issues/discussions or ask in a new issue

## Code Review

All PRs will be reviewed by maintainers for:
- ✅ Functionality (does it work as intended?)
- ✅ Quality (clean, readable, follows conventions)
- ✅ Tests (comprehensive coverage, all passing)
- ✅ Security (no vulnerabilities, proper validation)
- ✅ Performance (no regressions, efficient queries)

Constructive feedback is part of the process—don't take it personally!

## Release Process

Releases follow [Keep a Changelog](https://keepachangelog.com/) format:
- **0.1.x:** Bug fixes
- **0.2.x, 0.3.x, ...:** Features
- **1.0.0+:** Stable API guarantee

Version bumps are decided by maintainers based on semver principles.

---

Thank you for contributing to DBHopper! 🚀
