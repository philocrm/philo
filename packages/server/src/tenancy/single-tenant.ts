import type { BlobStore, TenancyProvider, TenantContext } from '@philo/contracts'
import type { Db } from '../db/index.ts'
import { ChangeFeed } from '../events/feed.ts'
import { LiveFeed } from '../push/live.ts'
import { readEmailSettings } from '../email/settings.ts'
import { loadTenantKeys, type TenantKeys } from './keys.ts'

/** The one tenant of an open-source instance. Opaque; never shown. */
export const SINGLE_TENANT_ID = 'default'

/** The context services take: ADR-0027's, with the tenant's state ADR-0029 adds. */
export type PhiloTenantContext = TenantContext<Db> & {
  keys: TenantKeys
  urls: TenantUrls
  /** The tenant's change feed: the PWA's event stream, webhooks, rules — ADR-0029. */
  feed: ChangeFeed
  /** The tenant's live notifications, for a browser that cannot take push. */
  live: LiveFeed
}

/** A tenant's in-memory fan-out. Tests pass their own to listen in. */
export interface TenantFeeds {
  feed?: ChangeFeed | undefined
  live?: LiveFeed | undefined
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
export class SingleTenantProvider implements TenancyProvider<Db, PhiloTenantContext> {
  readonly context: PhiloTenantContext

  constructor(context: PhiloTenantContext) {
    this.context = context
  }

  /**
   * The provider for an opened database: loads the tenant's keys, importing
   * the key files an older release left in `dataDir`, and takes its URLs from
   * the configuration — ADR-0029.
   */
  static async open(
    db: Db,
    blobs: BlobStore,
    options: { dataDir: string | undefined; urls: TenantUrls } & TenantFeeds,
  ): Promise<SingleTenantProvider> {
    return new SingleTenantProvider({
      tenantId: SINGLE_TENANT_ID,
      db,
      blobs,
      keys: await loadTenantKeys(db, options.dataDir),
      urls: options.urls,
      feed: options.feed ?? new ChangeFeed(),
      live: options.live ?? new LiveFeed(),
    })
  }

  resolve(): PhiloTenantContext {
    return this.context
  }

  *tenants(): Iterable<PhiloTenantContext> {
    yield this.context
  }

  /** Its one context, when `domain` is the reply domain set in Server settings. */
  async resolveByReplyDomain(domain: string): Promise<PhiloTenantContext | undefined> {
    const own = (await readEmailSettings(this.context.db)).replyDomain
    return own !== '' && own === domain.toLowerCase() ? this.context : undefined
  }
}
