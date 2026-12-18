# 0027 — A tenancy provider, and pluggable database and file backends

- **Status:** Accepted (phases amended by [0028](0028-async-data-layer.md): the context and async passes are one, per domain)
- **Date:** 2026-12-16
- **Amends:** the "single-tenant, permanently" rule in AGENTS.md, DESIGN.md
  and the README; [ADR-0002](0002-sqlite-over-postgres.md), which chose SQLite
  as the only database; [ADR-0008](0008-lead-details-and-attachments.md)'s
  storage of attachment bytes as SQLite BLOBs, and the wording of its scope
  guardrail.

## Context

Philo was designed as one instance per business, and every part of the server
assumes it: one SQLite file, one settings row, one OIDC issuer and signing
key, one set of VAPID keys, one conversion-hashing salt, one reply domain, and
background jobs (rule sweep, digest, conversion queue) that run once per
process. Services take a `Db` handle as their first argument and reach the
rest through module-level state.

Two needs now press on that. Some operators want Postgres and object storage
because they already run them, or because one SQLite file holding every
attachment grows awkward to back up. And a hosted offering, run outside this
repository, would serve many businesses from a shared pool of servers over
Postgres and S3. Running a fork for hosting would split the code base;
running one process per customer does not scale. Both needs are met if the
core stops assuming that the answer to "which business is this?" is fixed at
build time, while the open-source build keeps giving exactly that answer.

The data layer is synchronous (better-sqlite3: about 330 query call sites and
46 transactions). Postgres drivers are asynchronous, so any second database
first needs an async service layer. Attachment bytes and held inbound
attachments live in SQLite BLOB columns (`lead_attachment_blobs`,
`held_attachments.data`), so no other database or store can hold them without
a change of shape.

## Options considered

### Option A — Stay single-tenant, SQLite only

- Nothing to build; the install story and the code stay as simple as now.
- Operators who want Postgres or object storage cannot have it, and hosting
  needs a fork or one process per customer. Rejected.

### Option B — Multi-tenancy in the open-source core

- One code base does everything; self-hosters could run several businesses.
- Adds tenant registries, subdomain routing, a control plane and billing
  hooks to every self-hoster's install, for a case almost none of them have.
  Contradicts the premise that one instance serves one business well.
  Rejected.

### Option C — Tenancy as a provider; database and file storage as backends

- The core asks a `TenancyProvider` for the tenant context of each request
  and job and never decides it alone. The open-source build ships one
  provider, which always answers the operator's one business. A multi-tenant
  provider can be written as a separate module, outside this repository.
- Database and file storage sit behind interfaces with SQLite and the
  filesystem as defaults, Postgres and S3 beside them. Self-hosters can use
  any combination; the one-container SQLite install stays the default.
- Costs a large mechanical refactor (async data layer, a context argument on
  every service) and two database dialects to keep in step.

## Decision

**Option C.** Each instance of the open-source build still serves one
business. What changes is that the core no longer hard-wires that: tenancy is
a provider, and the database and file store are backends.

### Tenancy provider and tenant context

- A `TenancyProvider` resolves a tenant context from each incoming HTTP
  request, SMTP envelope and scheduled job, before authentication runs.
  An unresolvable request fails fast without a database read.
- A `TenantContext` carries the tenant id, the tenant's database handle
  (scoped to it), its blob store, its configuration (settings, keys, salt,
  reply domain, as they move in Phase 2), and the modules enabled for it.
- Every service function takes the context as its first argument where it
  takes `db` today. The context is passed explicitly, not read from
  `AsyncLocalStorage`, so the type checker finds every call that lacks one.
- The open-source build ships `SingleTenantProvider`, which returns one fixed
  context built from today's configuration. Its tenant id is a constant.
- No new code reads tenant-specific state from a module-level singleton; it
  reads it from the context.

### Database backend

- The service layer becomes async. A `DatabaseBackend` exposes a Drizzle
  database, a `transaction(fn)` helper, lead search, and migrations.
- SQLite (better-sqlite3) is the first implementation and stays the default.
  Its `transaction` holds a process-wide lock around `BEGIN IMMEDIATE …
  COMMIT`, so two requests whose awaits interleave can never share the one
  connection's transaction.
- Postgres is the second, through Drizzle's Postgres dialect, fully supported
  for self-hosters. Lead search uses `tsvector` to match the FTS5 behaviour
  ADR-0022 specifies; pgvector is reserved for semantic search.
- Drizzle schemas are dialect-specific, so there are two schema modules and
  two migration folders, with a test that both describe the same tables and
  columns. CI runs the test suite against both databases on every PR.
- Selection: `PHILO_DB=sqlite|postgres` (default `sqlite`), with
  `PHILO_DATABASE_URL` for Postgres.
