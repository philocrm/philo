import { Hono, type Context } from 'hono'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import { readJsonBody } from '../json-body.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { getForm, setFormDefinition, type FormRecord } from './service.ts'

export interface FormRoutesDeps {
  tenant: PhiloTenantContext
}

/** Without trailing slashes. A loop, not a regex that backtracks on a long run of them. */
function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end -= 1
  return url.slice(0, end)
}

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return undefined
  const id = Number(raw)
  return id > 0 ? id : undefined
}

function notFound(c: Context) {
  return c.json({ error: 'not_found' }, 404)
}

/**
 * Intake forms and the pages Philo serves for them — ADR-0032. Reading is
 * open to any user; setting a definition is admin-only (not in the user routes).
 */
export function createFormRoutes(deps: FormRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const base = trimTrailingSlashes(deps.tenant.urls.publicBaseUrl)
  const present = (form: FormRecord) => ({
    ...form,
    intakeUrl: `${base}/api/intake/${form.formKey}`,
    pageUrl: form.definition === null ? null : `${base}/f/${form.formKey}`,
  })

  routes.get('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const form = await getForm(deps.tenant, id)
    return form === undefined ? notFound(c) : c.json({ form: present(form) })
  })

  /** `{ definition }` replaces the page's definition; `{ definition: null }` stops serving it. */
  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    const body = await readJsonBody(c)
    if (id === undefined || body === undefined || !('definition' in body)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const result = await setFormDefinition(deps.tenant, id, body['definition'])
    if (!result.ok) {
      if (result.error === 'not_found') return notFound(c)
      return c.json({ error: result.error, ...(result.key === undefined ? {} : { key: result.key }) }, 422)
    }
    deps.tenant.feed.publish('funnel.changed', result.value.funnelId, actorOf(c))
    return c.json({ form: present(result.value) })
  })

  return routes
}
