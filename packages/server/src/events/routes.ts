import { Hono } from 'hono'
import type { AuthEnv } from '../auth/middleware.ts'
import { parseFunnelParam } from '../funnels/service.ts'
import { openEventStream, type LiveTuning, type StreamSlots } from '../sse.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { touchesFunnel } from './feed.ts'

export interface EventRoutesDeps {
  /** Whose changes the stream carries — ADR-0029. */
  tenant: PhiloTenantContext
  /** Shared with the notification stream — sse.ts. */
  streams: StreamSlots
  liveTuning?: LiveTuning | undefined
}

/**
 * Every change as Server-Sent Events, named by type — ADR-0010. `?funnel=<id>`
 * narrows it to one funnel, a lead moved out of it included.
 */
export function createEventRoutes(deps: EventRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  routes.get('/', (c) => {
    const funnelId = parseFunnelParam(c.req.query('funnel'))
    if (funnelId === null) return c.json({ error: 'invalid_request' }, 400)
    return openEventStream(
      c,
      deps.streams,
      (send) =>
        deps.tenant.feed.listen((event) => {
          if (funnelId === undefined || touchesFunnel(event, funnelId)) send(event.type, event)
        }),
      deps.liveTuning,
    )
  })

  return routes
}
