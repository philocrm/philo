import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { intakeForms } from '../db/schema.ts'
import { readEmailSettings } from '../email/settings.ts'
import { fieldsOf } from '../fields/service.ts'
import { defaultFunnelId } from '../funnels/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { FormDefinition } from './definition.ts'
import { embedScript, pageHeaders, PAGE_ATTRIBUTION_KEYS, renderFormPage, renderThanksPage } from './page.ts'
import { readDefinition } from './service.ts'
import { signFormToken, tokenSecret } from './token.ts'

/** A form as its public page needs it — ADR-0032. */
export interface PublicForm {
  id: number
  formKey: string
  allowedOrigins: string
  pipelineId: number | null
  definition: FormDefinition | null
}

export async function findPublicForm(ctx: PhiloTenantContext, formKey: string): Promise<PublicForm | undefined> {
  const [row] = await ctx.db
    .select({
      id: intakeForms.id,
      formKey: intakeForms.formKey,
      allowedOrigins: intakeForms.allowedOrigins,
      pipelineId: intakeForms.pipelineId,
      definition: intakeForms.definition,
    })
    .from(intakeForms)
    .where(eq(intakeForms.formKey, formKey))
    .limit(1)
  return row === undefined ? undefined : { ...row, definition: readDefinition(row.definition) }
}

function origins(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((origin): origin is string => typeof origin === 'string') : []
  } catch {
    return []
  }
}

function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end -= 1
  return url.slice(0, end)
}

export interface PageState {
  carried: Record<string, string>
  values?: Record<string, string[]> | undefined
  errors?: Record<string, string> | undefined
  embedded: boolean
}

/** The form's page as an answer, with its headers; `status` is 422 when it shows errors. */
export async function answerWithPage(
  c: Context,
  ctx: PhiloTenantContext,
  form: PublicForm & { definition: FormDefinition },
  state: PageState,
  status: 200 | 422 = 200,
): Promise<Response> {
  const nonce = randomBytes(16).toString('base64')
  const funnelId = form.pipelineId ?? (await defaultFunnelId(ctx.db))
  const fields = funnelId === undefined ? [] : await fieldsOf(ctx.db, funnelId)
  const { businessName, leadLanguage } = await readEmailSettings(ctx.db)
  const html = renderFormPage({
    definition: form.definition,
    fields,
    businessName,
    language: leadLanguage,
    action: `${trimTrailingSlashes(ctx.urls.publicBaseUrl)}/api/intake/${form.formKey}`,
    token: signFormToken(await tokenSecret(ctx.db), form.formKey),
    nonce,
    carried: state.carried,
    values: state.values,
    errors: state.errors,
    embedded: state.embedded,
  })
  return c.body(
    html,
    status,
    pageHeaders({ nonce, origins: origins(form.allowedOrigins), redirectUrl: form.definition.redirectUrl }),
  )
}

/** After a submission: the operator's address, or the form's message. */
export async function answerWithThanks(
  c: Context,
  ctx: PhiloTenantContext,
  form: PublicForm & { definition: FormDefinition },
  embedded: boolean,
): Promise<Response> {
  if (form.definition.redirectUrl !== null) {
    c.header('Cache-Control', 'no-store')
    return c.redirect(form.definition.redirectUrl, 303)
  }
  const nonce = randomBytes(16).toString('base64')
  const { businessName, leadLanguage } = await readEmailSettings(ctx.db)
  const html = renderThanksPage({ definition: form.definition, nonce, embedded, businessName, language: leadLanguage })
  return c.body(html, 200, pageHeaders({ nonce, origins: origins(form.allowedOrigins), redirectUrl: null }))
}

/** What a page view carries on as attribution: the fixed keys only, capped. */
export function carriedFrom(query: Record<string, string>): Record<string, string> {
  const carried: Record<string, string> = {}
  for (const key of PAGE_ATTRIBUTION_KEYS) {
    const value = query[key]
    if (value !== undefined && value !== '') carried[key] = value.slice(0, 2_000)
  }
  return carried
}

function notFound(c: Context) {
  c.header('Cache-Control', 'no-store')
  return c.text('Not found', 404)
}

/** The page and the embed — public, no credential, like the intake endpoint. */
export function createFormPageRoutes(deps: { tenant: PhiloTenantContext }): Hono {
  const routes = new Hono()

  routes.get('/:formKey/embed.js', async (c) => {
    const form = await findPublicForm(deps.tenant, c.req.param('formKey'))
    if (form?.definition === undefined || form.definition === null) return notFound(c)
    const pageUrl = `${trimTrailingSlashes(deps.tenant.urls.publicBaseUrl)}/f/${form.formKey}`
    return c.body(embedScript(pageUrl, form.definition.title), 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    })
  })

  routes.get('/:formKey', async (c) => {
    const form = await findPublicForm(deps.tenant, c.req.param('formKey'))
    if (form === undefined || form.definition === null) return notFound(c)
    const query = c.req.query()
    const carried = carriedFrom(query)
    if (carried['_landing_page'] === undefined && query['embed'] !== '1') carried['_landing_page'] = c.req.path
    const referrer = c.req.header('referer')
    if (carried['_referrer'] === undefined && referrer !== undefined && query['embed'] !== '1') {
      carried['_referrer'] = referrer.slice(0, 2_000)
    }
    return answerWithPage(
      c,
      deps.tenant,
      { ...form, definition: form.definition },
      { carried, embedded: query['embed'] === '1' },
    )
  })

  return routes
}
