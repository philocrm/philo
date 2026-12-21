# Module interfaces

This file lists the interfaces of Philo that are **Module Interfaces** for the
[Philo Module Exception](../LICENSE-EXCEPTION.md). A work that talks to Philo
only through the interfaces listed here can be a Module, and a Module need not
be under the AGPL. Everything else in Philo, and every change to Philo itself,
stays under the AGPL.

Listing an interface here is a licensing commitment, not only an API one. An
interface is added by an accepted ADR that names it, its stability promise,
and the version it was first listed in. An interface is never removed from an
older version's list; a later version may stop listing it.

## Listed interfaces

### Tenancy and storage — [ADR-0030](adr/0030-hosting-seams.md)

First listed in the first release after v0.11.0. A version before that
release lists none of them.

From `@philo/contracts`:

| Interface | What it is |
| --- | --- |
| `TenancyProvider` | Answers which tenant a request, message or job belongs to; lists tenants; may announce new ones (`onTenant`). |
| `TenantRequest` | What a provider is asked to resolve: an HTTP host and URL, an inbound message's recipients, or a job. |
| `TenantContext` | The value a provider hands back for a tenant. Listed as an opaque value: a Module passes it through, and its fields are not part of the interface. |
| `TenantSpec`, with `TenantUrls` | One tenant described as plain data: its id, database, file prefix and key, and URLs. |
| `BlobStore`, with `StoredBlob` | Where file bytes are kept. |

From `@philo/server`:

| Interface | What it is |
| --- | --- |
| The `tenancy` option of `bootServer` (`BootOptions`, with `TenancyBackends`) | Builds the tenancy provider from the opened backends at boot. `bootStandalone` in `@philo/standalone` takes the same `BootOptions` and passes them to `bootServer`. |
| `createTenantContext` (with `TenantBackends`) | Builds a tenant's context from a `TenantSpec`. |

**Stability.** Within a major version, fields are only added, never removed
or retyped, and a new required method comes with a default in the core.

Everything else in Philo stays internal, including the database schema,
services and routes.

Philo's HTTP API, SDK, webhooks and MCP server are not listed here because they
need no exception: a program that only talks to a running Philo over the
network, as a separate program, is not a modified version of Philo under the
AGPL in the first place.
