import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { currentUser, type AuthEnv } from '../auth/middleware.ts'
import { readBrief, writeBrief } from './brief.ts'
import { aiReady, type AiDeps } from './service.ts'

const STATUS: Record<string, ContentfulStatusCode> = {
  not_found: 404,
  ai_off: 409,
  busy: 409,
  limit_reached: 429,
  model_failed: 502,
}

function leadId(raw: string): number | undefined {
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

/**
 * The AI features any signed-in user may use — ADR-0033. Everything here
 * proposes; nothing writes to a lead.
 */
export function createAiRoutes(deps: AiDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  /** Whether an admin has turned AI on, so a client knows to offer it. */
  routes.get('/', async (c) => c.json({ enabled: await aiReady(deps) }))

  routes.get('/leads/:id/brief', async (c) => {
    const id = leadId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const result = await readBrief(deps, id)
    if (!result.ok) return c.json({ error: result.error }, 404)
    return c.json({ brief: result.value })
  })

  routes.post('/leads/:id/brief', async (c) => {
    const id = leadId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const result = await writeBrief(deps, id, currentUser(c).id)
    if (result.ok) return c.json({ brief: result.value })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      STATUS[result.error] ?? 500,
    )
  })

  return routes
}
