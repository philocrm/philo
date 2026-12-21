import type { TenantContext, TenantRequest } from "@philo/contracts";
import { Hono } from "hono";

/** Something that answers a request: a Hono app, or any composition of them. */
export interface RequestHandler {
  fetch: (request: Request, env?: unknown) => Response | Promise<Response>;
}

export interface TenantRouterOptions {
  /**
   * How many tenants' apps stay built at once. The least recently used is
   * dropped past it, and rebuilt on its next request — ADR-0030: nothing in an
   * app is the only copy of a tenant's state.
   */
  maxApps?: number | undefined;
}

/** Enough for every tenant a single process is expected to serve. */
export const DEFAULT_MAX_TENANT_APPS = 1000;

/**
 * The host a request was sent to, without a port: what a provider resolves a
 * tenant by. `Host` first, as the client sent it; the URL's host when a caller
 * (a test, an in-process `app.request`) sent none.
 */
export function requestHost(request: Request): string {
  const header = request.headers.get("host");
  const host =
    header === null || header === "" ? new URL(request.url).host : header;
  // A bracketed IPv6 literal keeps its colons; only a trailing :port goes.
  return host.replace(/:\d+$/, "").toLowerCase();
}

/**
 * The front app — ADR-0030. Each request is resolved to its tenant by the host
 * it was sent to, then answered by that tenant's own app, built by `appFor`
 * once and kept. No tenant: 404, before anything reads a database (ADR-0027).
 *
 * The one-tenant provider answers its tenant for every host, so a self-hosted
 * instance, behind whatever proxy, behaves as if this were not here.
 */
export function createTenantRouter<Tenant extends TenantContext<unknown>>(
  provider: { resolve(request: TenantRequest): Tenant | undefined },
  appFor: (tenant: Tenant) => RequestHandler,
  options: TenantRouterOptions = {},
): Hono {
  const maxApps = options.maxApps ?? DEFAULT_MAX_TENANT_APPS;
  // Map keeps insertion order: re-inserting on use makes the first key the
  // least recently used.
  const apps = new Map<string, RequestHandler>();

  const appOf = (tenant: Tenant): RequestHandler => {
    const cached = apps.get(tenant.tenantId);
    if (cached !== undefined) {
      apps.delete(tenant.tenantId);
      apps.set(tenant.tenantId, cached);
      return cached;
    }
    const built = appFor(tenant);
    apps.set(tenant.tenantId, built);
    while (apps.size > maxApps) {
      const oldest = apps.keys().next().value;
      if (oldest === undefined) break;
      apps.delete(oldest);
    }
    return built;
  };

  const router = new Hono();
  router.all("*", (c) => {
    const request = c.req.raw;
    const tenant = provider.resolve({
      kind: "http",
      host: requestHost(request),
      url: request.url,
    });
    if (tenant === undefined) return c.json({ error: "not_found" }, 404);
    return appOf(tenant).fetch(request, c.env);
  });
  return router;
}
