import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { currentUser, type AuthEnv } from '../auth/middleware.ts'
import { readBrief, writeBrief } from './brief.ts'
import { draftReply } from './reply.ts'
import { suggestFields } from './fields.ts'
import { suggestNextStep } from './next-step.ts'
import { compileSearch } from './search.ts'
import { readJsonBody } from '../json-body.ts'
import { aiReady, type AiDeps } from './service.ts'

const STATUS: Record<string, ContentfulStatusCode> = {
  not_found: 404,
  ai_off: 409,
  busy: 409,
  limit_reached: 429,
  model_failed: 502,
  invalid_instruction: 400,
  invalid_subject: 502,
  invalid_body: 502,
  no_email: 409,
  not_configured: 409,
  spam: 409,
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

  /** A reply drafted into the approval queue — roadmap 12.2. Never sent without a person's approval. */
  routes.post('/leads/:id/reply', async (c) => {
    const id = leadId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await draftReply(deps, id, currentUser(c).id, body['instruction'])
    if (result.ok) return c.json({ message: result.value }, 201)
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      STATUS[result.error] ?? 500,
    )
  })

  /** Suggested values for empty fields — roadmap 12.3. Nothing is written until a person accepts one. */
  routes.post('/leads/:id/fields', async (c) => {
    const id = leadId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const result = await suggestFields(deps, id, currentUser(c).id)
    if (result.ok) return c.json({ suggestions: result.value })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      STATUS[result.error] ?? 500,
    )
  })

  /** A proposed next step — roadmap 12.5. Nothing is written until a person saves it. */
  routes.post('/leads/:id/next-step', async (c) => {
    const id = leadId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const result = await suggestNextStep(deps, id, currentUser(c).id)
    if (result.ok) return c.json({ suggestion: result.value })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      STATUS[result.error] ?? 500,
    )
  })

  /** A plain-language request turned into the lead list's search — roadmap 12.4. Reads no lead. */
  routes.post('/search', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await compileSearch(deps, currentUser(c).id, body)
    if (result.ok) return c.json({ query: result.value })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      result.error === 'invalid_request' ? 400 : (STATUS[result.error] ?? 500),
    )
  })

  return routes
}
