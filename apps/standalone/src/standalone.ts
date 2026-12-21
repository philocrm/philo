import { createMcpApp } from '@philo/mcp'
import { bootServer, createTenantRouter, type BootedServer, type BootOptions, type Config } from '@philo/server'
import type { Hono } from 'hono'
import { createStandaloneApp } from './app.ts'
import { pwaContentSecurityPolicies, type PwaContentSecurityPolicies } from './csp.ts'

export interface ComposeOptions {
  /** The built PWA. Overridable for tests. */
  webDir?: string | undefined
  /** The PWA's policies — csp.ts. The built-in IdP's defaults when omitted. */
  contentSecurityPolicy?: PwaContentSecurityPolicies | undefined
}

/**
 * The single-container deployment around a booted server — ADR-0006 — per
 * tenant: each request is resolved to its tenant by host (ADR-0030), and that
 * tenant's API, MCP app and PWA answer it, the MCP app built for the
 * tenant's own URLs. With one tenant, that is the one composition for every
 * host, as before.
 */
export function composeStandalone(server: Pick<BootedServer, 'app' | 'tenancy'>, options: ComposeOptions = {}): Hono {
  return createTenantRouter(server.tenancy, (tenant) =>
    createStandaloneApp({
      server: server.app,
      // In-process: the MCP app's SDK calls go through the server's own request
      // handling, auth included, without a socket in between. They are sent to
      // the tenant's own base URL, so the server resolves the same tenant.
      mcp: createMcpApp({
        apiBaseUrl: tenant.urls.publicBaseUrl,
        publicUrl: tenant.urls.mcpUrl,
        fetch: (input, init) => server.app.request(input, init),
      }),
      webDir: options.webDir,
      contentSecurityPolicy: options.contentSecurityPolicy,
    }),
  )
}

export interface Standalone {
  app: Hono
  /** Call once the socket is listening — `BootedServer.onListening`. */
  onListening(): void
}

/**
 * Boots the server and composes the standalone app around it: what the image's
 * entrypoint runs, and what an image built on it runs with its own tenancy
 * provider (ADR-0030).
 */
export async function bootStandalone(config: Config, options: BootOptions = {}): Promise<Standalone> {
  const server = await bootServer(config, options)
  const app = composeStandalone(server, {
    contentSecurityPolicy: pwaContentSecurityPolicies({
      issuer: config.externalIdp?.issuer,
      connectOrigins: config.webConnectOrigins,
      hostScriptUrl: config.webHost.scriptUrl,
      assetOrigins: config.webAssetOrigins,
    }),
  })
  return { app, onListening: server.onListening }
}

export { createStandaloneApp } from './app.ts'
