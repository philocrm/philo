import { Hono } from 'hono'
import type { AttachmentQuota } from '../leads/attachments.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { fileChannelInbound } from './inbound.ts'
import { readGatewayBody, readGatewaySettings, verifyGatewayRequest } from './webhook.ts'

const MAX_BODY = 64 * 1024

/**
 * Where the gateway posts inbound messages — ADR-0034, 13.3. Public, like
 * intake, and answered the same way whatever is wrong (404), so the URL key
 * and the signature give nothing away.
 */
export function createChannelInboundRoutes(deps: { tenant: PhiloTenantContext; quota: AttachmentQuota }) {
  const routes = new Hono()
  routes.post('/webhook/:key', async (c) => {
    const length = Number(c.req.header('content-length') ?? '0')
    if (length > MAX_BODY) return c.json({ error: 'too_large' }, 413)
    const body = await c.req.text()
    if (body.length > MAX_BODY) return c.json({ error: 'too_large' }, 413)
    const config = await readGatewaySettings(deps.tenant.db)
    const ok = verifyGatewayRequest(
      config,
      c.req.param('key'),
      c.req.header('x-philo-timestamp'),
      c.req.header('x-philo-signature'),
      body,
    )
    if (!ok) return c.json({ error: 'not_found' }, 404)
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const inbound = readGatewayBody(parsed)
    if (inbound === undefined) return c.json({ error: 'invalid_request' }, 400)
    const outcome = await fileChannelInbound(deps.tenant, 'webhook', inbound, deps.quota)
    return c.json({ status: outcome.status }, 200)
  })
  return routes
}
