# 0029 — Per-tenant state: keys, URLs, background jobs and inbound routing on the tenant context

- **Status:** Accepted
- **Date:** 2026-12-18
- **Amends:** [ADR-0027](0027-tenancy-provider-and-backends.md)'s Phase 2,
  which it asked for an ADR of its own before starting.

## Context

ADR-0027 made tenancy a provider: every service takes a `TenantContext`, the
data layer is async and backend-neutral, Postgres keeps each tenant's rows
apart with row-level security, and the file store is a backend. The
open-source build still serves one business per instance through
`SingleTenantProvider`, and that does not change here.

What still assumes one business per process is everything the context does
not carry yet. Today:

- **Keys in the data dir.** The built-in IdP's id_token signing key
  (`oidc-signing-key.json`) and the web push VAPID keypair
  (`vapid-keys.json`) are files, loaded once at boot and handed to the app as
  options. They are not in the database, so `philo export` does not carry
  them and moving an install has a manual "copy the two key files" step.
- **URLs in the environment.** `PHILO_PUBLIC_BASE_URL` (the OAuth issuer and
  API origin), the PWA's URL and the MCP URL come from config. They name the
  links in emails, the issuer in every token and the audience every resource
  server checks.
- **Background jobs per process.** The rule runner, the follow-up digest, the
  message sender, webhook and conversion delivery, reply notifications and the
  inbound queue purge each start once at boot with the one tenant's context.
  Blob upkeep already loops over `provider.tenants()`.
- **In-memory fan-out per process.** The change feed (SSE to the PWA) and the
  live feed hold every listener in one map, with no notion of whose they are.
- **One SMTP receiver.** It accepts mail for the reply domain in settings and
  files it with the one context.
- **OAuth client ids are global.** The first-party client (the PWA) has a
  fixed id; on Postgres `oauth_clients.client_id` is unique across tenants,
  which ADR-0027's isolation note left for this phase.

A hosted provider (in a private module, ADR-0026) needs each of these to come
from the tenant, not the process. The open-source build needs only that the
code path is the same one.

## Options considered

### Keys

1. **A directory per tenant under the data dir.** Simple, but the hosted
   service then has per-tenant files to provision, back up and keep in step
   with the database, and an export still misses them.
2. **In the database, as settings rows.** One copy of the truth per tenant,
   isolated by row-level security, carried by `philo export` and by any
   database backup. The SMTP password already lives there in a readable form
   (SMTP AUTH replays it), so the database is already a secret.
3. **In the database, encrypted with an instance key from the environment.**
   Protects a database dump taken without the environment, at the cost of a
   key the operator must not lose, and of rotation tooling.

### Background jobs

1. **One loop per job per process, iterating `provider.tenants()` each
   tick**, with each tenant's run isolated so one failure does not stop the
   rest. The pattern blob upkeep already uses.
2. **A job queue table** with workers claiming per-tenant jobs. Scales across
   processes, but is a new subsystem the single-tenant build does not need.

### Inbound mail

1. **One receiver, routing each recipient domain to a tenant** through the
   provider.
2. **A receiver per tenant.** One port each; not workable behind one MX.

## Decision

Keys option 2, jobs option 1, inbound option 1.

### What the context carries

`TenantContext` gains, beside `tenantId`, `db` and `blobs`:

- `urls`: `publicBaseUrl`, `appUrl`, `mcpUrl`. `SingleTenantProvider` builds
  them from config as today; the issuer is `urls.publicBaseUrl`.
- `keys`: the signing key and the VAPID keypair, read from the tenant's
  settings. A tenant without them gets new ones on first resolution, as a
  fresh data dir does today.
- `feed`: the tenant's change feed. SSE listeners subscribe to their own
  tenant's feed only.
- `live`: the tenant's in-app notification stream, the stand-in for push in a
  browser that cannot subscribe. Same rule as `feed`.
