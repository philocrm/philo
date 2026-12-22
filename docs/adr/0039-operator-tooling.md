# 0039 — Operator tooling: backups, upgrades, sign-in factors, audit log

- **Status:** Accepted
- **Date:** 2026-12-22
- **Builds on:** [ADR-0027](0027-tenancy-provider-and-backends.md) (the export
  archive, both databases and file stores),
  [ADR-0029](0029-per-tenant-state.md) (keys live in the database)

## Context

Roadmap phase 18. Philo is self-hosted, so the operator is often the owner
of a small business, not a sysadmin. Today a backup is a shell recipe in
DEPLOYMENT.md that differs by database and file store, nothing tells the
operator a backup is missing or broken, an upgrade is "pull and restart",
sign-in is a password or the operator's identity provider, and admin changes
leave no trace.

The tools self-hosted peers ship set the bar:

- Twenty, Odoo and Plausible offer one-command backups; Ghost and Discourse
  schedule them from the admin screen and keep a set number.
- GitLab, Discourse and Mattermost check the database before migrating and
  show a health page.
- Passkeys and TOTP are expected of any app holding customer data;
  Bitwarden, Ghost and Discourse have both.
- HubSpot, Pipedrive and Twenty keep an audit log of settings and user
  changes, filterable by person.

## Decision

### 18.1 Backups

- **A backup is the export archive** (ADR-0027): one gzipped file with every
  row, every file and the keys, readable by either database and file store.
  One format means one restore path, `philo import`, which already refuses a
  damaged file or an instance in use and is already tested both ways.
- **Taken while Philo runs.** The export reads a snapshot: on SQLite a
  second, read-only connection inside one read transaction (WAL lets writers
  carry on); on Postgres a `REPEATABLE READ, READ ONLY` transaction. File
  deletions wait while a backup runs, so every file the snapshot names is
  still there to copy. `philo export` keeps working on a stopped instance.
- **Where they go is the operator's, not the admin's.** `PHILO_BACKUP_DIR`
  (default `<data dir>/backups`), or with `PHILO_BACKUP_TARGET=s3` the file
  store's bucket under `backups/`. A web admin can't point backups at a new
  place, since that would be a way to send all data elsewhere.
- **The schedule is the admin's.** Settings → Backups: on or off, the local
  hour, and how many to keep (default 7, oldest removed after a good one).
  It shows the last run, its size or its error, the backups held, and a
  "Back up now" button. Backups are not downloadable from the app: the same
  reason as above, and the archive holds the signing keys.
- **Every backup is checked as it is written**: the header, each line, and
  each file's hash are read back before the old ones are pruned.
  `philo verify <file>` does the same for a copy anywhere. An admin is told,
  in the app and by push, when a scheduled backup fails.
- Erasure: a backup still holds a deleted lead until it is pruned. The keep
  count is the stated expiry DEPLOYMENT.md asks operators to have.

### 18.2 Upgrades and health

- Before migrating, Philo refuses to start a database whose migrations are
  newer than its own (a downgrade) and says which version to run.
- Before applying migrations, Philo on SQLite writes a consistent copy of
  the database (`VACUUM INTO`) to `<data dir>/pre-upgrade/` and keeps the last
  three. A full backup can't be used here: the export reads the new tables,
  which don't exist until the migrations run. On Postgres the docs ask for a
  `pg_dump` first.
- `GET /health` stays public and minimal; an admin page shows the version,
  database and file store kind, migrations applied, last backup, job
  heartbeats and whether a newer release exists (one fetch a day to the
  public GitHub releases API, off with `PHILO_UPDATE_CHECK=off`).

### 18.3 Passkeys and TOTP

- WebAuthn passkeys as a second factor or a password replacement; TOTP as a
  second factor with one-time recovery codes. Admins can require a second
  factor for everyone. Accounts signed in through the operator's identity
  provider are left to that provider.

### 18.4 Audit log

- One `audit_events` table: who (the account, kept by name if it is later
  deleted, and the credential: session, API key or connector), what (the
  method and route pattern, such as `PATCH /settings/chat`), the record
  from the path, the names of the fields the change sent, and when.
- Values are never kept, so no secret or personal detail can land in the
  log. Field names say what changed; the setting itself says what it is now.
- Recorded by one middleware after the role guard, for every successful
  change to an admin route, plus a person's own API keys and lead exports.
  A fixed list of action names per route would drift as routes are added;
  the route pattern can't. The row is written after the change, not in its
  transaction: a lost log line must not undo or fail a change already made.
  Not lead edits: the lead timeline already records those. Read-only, admin
  only, kept 365 days by a daily prune.

### 18.5 Translations

- Gets its own ADR when started: it touches every screen and email.

## Consequences

- Restore is `philo import` into a fresh instance; there is no in-place
  restore that could overwrite live data by mistake.
- A large instance writes a large backup: files are inside it, base64.
  That is the cost of one self-contained file. Operators with large file
  stores can keep backups off and use their bucket's own versioning.
- The hosted edition turns scheduled backups off and uses its database's
  point-in-time restore (hosted ADR 0001).

## Order of work

1. **18.1** Snapshot export, backup targets, schedule, settings page,
   `philo backup` and `philo verify`.
2. **18.2** Downgrade guard, pre-migration backup, health page, update check.
3. **18.4** Audit log (before 18.3, so sign-in factor changes are logged).
4. **18.3** Passkeys and TOTP.
