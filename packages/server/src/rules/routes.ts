import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeFeed } from '../events/feed.ts'
import { parseFunnelParam } from '../funnels/service.ts'
import { readJsonBody } from '../json-body.ts'
import {
  createRule,
  deleteRule,
  enableRule,
  listRules,
  previewRule,
  updateRule,
  type RuleError,
  type RuleResult,
} from './service.ts'

const RULE_STATUS: Record<RuleError, ContentfulStatusCode> = {
  funnel_not_found: 404,
  rule_not_found: 404,
  invalid_stage: 400,
  invalid_condition: 400,
  invalid_hours: 400,
  invalid_answers: 400,
  no_conditions: 400,
  invalid_enabled: 400,
  too_many_rules: 409,
  expected_count_required: 400,
  invalid_expected_count: 400,
  // More leads would move now than the caller was shown: preview again.
  preview_changed: 409,
  // Enabling would close a loop of rules with no wait — ADR-0016.
  rule_cycle: 409,
}

function parseId(raw: string | undefined): number | undefined {
  const id = parseFunnelParam(raw)
  return id === null ? undefined : id
}

/**
 * A funnel's stage-timer rules — ADR-0014, under `/funnels/{id}/rules`.
 * Reading the list is open to every user; everything else is configuration,
 * left off USER_API_ROUTES in app.ts so it needs an admin (ADR-0012).
 */
export function registerRuleRoutes(routes: Hono<AuthEnv>, deps: { tenant: PhiloTenantContext; changes: ChangeFeed }): void {
  function answer(c: Context<AuthEnv>, funnelId: number, result: RuleResult, status: ContentfulStatusCode = 200) {
    if (!result.ok) {
      if ('count' in result) return c.json({ error: result.error, count: result.count }, RULE_STATUS[result.error])
      if ('rules' in result) return c.json({ error: result.error, rules: result.rules }, RULE_STATUS[result.error])
      return c.json({ error: result.error }, RULE_STATUS[result.error])
    }
    deps.changes.publish('funnel.changed', funnelId, actorOf(c))
    return c.json({ rule: result.value }, status)
  }

  routes.get('/:id/rules', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    if (funnelId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await listRules(deps.tenant, funnelId)
    return result.ok ? c.json({ rules: result.value }) : c.json({ error: result.error }, RULE_STATUS[result.error])
  })

  routes.post('/:id/rules', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return answer(c, funnelId, await createRule(deps.tenant, funnelId, body, actorOf(c)), 201)
  })

  routes.patch('/:id/rules/:ruleId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const ruleId = parseId(c.req.param('ruleId'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || ruleId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return answer(c, funnelId, await updateRule(deps.tenant, funnelId, ruleId, body))
  })

  /** The dry run. The body may hold a draft's stages, time condition or answers, to preview an edit before saving it. */
  routes.post('/:id/rules/:ruleId/preview', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const ruleId = parseId(c.req.param('ruleId'))
    const body = (await readJsonBody(c)) ?? {}
    if (funnelId === undefined || ruleId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await previewRule(deps.tenant, funnelId, ruleId, body)
    return result.ok ? c.json(result.value) : c.json({ error: result.error }, RULE_STATUS[result.error])
  })

  /** `{"expectedCount": n}`, the total the preview showed. */
  routes.post('/:id/rules/:ruleId/enable', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const ruleId = parseId(c.req.param('ruleId'))
    const body = await readJsonBody(c)
    if (funnelId === undefined || ruleId === undefined || body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return answer(c, funnelId, await enableRule(deps.tenant, funnelId, ruleId, body['expectedCount']))
  })

  routes.delete('/:id/rules/:ruleId', async (c) => {
    const funnelId = parseId(c.req.param('id'))
    const ruleId = parseId(c.req.param('ruleId'))
    if (funnelId === undefined || ruleId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await deleteRule(deps.tenant, funnelId, ruleId)
    if (!result.ok) return c.json({ error: result.error }, RULE_STATUS[result.error])
    deps.changes.publish('funnel.changed', funnelId, actorOf(c))
    return c.json({ rules: result.value })
  })
}
