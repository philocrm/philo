# 0030 — Hosting seams: a tenant per request, a pluggable provider, and the interfaces a hosted module builds on

- **Status:** Accepted
- **Date:** 2026-12-21
- **Builds on:** [ADR-0027](0027-tenancy-provider-and-backends.md) and
  [ADR-0029](0029-per-tenant-state.md). Lists interfaces under
  [ADR-0026](0026-agpl-module-exception.md).

## Context

After ADR-0029 every service, job, feed and inbound message works from a
`TenantContext`, Postgres keeps tenants apart with row-level security, and the
file store is a backend. One process still serves one business, though, in
three places:

- **The HTTP app is built for one tenant.** `createApp` takes a single
  `tenant`, and every route closes over it when the app is built. Nothing asks
  the provider which tenant a request is for. `TenancyProvider.resolve()`
  exists, but the single-tenant provider ignores its argument and nothing
  passes one.
- **Boot builds the provider itself.** `bootServer(config)` opens the
  database, constructs `SingleTenantProvider` and wires every job and hook to
  it. A module cannot supply a different provider without a fork.
- **Feed listeners start once, at boot.** Webhook and conversion delivery and
  reply notifications subscribe to each tenant's feed for the tenants that
  existed at boot. A tenant that appears later, such as a hosted signup, gets
  none.

ADR-0027 put the multi-tenant provider, tenant registry, control plane and
billing outside this repository. This ADR decides what the core must offer so
that such a module can exist without patching the core, and what it promises
about those seams.

## Options considered

### Routing a request to its tenant

1. **One app per tenant behind a dispatcher.** A thin front app asks the
   provider for the request's tenant by `Host`, then hands the request to that
   tenant's app, built by today's `createApp` on first use and cached. Routes
   keep closing over their tenant, so no route changes. Per-app state (login
   throttles, intake limits, stream slots) becomes per tenant.
2. **The tenant on the request context.** Middleware resolves the tenant and
   sets `c.var.tenant`; every route reads it from there instead of from its
   deps. One app for all tenants, but every route and its deps change, and a
   route that forgets to read the request's tenant compiles and serves the
   wrong business.

### Building a tenant's context

1. **The module builds contexts itself.** It would need the core's database
   opener, key loader, feed classes and URL types: core internals, which then
   could not change without breaking the module.
2. **The core builds contexts from a plain description.** The module looks up
   a tenant (its id, database, file store settings, URLs) and passes that data
   to a core factory, which returns a ready context. The module sees data
   only.

### Licensing the seam

1. **List the seam as Module Interfaces now** (ADR-0026), so a hosted module
   may be under any license once outside contributions arrive.
2. **Leave the list empty** and rely on the project having a single copyright
   holder today. It works until the first outside contribution under the AGPL.

## Decision

Routing option 1, context option 2, licensing option 1.

### A tenant per request

- `createTenantRouter(provider, appFor)` is the front app. For each request it
  calls `provider.resolve({ kind: 'http', host, url })`. No tenant: 404,
  without a database read (ADR-0027). Otherwise it forwards the request to
  `appFor(tenant)`, which builds that tenant's app with `createApp` once and
  keeps it in a bounded cache. An evicted tenant's app is rebuilt on its next
  request; nothing in an app is the only copy of a tenant's state.
- The standalone image composes the API, the MCP app and the PWA for one set
  of URLs. It gains the same router, so `appFor(tenant)` there builds the
  tenant's whole composition from the tenant's `urls`: one host per tenant
  serves all three.
- `SingleTenantProvider.resolve()` keeps answering its one tenant for every
  host, so a self-hosted instance behaves as now, including behind a proxy
  that rewrites `Host`.
- Per-app limits (login throttles, intake rate limits, SSE stream slots)
  become per tenant. A process-wide ceiling on open streams and on intake
  stays in the front app, so many tenants cannot add up past what one process
  can hold.

### A pluggable provider at boot

- `bootServer(config, { tenancy })` takes an optional provider factory. It
  receives the opened backends and returns a provider. Unset, it builds
  `SingleTenantProvider` as today. The one container and `docker run` do not
  change.
- `TenancyProvider` gains an optional `onTenant(listener)`. The core calls a
  listener with each tenant the first time it sees it, whether at boot, on a
  request or for inbound mail. Boot uses it to start that tenant's feed
  listeners (webhooks, conversions, reply notifications) once. The timed jobs
  already walk `tenants()` on every tick (ADR-0029), so a new tenant is picked
  up on the next one.
- Process-wide settings stay process-wide, as ADR-0029 says. A provider that
  serves several tenants requires the built-in IdP, so boot refuses one
  together with `PHILO_OIDC_ISSUER`.

### The core builds contexts

- `createTenantContext(spec, backends)` returns a `PhiloTenantContext` from a
  `TenantSpec`: `tenantId`, the database (`url`, or the shared handle and the
  tenant id it is opened with), the file store (`prefix` within the shared S3
  bucket, and an optional encryption key), and the tenant's `urls`. It loads
  the tenant's keys (ADR-0029) and gives it its own feeds.
- The S3 store gains an optional per-store server-side encryption key (SSE-C):
  each object is written and read with the tenant's key, which the storage
  service never keeps. The prefix already exists. A self-hoster can set a key
  through the environment too.
- On Postgres, contexts share one migrated database. Migrations run once at
  boot, not per tenant. A tenant's first context seeds its defaults, as the
  second tenant in `test/pg-tenancy.test.ts` already shows. One connection
  pool per open tenant, capped small, is the starting point. If many idle
  tenants make that too costly, it gives way to a shared pool that sets the
  tenant per transaction.

### Module Interfaces

The following are listed in [MODULE-INTERFACES.md](../MODULE-INTERFACES.md) as
of the first release that ships them, with this stability promise: within a
major version, fields are only added, never removed or retyped, and a new
required method comes with a default in the core.

- From `@philo/contracts`: `TenancyProvider`, `TenantRequest`, `TenantContext`
  (as an opaque value a provider returns, not its fields), `TenantSpec`,
  `BlobStore`.
- From the server: `bootServer`'s `tenancy` option and `createTenantContext`.

Everything else in the core stays internal, including the database schema,
services and routes.

## Consequences

- A hosted module supplies a provider and a tenant directory and calls one
  factory. Signup, billing, custom domains, managed mail and operations stay
  in the private repository (ADR-0027). It runs the same core image as
  self-hosters, with the module added.
- Self-hosted instances behave as before. The only new configuration is the
  optional S3 encryption key.
- Each cached tenant app costs memory (its routes and limiters). The cache
  bound is the knob. Revisit with option 2 if a process must hold far more
  tenants than the cache.
- A limit that was per process before (for example the login throttle) is per
  tenant now. A flood aimed at many tenants from one address is held only by
  the front app's process-wide ceilings, which this ADR adds for exactly that
  reason.
- Listing the interfaces is a licensing commitment: changing them later means
  a new major version. The list is kept small for that reason.
- Revisit if the module needs a core internal not listed here. Each such need
  is a new ADR that lists it, not an import of an unlisted file.
