import type { TenantSpec } from '@philo/contracts'
import { join } from 'node:path'
import { BLOB_DIRNAME, FsBlobStore } from '../blobs/fs-store.ts'
import { S3BlobStore } from '../blobs/s3-store.ts'
import type { Config } from '../config.ts'
import { openDatabase, type Db } from '../db/index.ts'
import { openPostgres } from '../db/pg/index.ts'
import { ChangeFeed } from '../events/feed.ts'
import { LiveFeed } from '../push/live.ts'
import { loadTenantKeys } from './keys.ts'
import type { PhiloTenantContext } from './single-tenant.ts'

/**
 * Connections one tenant's Postgres handle holds at most — ADR-0030. Small,
 * because a process holds a handle per open tenant; a busy tenant waits for a
 * connection rather than starving the database of them.
 */
export const TENANT_POOL_MAX = 4

/** Where tenants' SQLite files and file bytes go under the data dir. */
export const TENANTS_DIRNAME = 'tenants'

/** Safe as a path segment and an object key prefix, and short enough to log. */
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** What the core builds tenants' contexts from: the instance's own configuration. */
export interface TenantBackends {
  config: Pick<Config, 'dataDir' | 'database' | 'storage'>
}

/**
 * The context of one tenant a hosting module describes — ADR-0030: its own
 * database handle, its files under its own prefix, its keys (made on first
 * open, ADR-0029) and its own feeds. A tenant opened for the first time gets
 * the defaults a new instance gets.
 *
 * On Postgres the database boot migrated is shared, and this handle sees only
 * the tenant's rows (ADR-0027); it is not migrated again. On SQLite each
 * tenant has its own file under the data dir. Close it with `closeDatabase`.
 */
export async function createTenantContext(spec: TenantSpec, backends: TenantBackends): Promise<PhiloTenantContext> {
  if (!TENANT_ID.test(spec.tenantId)) {
    throw new Error(
      `tenant id ${JSON.stringify(spec.tenantId)} must be 1-64 letters, digits, - or _, starting with a letter or digit`,
    )
  }
  const { config } = backends
  const tenantDir = join(config.dataDir, TENANTS_DIRNAME, spec.tenantId)
  const prefix = spec.files?.prefix ?? `${TENANTS_DIRNAME}/${spec.tenantId}/`
  // Stays inside the bucket's prefix and the data dir, and ends where a key starts.
  if (!/^([A-Za-z0-9_-][A-Za-z0-9._-]*\/)+$/.test(prefix) || prefix.split('/').includes('..')) {
    throw new Error(`file prefix ${JSON.stringify(prefix)} must be relative path segments ending in /`)
  }
  const encryptionKey = spec.files?.encryptionKey
  if (encryptionKey !== undefined && config.storage.kind !== 's3') {
    throw new Error('a tenant encryption key needs PHILO_STORAGE=s3')
  }
  const blobs =
    config.storage.kind === 's3'
      ? new S3BlobStore({
          ...config.storage,
          prefix: `${config.storage.prefix}${prefix}`,
          encryptionKey: encryptionKey ?? config.storage.encryptionKey,
        })
      : new FsBlobStore(join(config.dataDir, prefix, BLOB_DIRNAME))
  const db = await openTenantDatabase(spec, config, tenantDir)
  return {
    tenantId: spec.tenantId,
    db,
    blobs,
    keys: await loadTenantKeys(db, undefined),
    urls: spec.urls,
    feed: new ChangeFeed(),
    live: new LiveFeed(),
  }
}

async function openTenantDatabase(spec: TenantSpec, config: TenantBackends['config'], tenantDir: string): Promise<Db> {
  if (config.database.kind === 'postgres') {
    const url = spec.database?.url ?? config.database.url
    // A database of its own is the tenant's to bring up to date; the shared
    // one was migrated at boot.
    return openPostgres(url, spec.tenantId, { migrate: spec.database !== undefined, maxConnections: TENANT_POOL_MAX })
  }
  if (spec.database !== undefined) throw new Error('a tenant database url needs PHILO_DB=postgres')
  return openDatabase(tenantDir)
}