- Process-wide settings stay process-wide: the listen port, trust-proxy,
  the attachment quota defaults, the external IdP (a self-host choice; a
  hosted tenant uses the built-in IdP until a later ADR says otherwise), the
  SMTP receiver's listener and TLS.

Routes, hooks and jobs read these from the context they were given, never
from app options or module scope. New code that needs a tenant's state adds
it to the context.

### Keys move into the database

The signing key and VAPID keys become settings rows (`oidc.signing_key`,
`push.vapid_keys`). At boot, an instance whose settings lack them and whose
data dir has the files imports the files once and leaves them in place (so a
downgrade still works); after that the rows are the truth. `philo export`
then carries them, and DEPLOYMENT.md's step 4 of moving an install goes.
Backups need only the database and the file store; the data dir keeps the
SQLite file and `files/` on the default backends, nothing else.

Encryption at rest (keys option 3) is not taken now: it protects one kind of
leak, a database dump without the environment, and costs a key the operator
can lose. Disk and backup encryption stay the operator's job (ADR-0008). It
can be added later behind the same settings reads.

### Tenant resolution

`TenancyProvider.resolve(request)` already runs before authentication.
`SingleTenantProvider` ignores the request. A hosted provider resolves by the
`Host` header (each tenant on its own subdomain or custom domain) and fails
fast with 404 for an unknown host, without a database read beyond its own
tenant directory. `TenancyProvider` also gains
`resolveByReplyDomain(domain)` for inbound mail and `tenants()` (already
there) for jobs.

### Background jobs

Each job keeps one timer per process. On each tick it walks
`provider.tenants()` and runs the tenant's pass with that tenant's context,
one tenant at a time, catching and logging per tenant. With one tenant this
is exactly today's behaviour. A hosted deployment running several processes
against one database is already safe for the jobs that write, since
`transaction()` takes the database-wide lock (ADR-0028); spreading tenants
across processes is a hosted concern for later.

### Inbound mail

The receiver keeps one listener. For each recipient it asks
`provider.resolveByReplyDomain(domain)`; an unknown domain is refused during
the SMTP conversation, as an unknown recipient is today. The single-tenant
provider answers its one context when the domain is its configured reply
domain.

One message goes to one tenant, routed by its first accepted recipient. A
recipient on another tenant's domain in the same message gets a temporary
refusal (452), so the sending server delivers it again in a message of its
own. The review-queue purge walks every tenant, like the other jobs.

### OAuth clients per tenant

On Postgres, `oauth_clients` becomes keyed by `(tenant_id, client_id)`, and
the tables that reference it (`authorization_codes`, `access_tokens`,
`refresh_tokens`) reference that pair. Every tenant then has its own
first-party client under the same fixed id, and a dynamically registered
client belongs to the tenant it registered with. SQLite is unchanged.

### Order of work

Each slice keeps the server runnable and its tests green:

1. `ctx.keys`: keys in settings, the one-time import from files, export
   carries them; docs drop the key-file step.
2. `ctx.urls`: every link, issuer and audience read from the context.
3. `ctx.feed` and per-tenant SSE.
4. Jobs iterate `provider.tenants()`.
5. Inbound routing through `resolveByReplyDomain`.
6. OAuth clients per tenant on Postgres.

## Consequences

- The open-source build behaves as before. Its data dir loses two files'
  worth of meaning: after the first boot on this version, the keys live in
  the database, and copying the data dir alone no longer backs them up
  unless the database is in it (SQLite, the default, is).
- `philo export` and database backups carry the keys, so a restore or a
  move keeps everyone signed in and every push subscription working.
- A hosted provider can serve many tenants from one process with the same
  core image: resolve by host, route mail by domain, run jobs per tenant.
- Anyone who can read the database can read the signing key, as they can
  already read the SMTP password and every lead. That is unchanged in kind.
- Revisit encryption at rest if hosted operations or an operator asks for
  dumps that are safe without the environment; revisit a job queue if one
  process per database stops being enough.
