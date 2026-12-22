import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { parseFunnelParam, resolveFunnelId } from '../funnels/service.ts'
import { readJsonBody } from '../json-body.ts'
import { rulesNamingStage } from '../rules/service.ts'
import type { Result } from '../result.ts'
import { getSequence, previewSequence, setSequence, type SequenceError } from '../sequences/service.ts'
import {
  createStage,
  deleteStage,
  funnelOfStage,
  listStages,
  reorderStages,
  updateStage,
  type StageError,
  type StageRecord,
} from './service.ts'

export interface StageRoutesDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
}

/**
 * Service error codes to HTTP. A table rather than inline `if`s so a code added
 * to the service has exactly one place it can be forgotten, and TypeScript
 * points at it.
 */
const STAGE_STATUS: Record<StageError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_name: 400,
  invalid_terminal: 400,
  invalid_ask_field: 400,
  invalid_portal_label: 400,
  invalid_portal_message: 400,
  invalid_portal_requests: 400,
  invalid_order: 400,
  // The request was well-formed and the funnel's state is what refused it.
  stage_not_empty: 409,
  stage_in_use: 409,
  last_stage: 409,
  too_many_stages: 409,
  no_pipeline: 503,
  funnel_not_found: 404,
}

function fail(c: Context, error: StageError) {
  return c.json({ error }, STAGE_STATUS[error])
}

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function sequenceFail(c: Context, result: { error: SequenceError; key?: string }) {
  const status = result.error === 'not_found' ? 404 : 400
  return c.json(result.key === undefined ? { error: result.error } : { error: result.error, step: Number(result.key) }, status)
}

export function createStageRoutes(deps: StageRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  function changed(c: Context<AuthEnv>, funnelId: number | undefined): void {
    if (funnelId !== undefined) deps.tenant.feed.publish('funnel.changed', funnelId, actorOf(c))
  }

  function respondStage(c: Context<AuthEnv>, result: Result<StageRecord, StageError>, funnelId: number | undefined) {
    if (!result.ok) return fail(c, result.error)
    changed(c, funnelId)
    return c.json({ stage: result.value })
  }

  function respondList(c: Context<AuthEnv>, result: Result<StageRecord[], StageError>, funnelId: number | undefined) {
    if (!result.ok) return fail(c, result.error)
    changed(c, funnelId)
    return c.json({ stages: result.value })
  }

  // `?funnel=<id>` scopes the collection routes — ADR-0009. Absent means the
  // default funnel, which is every route's behavior from before funnels.
  routes.get('/', async (c) => {
    const funnel = parseFunnelParam(c.req.query('funnel'))
    if (funnel === null) return c.json({ error: 'invalid_request' }, 400)
    const result = await listStages(deps.tenant, funnel)
    return result.ok ? c.json({ stages: result.value }) : fail(c, result.error)
  })

  routes.post('/', async (c) => {
    const funnel = parseFunnelParam(c.req.query('funnel'))
    if (funnel === null) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await createStage(deps.tenant, body, funnel)
    if (!result.ok) return fail(c, result.error)
    changed(c, await resolveFunnelId(deps.tenant.db, funnel))
    return c.json({ stage: result.value }, 201)
  })

  /**
   * A named action rather than a PATCH on the collection, because it takes the
   * whole funnel at once — see reorderStages for why a partial order is refused.
   *
   * Nothing else answers POST under this router besides `/`, so it is not
   * competing with `/:id` for the path; keep it above them anyway, so adding a
   * `POST /:id/...` route later cannot quietly turn "reorder" into an id.
   */
  routes.post('/reorder', async (c) => {
    const funnel = parseFunnelParam(c.req.query('funnel'))
    if (funnel === null) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await reorderStages(deps.tenant, body['stageIds'], funnel)
    return respondList(c, result, await resolveFunnelId(deps.tenant.db, funnel))
  })

  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await updateStage(deps.tenant, id, body)
    return respondStage(c, result, await funnelOfStage(deps.tenant, id))
  })

  /**
   * Answers with the whole funnel rather than 204: a delete renumbers nothing
   * but does change what the board may show next, and one round trip is cheaper
   * than the refetch every caller would otherwise make.
   */
  routes.delete('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    // Read first: once it is gone, nothing says which funnel it was in.
    const funnelId = await funnelOfStage(deps.tenant, id)
    const result = await deleteStage(deps.tenant, id)
    // ADR-0014: the refusal names the rules, so the operator knows what to fix.
    if (!result.ok && result.error === 'stage_in_use') {
      return c.json({ error: 'stage_in_use', rules: await rulesNamingStage(deps.tenant.db, id) }, 409)
    }
    return respondList(c, result, funnelId)
  })

  // A stage's follow-up sequence — ADR-0035. Any user reads; an admin edits.
  routes.get('/:id/sequence', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await getSequence(deps.tenant, id)
    return result.ok ? c.json({ sequence: result.value }) : sequenceFail(c, result)
  })

  routes.patch('/:id/sequence', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await setSequence(deps.tenant, id, body)
    return result.ok ? c.json({ sequence: result.value }) : sequenceFail(c, result)
  })

  routes.post('/:id/sequence/preview', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await previewSequence(deps.tenant, id, body)
    return result.ok ? c.json({ steps: result.value }) : sequenceFail(c, result)
  })

  return routes
}
