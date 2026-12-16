import type { BlobStore, TenancyProvider, TenantContext } from '@philo/contracts'
import type { Db } from '../db/index.ts'

/** The one tenant of an open-source instance. Opaque; never shown. */
export const SINGLE_TENANT_ID = 'default'

export type PhiloTenantContext = TenantContext<Db>

/**
 * The open-source build's tenancy — ADR-0027. Every request, message and job
 * belongs to the operator's one business, so resolution is a constant and
 * never fails.
 */
export class SingleTenantProvider implements TenancyProvider<Db> {
  readonly context: PhiloTenantContext

  constructor(db: Db, blobs: BlobStore) {
    this.context = { tenantId: SINGLE_TENANT_ID, db, blobs }
  }

  resolve(): PhiloTenantContext {
    return this.context
  }

  *tenants(): Iterable<PhiloTenantContext> {
    yield this.context
  }
}
