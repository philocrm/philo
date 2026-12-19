import type { BlobStore, TenancyProvider, TenantContext } from '@philo/contracts'
import type { Db } from '../db/index.ts'
import { loadTenantKeys, type TenantKeys } from './keys.ts'

/** The one tenant of an open-source instance. Opaque; never shown. */
export const SINGLE_TENANT_ID = 'default'

/** The context services take: ADR-0027's, with the tenant's state ADR-0029 adds. */
export type PhiloTenantContext = TenantContext<Db> & {
  keys: TenantKeys
  urls: TenantUrls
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
 * The open-source build's tenancy — ADR-0027. Every request, message and job
 * belongs to the operator's one business, so resolution is a constant and
 * never fails.
 */
export class SingleTenantProvider implements TenancyProvider<Db> {
  readonly context: PhiloTenantContext

  constructor(db: Db, blobs: BlobStore, keys: TenantKeys, urls: TenantUrls) {
    this.context = { tenantId: SINGLE_TENANT_ID, db, blobs, keys, urls }
  }

  /**
   * The provider for an opened database: loads the tenant's keys, importing
   * the key files an older release left in `dataDir`, and takes its URLs from
   * the configuration — ADR-0029.
   */
  static async open(
    db: Db,
    blobs: BlobStore,
    options: { dataDir: string | undefined; urls: TenantUrls },
  ): Promise<SingleTenantProvider> {
    return new SingleTenantProvider(db, blobs, await loadTenantKeys(db, options.dataDir), options.urls)
  }

  resolve(): PhiloTenantContext {
    return this.context
  }

  *tenants(): Iterable<PhiloTenantContext> {
    yield this.context
  }
}
