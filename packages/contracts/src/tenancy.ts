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

/**
 * Answers which tenant a request belongs to — ADR-0027. The open-source build
 * ships one provider, which always answers the operator's one business.
 * Resolution runs before authentication; undefined means no tenant, and the
 * caller fails fast without reading the database.
 */
export interface TenancyProvider<Db> {
  resolve(request: TenantRequest): TenantContext<Db> | undefined
  /** Every tenant, for jobs that run per tenant. */
  tenants(): Iterable<TenantContext<Db>>
  /**
   * The tenant whose reply domain this is, for an inbound recipient —
   * ADR-0029. Undefined: no tenant receives mail there, and the recipient is
   * refused.
   */
  resolveByReplyDomain(domain: string): Promise<TenantContext<Db> | undefined>
}
