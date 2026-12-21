import type { BlobStore } from './blob-store.ts'

/**
 * What a tenancy provider is asked to resolve — ADR-0027: an HTTP request, the
 * envelope of an inbound message, or a scheduled job. Only what resolution can
 * use is carried; a provider never sees bodies.
 */
export type TenantRequest =
  | { kind: 'http'; host: string; url: string }
  | { kind: 'smtp'; recipients: readonly string[] }
  | { kind: 'job'; name: string }

/**
 * Everything the core reads that belongs to one tenant. `Db` is the server's
 * database handle, left generic so this package does not depend on it.
 * Configuration, keys and modules join this in Phase 2, under its own ADR.
 */
export interface TenantContext<Db> {
  /** Stable, opaque, never shown to users. */
  tenantId: string
  db: Db
  blobs: BlobStore
}

/** Where a tenant is reached — ADR-0029. */
export interface TenantUrls {
  /** Externally reachable origin of the API. The built-in IdP's issuer. */
  publicBaseUrl: string
  /** Where the PWA is served: the first-party redirect URI, and links in emails. */
  appUrl: string
  /** Where the MCP app is served — a resource a token may be issued for. */
  mcpUrl: string
}

/**
 * One tenant as a hosting module describes it, for the core to build its
 * context from — ADR-0030. Plain data: no handles, so a module never depends
 * on the server's internals.
 */
export interface TenantSpec {
  /** Stable, opaque, never shown to users. Letters, digits, `-` and `_`. */
  tenantId: string
  /**
   * The tenant's Postgres database. Unset: the instance's own
   * (`PHILO_DATABASE_URL`), shared with the other tenants and kept apart by
   * row-level security. On SQLite each tenant has its own file instead.
   */
  database?: { url: string } | undefined
  files?:
    | {
        /** Where its files go within the instance's bucket or data dir. Unset: `tenants/<tenantId>/`. */
        prefix?: string | undefined
        /**
         * The tenant's own 256-bit key, base64, that its objects are written
         * and read with (S3 SSE-C). Needs S3 storage. Unset: the instance's
         * key, if it has one.
         */
        encryptionKey?: string | undefined
      }
    | undefined
  urls: TenantUrls
}

/**
 * Answers which tenant a request belongs to — ADR-0027. The open-source build
 * ships one provider, which always answers the operator's one business; a
 * hosting module passes its own at boot (ADR-0030). Resolution runs before
 * authentication; undefined means no tenant, and the caller fails fast
 * without reading the database.
 *
 * `Context` is what the provider hands back: the core's own context type,
 * which a module gets from the core rather than building by hand (ADR-0030).
 */
export interface TenancyProvider<Db, Context extends TenantContext<Db> = TenantContext<Db>> {
  resolve(request: TenantRequest): Context | undefined
  /** Every tenant, for jobs that run per tenant. */
  tenants(): Iterable<Context>
  /**
   * The tenant whose reply domain this is, for an inbound recipient —
   * ADR-0029. Undefined: no tenant receives mail there, and the recipient is
   * refused.
   */
  resolveByReplyDomain(domain: string): Promise<Context | undefined>
  /**
   * Tells the core about a tenant as soon as the provider knows of it — at
   * signup, say — so its background work starts before its first request —
   * ADR-0030. Optional: the core also starts a tenant the first time any of
   * the methods above returns it. Returns what stops listening.
   */
  onTenant?(listener: (tenant: Context) => void): () => void
}
