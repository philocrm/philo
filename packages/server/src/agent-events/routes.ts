import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, currentPrincipal, type AuthEnv } from '../auth/middleware.ts'
import { readJsonBody } from '../json-body.ts'
import { isAgentEventName, parseAgentEventArguments } from './catalog.ts'
import { MAX_AGENT_EVENT_PAGE, readAgentEvents } from './log.ts'
import {
  endSubscription,
  listSubscriptions,
  subscribe,
  unsubscribe,
  type AgentEventDeps,
  type SubscriptionError,
} from './subscriptions.ts'

const STATUS: Record<SubscriptionError, ContentfulStatusCode> = {
  unknown_event: 404,
  invalid_arguments: 400,
  invalid_url: 400,
  invalid_secret: 400,
  invalid_request: 400,
  too_many_subscriptions: 409,
  callback_failed: 422,
}

/** A whole number from a query string; null when it is not one. */
function wholeNumber(raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

/**
 * Events for agents — ADR-0043. The MCP app is the client: it holds nothing,
 * so what a subscription needs to outlive a request is here.
 */
export function createAgentEventRoutes(deps: AgentEventDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  routes.get('/', async (c) => {
    const name = c.req.query('name')
    if (!isAgentEventName(name)) return c.json({ error: 'unknown_event' }, 404)
    let raw: unknown
    try {
      raw = JSON.parse(c.req.query('arguments') ?? '{}')
    } catch {
      return c.json({ error: 'invalid_arguments' }, 400)
    }
    const filter = parseAgentEventArguments(name, raw)
    if (!filter.ok) return c.json({ error: filter.error }, 400)
    const after = wholeNumber(c.req.query('after'))
    const limit = wholeNumber(c.req.query('limit'))
    if (after === null || limit === null || limit === 0) return c.json({ error: 'invalid_request' }, 400)
    return c.json(
      await readAgentEvents(deps.tenant, {
        name,
        filter: filter.value,
        reader: actorOf(c),
        after,
        limit: Math.min(limit ?? MAX_AGENT_EVENT_PAGE, MAX_AGENT_EVENT_PAGE),
      }),
    )
  })

  routes.get('/subscriptions', async (c) => c.json({ subscriptions: await listSubscriptions(deps.tenant, currentPrincipal(c)) }))

  routes.post('/subscriptions', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await subscribe(deps, currentPrincipal(c), body)
    if (result.ok) return c.json(result.value)
    return c.json({ error: result.error, ...('reason' in result && { reason: result.reason }) }, STATUS[result.error])
  })

  /** By what it was made from, as the protocol names one; a POST because a URL and arguments do not fit a path. */
  routes.post('/subscriptions/end', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await unsubscribe(deps.tenant, currentPrincipal(c), body)
    return result.ok ? c.body(null, 204) : c.json({ error: result.error }, STATUS[result.error])
  })

  routes.delete('/subscriptions/:id', async (c) =>
    (await endSubscription(deps.tenant, currentPrincipal(c), c.req.param('id'))) ? c.body(null, 204) : c.json({ error: 'not_found' }, 404),
  )

  return routes
}
