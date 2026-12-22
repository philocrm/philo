import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { registerChecklistRoutes } from '../checklist/routes.ts'
import { registerRuleRoutes } from '../rules/routes.ts'
import { registerConversionRoutes } from '../conversions/routes.ts'
import type { ConversionTuning } from '../conversions/dispatch.ts'
import { registerFieldRoutes } from '../fields/routes.ts'
import { readJsonBody } from '../json-body.ts'
import { funnelReport, type ReportError } from '../reports/service.ts'
import { importLeadsCsv, MAX_IMPORT_BYTES } from '../csv/import.ts'
import type { Result } from '../result.ts'
import {
  createFunnel,
  deleteFunnel,
  getFunnel,
  listFunnels,
  parseFunnelParam,
  updateFunnel,
  type FunnelError,
  type FunnelRecord,
} from './service.ts'

export interface FunnelRoutesDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  /** Test sends only; tests substitute the platform. */
  conversionTuning?: ConversionTuning | undefined
}

const FUNNEL_STATUS: Record<FunnelError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_name: 400,
  invalid_from_name: 400,
  invalid_from_address: 400,
  invalid_reply_to: 400,
  invalid_approval: 400,
  invalid_notify_recipients: 400,
  // The request was well-formed and the instance's state is what refused it.
  too_many_funnels: 409,
  funnel_not_empty: 409,
  last_funnel: 409,
}

const REPORT_STATUS: Record<ReportError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_range: 400,
  invalid_target: 400,
  invalid_by: 400,
  invalid_model: 400,
}

function fail(c: Context, error: FunnelError) {
  return c.json({ error }, FUNNEL_STATUS[error])
}

/** Without trailing slashes. A loop, not `/\/+$/`, which backtracks on a long run of them. */
function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end -= 1
  return url.slice(0, end)
}

/** A funnel as answered: each form with the public URL its website posts to. */
function present(funnel: FunnelRecord, base: string) {
  return {
    ...funnel,
    forms: funnel.forms.map((form) => ({
      ...form,
      intakeUrl: `${base}/api/intake/${form.formKey}`,
      pageUrl: form.hasPage ? `${base}/f/${form.formKey}` : null,
    })),
  }
}

/** Funnels — ADR-0009. Open to any credential acting for the user (ADR-0007). */
export function createFunnelRoutes(deps: FunnelRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const base = trimTrailingSlashes(deps.tenant.urls.publicBaseUrl)
  const one = (c: Context, result: Result<FunnelRecord, FunnelError>, status: ContentfulStatusCode = 200) =>
    result.ok ? c.json({ funnel: present(result.value, base) }, status) : fail(c, result.error)
  const all = (c: Context, funnels: FunnelRecord[]) =>
    c.json({ funnels: funnels.map((funnel) => present(funnel, base)) })

  routes.get('/', async (c) => all(c, await listFunnels(deps.tenant)))

  routes.post('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await createFunnel(deps.tenant, body)
    if (result.ok) deps.tenant.feed.publish('funnel.changed', result.value.id, actorOf(c))
    return one(c, result, 201)
  })

  routes.get('/:id', async (c) => {
    const id = parseFunnelParam(c.req.param('id'))
    if (id === null || id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const funnel = await getFunnel(deps.tenant, id)
    return funnel === undefined ? fail(c, 'not_found') : one(c, { ok: true, value: funnel })
  })

  /** A report over a range of days — ADR-0031. Any user may read it. */
  routes.get('/:id/report', async (c) => {
    const id = parseFunnelParam(c.req.param('id'))
    if (id === null || id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await funnelReport(deps.tenant, id, {
      from: c.req.query('from'),
      to: c.req.query('to'),
      target: c.req.query('target'),
      by: c.req.query('by'),
      model: c.req.query('model'),
    })
    if (result.ok) return c.json({ report: result.value })
    return c.json({ error: result.error }, REPORT_STATUS[result.error])
  })

  /**
   * Leads from a CSV file — DESIGN.md (CSV import and export). Admin-only: it
   * files many leads at once. `?dryRun=true` checks every row and files none.
   */
  routes.post('/:id/import', async (c) => {
    const id = parseFunnelParam(c.req.param('id'))
    if (id === null || id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
    if (!contentType.startsWith('text/csv') && !contentType.startsWith('text/plain')) {
      return c.json({ error: 'invalid_content_type' }, 415)
    }
    const dryRun = c.req.query('dryRun') === 'true'
    const text = await c.req.text()
    if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) return c.json({ error: 'payload_too_large' }, 413)
    const actor = actorOf(c)
    const result = await importLeadsCsv(deps.tenant, id, text, actor, {
      dryRun,
      onCreated: async (lead) => await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.created', lead.id, actor),
    })
    if (!result.ok) return c.json({ error: result.error }, result.error === 'not_found' ? 404 : 400)
    // A row in error files nothing; the body still says which rows to fix.
    if (result.value.errors.length > 0) return c.json({ error: 'invalid_rows', import: result.value }, 422)
    return c.json({ import: result.value }, result.value.created > 0 ? 201 : 200)
  })

  /** Patch semantics: a key left out keeps its value; `""` or `[]` clears an override. */
  routes.patch('/:id', async (c) => {
    const id = parseFunnelParam(c.req.param('id'))
    if (id === null || id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    // Approval narrows what agents may send — ADR-0019 — so only a person, on
    // the PWA's own credential, changes it; an agent could otherwise lift it.
    if ('approval' in body && !actorOf(c).startsWith('user:')) {
      return c.json({ error: 'approval_needs_person' }, 403)
    }
    const result = await updateFunnel(deps.tenant, id, body)
    if (result.ok) deps.tenant.feed.publish('funnel.changed', id, actorOf(c))
    return one(c, result)
  })

  /** Answers with the remaining funnels — the default may have changed with it. */
  routes.delete('/:id', async (c) => {
    const id = parseFunnelParam(c.req.param('id'))
    if (id === null || id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await deleteFunnel(deps.tenant, id)
    if (result.ok) deps.tenant.feed.publish('funnel.changed', id, actorOf(c))
    return result.ok ? all(c, result.value) : fail(c, result.error)
  })

  registerFieldRoutes(routes, deps)
  registerChecklistRoutes(routes, deps)
  registerRuleRoutes(routes, deps)
  registerConversionRoutes(routes, deps)

  return routes
}
