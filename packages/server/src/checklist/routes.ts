import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeFeed } from '../events/feed.ts'
import { parseFunnelParam } from '../funnels/service.ts'
import { readJsonBody } from '../json-body.ts'
import type { Result } from '../result.ts'
import {
  createChecklistItem,
  deleteChecklistItem,
  listChecklistItems,
  reorderChecklistItems,
  updateChecklistItem,
  type ChecklistError,
} from './service.ts'

const CHECKLIST_STATUS: Record<ChecklistError, ContentfulStatusCode> = {
  funnel_not_found: 404,
  item_not_found: 404,
  invalid_key: 400,
  key_taken: 409,
  invalid_question: 400,
  item_fixed: 400,
  too_many_items: 409,
  invalid_order: 400,
  // ADR-0016: a rule tests the item; the body names the rules.
  checklist_item_in_use: 409,
}

function parseId(raw: string | undefined): number | undefined {
  const id = parseFunnelParam(raw)
  return id === null ? undefined : id
}

/**
 * A funnel's screening checklist — ADR-0014, under `/funnels/{id}/checklist`.
 * Reading is open to every user; the writes are configuration, so app.ts
 * leaves them off USER_API_ROUTES and they need an admin (ADR-0012). Every
 * write tells the feed the funnel changed: a lead's overall result moves with
 * the items, though no lead row is written.
 */
export function registerChecklistRoutes(routes: Hono<AuthEnv>, deps: { tenant: PhiloTenantContext; changes: ChangeFeed }): void {
  function respond<T>(
    c: Context<AuthEnv>,
    funnelId: number,
    result: Result<T, ChecklistError>,
    wrap: (value: T) => object,
    status: ContentfulStatusCode = 200,
  ) {
    if (!result.ok) {
      const body = result.rules === undefined ? { error: result.error } : { error: result.error, rules: result.rules }
      return c.json(body, CHECKLIST_STATUS[result.error])
    }
    deps.changes.publish('funnel.changed', funnelId, actorOf(c))
    return c.json(wrap(result.value), status)
  }

  routes.get('/:id/checklist', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    if (funnelId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await listChecklistItems(deps.tenant, funnelId)
    return result.ok ? c.json({ items: result.value }) : c.json({ error: result.error }, CHECKLIST_STATUS[result.error])
  })

  routes.post('/:id/checklist', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await createChecklistItem(deps.tenant, funnelId, body), (item) => ({ item }), 201)
  })

  /** Registered before `/:itemId` routes so it is never read as an id. */
  routes.post('/:id/checklist/reorder', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await reorderChecklistItems(deps.tenant, funnelId, body['itemIds']), (items) => ({ items }))
  })

  routes.patch('/:id/checklist/:itemId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const itemId = parseId(c.req.param('itemId'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || itemId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await updateChecklistItem(deps.tenant, funnelId, itemId, body), (item) => ({ item }))
  })

  /** Answers with the remaining items. Results already recorded on leads stay. */
  routes.delete('/:id/checklist/:itemId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const itemId = parseId(c.req.param('itemId'))
    if (funnelId === undefined || itemId === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await deleteChecklistItem(deps.tenant, funnelId, itemId), (items) => ({ items }))
  })
}