- Tenant-owned tables gain a `tenant_id` column, set to the single-tenant
  constant in the open-source build. On Postgres, row-level security policies
  read the tenant from a per-transaction setting (`philo.tenant_id`) that the
  backend sets from the context, so a query missing a `WHERE` cannot reach
  another tenant's rows. The policies ship in the core's Postgres migrations,
  so isolation is tested in public CI.
  *Amended when built (Phase 3's columns and policies landed before Phase 2):*
  the column is Postgres-only, since a SQLite file holds one business, and
  keys a person chooses (settings keys, user email and IdP subject, Message-ID,
  push endpoint, ad opt-out hashes) are unique per tenant there. The backend
  sets `philo.tenant_id` on each connection of a tenant's handle, not per
  transaction: the handle is the tenant's, and a query outside a transaction
  is covered too. Tables are `FORCE`d, so the owning role is held to the
  policy; Philo must not connect as a superuser or `BYPASSRLS` role, and warns
  at start if it does. A missing setting fails every query. OAuth client ids
  stay unique across tenants until Phase 2 gives each tenant its own issuer.

### Blob store

- A `BlobStore` holds file bytes by key: `put`, `get` (as a stream),
  `delete`. The filesystem (a `files/` directory under `PHILO_DATA_DIR`) is
  the first implementation and the default; S3 is the second. Selection:
  `PHILO_STORAGE=fs|s3`.
- Metadata stays in the database (`lead_attachments`, `held_attachments`);
  each row gains a `blob_key`. The SQLite BLOB columns are retired.
- Order of writes: the bytes are stored first under a new random key, then the
  row commits. Deleting commits the row's removal, then deletes the bytes. A
  sweep removes keys no row points to, after a grace period, so a crash
  between the two steps leaves at worst a short-lived orphan, never a row
  without bytes.
- Existing BLOBs move to the store at boot, in batches, each checked against
  the row's `sha256` before the row points at it; a later migration drops the
  emptied columns and table.
- ADR-0008's download rules (attachment disposition, `nosniff`, sandbox CSP,
  10 MB cap) are unchanged; only where the bytes live moves.

### Module contract

- The interfaces above live in a new `packages/contracts` workspace, with no
  dependency on the server, so a module can build against them alone.
- They are not yet [Module Interfaces](../MODULE-INTERFACES.md) under
  [ADR-0026](0026-agpl-module-exception.md): listing one is a licensing and
  stability commitment, so each is listed by a later ADR once it has shipped
  in a release and settled.

### What stays out of this repository

- A multi-tenant provider (subdomain resolution, tenant registry), a control
  plane, billing, managed mail and SMS, and hosted operations. They are built
  against these interfaces elsewhere.
- Background checks, consumer reports and compliance-mandated workflows stay
  outside the open-source project, as ADR-0008's guardrail says. The
  guardrail's wording changes in one way: whether to keep sensitive data
  about a lead is the deployer's decision, and Philo takes no position on it.
  The design rule against hardcoded, use-case-specific PII columns stays,
  because it keeps the schema generic.

### Phases

The work lands in slices that each keep the server runnable and its tests
green, each with its own PR:

1. **Phase 0, no behaviour change:** `packages/contracts`; the
   `SingleTenantProvider`; a context argument on every service; the
   `BlobStore` with the filesystem implementation, and the move of existing
   BLOBs out of SQLite.
2. **Phase 1:** the async data layer behind `DatabaseBackend`, split by
   domain; the Postgres backend with `tsvector` search; the S3 blob store;
   the CI database matrix.
3. **Phase 2:** per-tenant state (settings, OIDC issuer and signing key, VAPID
   keys, hashing salt, reply domain) and per-tenant scheduling and inbound
   routing. It needs its own ADR before it starts.
4. **Phase 3:** `tenant_id` columns and row-level security, migrations
   tracked per database, and a database-neutral `philo export` / `philo
   import`.

## Consequences

- The open-source build behaves as before: one business per instance, SQLite
  and files in the data dir by default, `docker run` still enough.
- Operators can choose Postgres or S3 without a fork; a hosted service can run
  the same core image as self-hosters.
- Backup changes shape: the data dir now holds the database and a `files/`
  directory. Copying both still backs up an instance; the docs must say to
  take the database first. A file added after the database copy is then only
  an unreferenced orphan; a file deleted between the two copies is missing
  from the backup, which matches what the user asked for, and the restored
  attachment row answers "not found". The other order could lose a file that
  the backed-up database still needs.
- Deleting a lead deletes its files from the store. On the filesystem an
  unlinked file is not scrubbed, much as SQLite free pages were not before
  `secure_delete`; disk encryption remains the operator's job (ADR-0008).
- Every service signature and about 330 query sites change, and two schema
  dialects must be kept in step. New features from now on are written
  against the tenant context and an async data layer.
- Simplifications that only hold for one tenant per process (module-level
  caches of settings or keys, a single scheduler) are no longer taken in new
  code; existing ones are moved behind the context in Phase 2.
- Revisit if keeping two database dialects in step costs more than Postgres
  users gain, or if an in-repo multi-tenant provider is ever wanted, which
  would need its own ADR.
