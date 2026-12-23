import { createHash } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { VERSION } from './version.ts'

/*
 * What a client can read before it connects — MCP Server Cards (SEP-2127).
 * Public and the same for everyone: where the endpoint is and which protocol
 * revisions it speaks. Nothing about the business, its leads or its people.
 */

export const AI_CATALOG_PATH = '/.well-known/ai-catalog.json'
/** Appended to the MCP endpoint's own path, the location the extension reserves. */
export const SERVER_CARD_SUFFIX = '/server-card'

const CARD_TYPE = 'application/mcp-server-card+json'

export function serverCard(publicUrl: string): Record<string, unknown> {
  // Reverse DNS, so two instances are two servers: `com.example.philo/philo`.
  const namespace = new URL(publicUrl).hostname.replace(/[^a-z0-9.-]/gi, '').split('.').toReversed().join('.')
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: `${namespace}/philo`,
    version: VERSION,
    title: 'Philo',
    description: 'A CRM for one business: leads, stages, follow-ups, email and booking. Needs a Philo account.',
    repository: { url: 'https://github.com/philocrm/philo', source: 'github' },
    remotes: [{ type: 'streamable-http', url: publicUrl, supportedProtocolVersions: ['2026-07-28', '2025-11-25'] }],
  }
}

export function aiCatalog(publicUrl: string): Record<string, unknown> {
  return {
    specVersion: '1.0',
    entries: [
      { identifier: `urn:air:${new URL(publicUrl).hostname}:mcp:philo`, type: CARD_TYPE, url: `${publicUrl}${SERVER_CARD_SUFFIX}` },
    ],
  }
}

/** Neither changes while the process runs, so each is built once. */
function fixed(document: Record<string, unknown>, type: string) {
  const body = JSON.stringify(document)
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`
  return (c: Context) => {
    c.header('Cache-Control', 'public, max-age=3600')
    c.header('ETag', etag)
    if (c.req.header('if-none-match') === etag) return c.body(null, 304)
    return c.body(body, 200, { 'Content-Type': type })
  }
}

export function createServerCardRoutes(publicUrl: string, mcpPath: string): Hono {
  const routes = new Hono()
  const open = cors({ origin: '*', allowMethods: ['GET'], allowHeaders: ['Content-Type', 'If-None-Match'], exposeHeaders: ['ETag'] })
  for (const [path, document, type] of [
    [`${mcpPath}${SERVER_CARD_SUFFIX}`, serverCard(publicUrl), CARD_TYPE],
    [AI_CATALOG_PATH, aiCatalog(publicUrl), 'application/ai-catalog+json'],
  ] as const) {
    routes.use(path, open)
    routes.get(path, fixed(document, type))
  }
  return routes
}
