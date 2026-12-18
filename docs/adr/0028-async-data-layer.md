# 0028 — The async data layer: one pass per domain, and how services stay dialect-neutral

- **Status:** Accepted
- **Date:** 2026-12-16
- **Amends:** [ADR-0027](0027-tenancy-provider-and-backends.md)'s phases, which
  passed the tenant context through every service in Phase 0 and made the data
  layer async in Phase 1 as two separate passes. It also makes precise how
  ADR-0027's `DatabaseBackend` and its two schema modules meet the service
  code.

## Context

ADR-0027 asks for two rewrites of the same code: first every service takes a
`TenantContext` where it takes `db` today (about 275 functions and 265 test
call sites), then every one of them becomes async so a Postgres driver can sit
under it. Done in that order, every file changes twice.

The async rewrite is also where the code has to become dialect-neutral, and
ADR-0027 left that open. Today the services run on Drizzle's synchronous
better-sqlite3 API: about 340 `.all()`, `.run()` and `.get()` calls (which
Postgres drivers do not have), 47 `db.transaction(fn)` calls with synchronous
callbacks (better-sqlite3 refuses a callback that returns a promise), about 65
raw `sql` fragments, some of them SQLite-only (`json_extract`,
`json_array_length`, FTS5 `MATCH`, `unixepoch`), and a few direct uses of the
better-sqlite3 client (`$client`: WAL checkpoints, pragmas). Drizzle's
SQLite and Postgres table objects also have different TypeScript types, so
service code written against one schema module does not type-check against
the other.

## Options considered

### Option A — Two passes, as ADR-0027 wrote them

- The context pass is purely mechanical and could land in one PR.
- Every service file is edited twice, and the first PR is too large to review
  with care. Rejected.

### Option B — One pass per domain: context and async together

- Each file changes once. Each PR covers one domain (leads, funnels and
  stages, messages and inbound mail, …) and stays reviewable.
- While a domain is converted and its neighbours are not, the two styles live
  side by side for a few PRs.

### Option C — A repository layer per dialect

- Services call repository methods; each dialect implements them with its own
  SQL and its own schema types.
- Doubles the data code to keep in step and hides every query behind an
  interface that must anticipate it. Rejected: Drizzle's query builder is
  already the portable layer for almost every query.

## Decision

**Option B.** The tenant context and the async data layer arrive together,
one domain per PR. Every converted service follows these rules.

### Service shape

- A service's first parameter is the tenant context (`PhiloTenantContext`),
  where it took `db: Db`. It reads `ctx.db` and `ctx.blobs` from it and passes
  `ctx` on to other services.
- Every query is awaited: `await ctx.db.select()…`, never `.all()`, `.run()`
  or `.get()`. A single row is `const [row] = await … .limit(1)`; a count of
  changed rows comes from `.returning()`, not `.changes`.
- Transactions go through `transaction(ctx, async (tx) => …)`, never
  `db.transaction`. On SQLite it holds a per-database lock around
  `BEGIN IMMEDIATE … COMMIT` on the one connection, rolls back on a throw, and
  runs a nested call inside the outer transaction; on Postgres it is the
  driver's own transaction, which first takes one transaction-scoped advisory
  lock, so transactions run one at a time across processes as they do on
  SQLite and a read made to decide a write cannot go stale. Inside the
  callback, queries go through `tx` — on Postgres, `ctx.db` is another
  connection, and one that waits on a row the transaction locked waits
  forever.
- Helpers that only build queries or read inside a transaction take `tx`
  (typed `Executor`, which both a database and a transaction satisfy), not
  the context.

### Dialect-neutral SQL

- Raw `sql` fragments that are standard SQL stay inline.
- A fragment that is not portable (JSON access, full-text search, date
  arithmetic) goes behind a function in `src/db/dialect.ts` that returns the
  fragment for the dialect in use. SQLite is the only implementation until
  Phase 1's Postgres backend adds the other; a new non-portable fragment
  inline in a service is a review finding.
- Direct use of the better-sqlite3 client (`$client`) stays inside
  `src/db/`, behind the backend.

### Schema types

- Services keep importing the table objects from `src/db/schema.ts`, typed
  as the SQLite schema (`src/db/sqlite/schema.ts`), and type-check against it. The Postgres schema module
  (Phase 1) describes the same tables and columns, checked by a test, and the
  Postgres backend hands services a database whose tables are the Postgres
  ones. The type of that boundary is asserted once, in the backend, not in
  each service.
- This is safe only because CI runs the whole suite against both databases
  (ADR-0027): a query that types against SQLite but fails on Postgres fails
  there.

### Order of domains

1. The foundation, with no service converted yet: `Executor`, `transaction`,
   `src/db/dialect.ts`, and the tenant context on `AppOptions`, route deps
   and job starters, with `db` kept beside it until the last domain is
   converted.
2. Then one PR per domain, each converting its services, routes, jobs and
   tests: settings and users; funnels, stages, fields and checklists; leads
   and search; rules and the digest; messages, email and inbound mail;
   webhooks, the change feed and conversions; push; auth and OAuth.
3. Last, `db` is removed from route deps and `AppOptions`, and the context is
   the only way in.

Async is viral upwards: a synchronous function cannot await an async one. So
within that order a conversion runs top-down. Routes, jobs and the services
they call convert first and may still call synchronous helpers with
`ctx.db`; a helper converts only once every caller is async. Shared leaf
readers (settings such as the time zone, account links, OAuth grant helpers)
are therefore among the last to go, whichever domain they live in. (Added
2026-12-16 with the first domain, users and account.)

What stays synchronous is the SQLite backend opening its own file:
`openDatabase` sets its pragmas, runs the migrations and the first-boot seed
before any request can run, so those are part of the backend, not services.
A Postgres backend does the same in its own (async) opener. Everything a
request or job reaches goes through the tenant context, including the
first-party OAuth client's row, which `createApp` writes async and the IdP's
routes wait for. (Added 2026-12-18 with step 3.)

## Consequences

- Each service file changes once, in a PR about one area.
- For a few weeks, converted and unconverted services live side by side;
  an unconverted service called from a converted one is called with
  `ctx.db`, which is what it takes today.
- Every SQLite-only construct gets a named home, so the Postgres backend in
  Phase 1 knows exactly what it must implement.
- Synchronous code paths that relied on better-sqlite3 to run a whole
  check-then-write without yielding (quota checks, idempotency guards) now
  rely on `transaction`'s lock instead; each conversion PR must keep such a
  check and its write in one transaction.
- Revisit if casting the Postgres database to the SQLite schema's types hides
  more failures than the CI matrix catches; then a dialect-generic schema
  type, or Option C for the affected queries, is the fallback.
