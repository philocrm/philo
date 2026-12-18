import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeFeed } from '../events/feed.ts'
import { parseFunnelParam } from '../funnels/service.ts'
import { readJsonBody } from '../json-body.ts'
import type { Result } from '../result.ts'
import {
  createField,
  deleteField,
  fillFieldFromIntake,
  listFields,
  reorderFields,
  updateField,
  type FieldError,
} from './service.ts'

const FIELD_STATUS: Record<FieldError, ContentfulStatusCode> = {
  funnel_not_found: 404,
  field_not_found: 404,
  invalid_key: 400,
  key_taken: 409,
  invalid_label: 400,
  invalid_type: 400,
  invalid_options: 400,
  invalid_intake_keys: 400,
  field_fixed: 400,
  too_many_fields: 409,
  invalid_order: 400,
  // ADR-0016: a rule names it; the body names the rules.
  field_in_use: 409,
}

function parseId(raw: string | undefined): number | undefined {
  const id = parseFunnelParam(raw)
  return id === null ? undefined : id
}

/**
 * A funnel's typed fields — ADR-0014, under `/funnels/{id}/fields`. Reading is
 * open to every user; the writes are configuration, so app.ts leaves them off
 * USER_API_ROUTES and they need an admin (ADR-0012). Every write tells the
 * feed the funnel changed.
 */
export function registerFieldRoutes(routes: Hono<AuthEnv>, deps: { tenant: PhiloTenantContext; changes: ChangeFeed }): void {
  function respond<T>(c: Context<AuthEnv>, funnelId: number, result: Result<T, FieldError>, wrap: (value: T) => object, status: ContentfulStatusCode = 200) {
    if (!result.ok) {
      const body = result.rules === undefined ? { error: result.error } : { error: result.error, rules: result.rules }
      return c.json(body, FIELD_STATUS[result.error])
    }
    deps.changes.publish('funnel.changed', funnelId, actorOf(c))
    return c.json(wrap(result.value), status)
  }

  routes.get('/:id/fields', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    if (funnelId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await listFields(deps.tenant, funnelId)
    return result.ok ? c.json({ fields: result.value }) : c.json({ error: result.error }, FIELD_STATUS[result.error])
  })

  routes.post('/:id/fields', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await createField(deps.tenant, funnelId, body), (field) => ({ field }), 201)
  })

  /** The whole funnel's fields in their new order. Registered before `/:fieldId` routes so it is never read as an id. */
  routes.post('/:id/fields/reorder', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await reorderFields(deps.tenant, funnelId, body['fieldIds']), (fields) => ({ fields }))
  })

  routes.patch('/:id/fields/:fieldId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const fieldId = parseId(c.req.param('fieldId'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || fieldId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await updateField(deps.tenant, funnelId, fieldId, body), (field) => ({ field }))
  })

  /** Answers with the remaining fields. The values on leads stay — see deleteField. */
  routes.delete('/:id/fields/:fieldId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const fieldId = parseId(c.req.param('fieldId'))
    if (funnelId === undefined || fieldId === undefined) return c.json({ error: 'invalid_request' }, 400)
    return respond(c, funnelId, await deleteField(deps.tenant, funnelId, fieldId), (fields) => ({ fields }))
  })

  /**
   * "Fill from intake answers": fills the field on the funnel's leads that have
   * no value for it. Each lead it changes is published like any other edit.
   */
  routes.post('/:id/fields/:fieldId/fill', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const fieldId = parseId(c.req.param('fieldId'))
    if (funnelId === undefined || fieldId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await fillFieldFromIntake(deps.tenant, funnelId, fieldId, actorOf(c))
    if (!result.ok) return c.json({ error: result.error }, FIELD_STATUS[result.error])
    for (const leadId of result.value.changedLeadIds) {
      await deps.changes.publishLead(deps.tenant.db, 'lead.updated', leadId, actorOf(c))
    }
    return c.json({ filled: result.value.filled, issues: result.value.issues })
  })
}
