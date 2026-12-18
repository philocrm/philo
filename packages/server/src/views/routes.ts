import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { parseFunnelParam } from '../funnels/service.ts'
import { readJsonBody } from '../json-body.ts'
import { createView, deleteView, listViews, updateView, type ViewError, type Viewer } from './service.ts'

const VIEW_STATUS: Record<ViewError, ContentfulStatusCode> = {
  invalid_request: 400,
  invalid_name: 400,
  invalid_query: 400,
  invalid_sort: 400,
  too_many_views: 409,
  view_not_found: 404,
  view_forbidden: 403,
}

function parseId(raw: string | undefined): number | undefined {
  const id = parseFunnelParam(raw)
  return id === null ? undefined : id
}

/** The caller's user, and whether the credential may act as an admin — ADR-0012. */
function viewerOf(c: Context<AuthEnv>): Viewer {
  const principal = c.get('principal')
  if (principal === undefined) throw new Error('viewerOf() requires requireAuth() on the route')
  return { userId: principal.user.id, isAdmin: principal.role === 'admin' }
}

/** Saved views — ADR-0024. Every user may call these; who may change a view is decided per view. */
export function createViewRoutes(deps: { tenant: PhiloTenantContext }): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  routes.get('/', async (c) => c.json({ views: await listViews(deps.tenant, viewerOf(c)) }))

  routes.post('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await createView(deps.tenant, body, viewerOf(c))
    return result.ok ? c.json({ view: result.value }, 201) : c.json({ error: result.error }, VIEW_STATUS[result.error])
  })

  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await updateView(deps.tenant, id, body, viewerOf(c))
    return result.ok ? c.json({ view: result.value }) : c.json({ error: result.error }, VIEW_STATUS[result.error])
  })

  routes.delete('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await deleteView(deps.tenant, id, viewerOf(c))
    return result.ok ? c.body(null, 204) : c.json({ error: result.error }, VIEW_STATUS[result.error])
  })

  return routes
}
