import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { clientKey } from '../client-key.ts'
import { readEmailSettings } from '../email/settings.ts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import { pageHeaders } from '../forms/page.ts'
import { TokenBucket } from '../intake/rate-limit.ts'
import { MAX_PAGE_BODY_BYTES } from '../intake/routes.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { urlUnder } from '../trim-slashes.ts'
import { renderPortalBusy, renderPortalGone, renderPortalPage } from './page.ts'
import { readChatSettings } from '../chat/service.ts'
import type { Language } from '../i18n/languages.ts'
import { portalForm, submitPortalAnswers } from './answers.ts'
import { portalMeetings } from './meetings.ts'
import { openPortal, portalStatus } from './service.ts'

/*
 * `GET /p/{token}` — ADR-0041. Public: the token is the only credential, so a
 * caller gets a few tries a minute, and every miss looks the same.
 */

const BURST = 20
const REFILL_PER_SECOND = 1 / 6

export interface PortalPageDeps {
  tenant: PhiloTenantContext
  trustProxy?: boolean | undefined
  now?: (() => Date) | undefined
  /** The per-lead file limits staff uploads use — answers count against the same. */
  quota: AttachmentQuota
}


function nonce(): string {
  return randomBytes(16).toString('base64')
}

function html(
  c: Context,
  body: string,
  nonceValue: string,
  status: 200 | 400 | 404 | 413 | 429 = 200,
  chat = false,
) {
  const headers = pageHeaders({ nonce: nonceValue, origins: [], redirectUrl: null })
  // The chat widget talks to Philo's own chat API — ADR-0041, 19.1c.
  if (chat) headers['Content-Security-Policy'] = `${headers['Content-Security-Policy']}; connect-src 'self'`
  // The token is in the address: no other site may frame the page.
  headers['Content-Security-Policy'] = (headers['Content-Security-Policy'] ?? '').replace(
    /frame-ancestors [^;]*/,
    "frame-ancestors 'none'",
  )
  return c.body(body, status, headers)
}

export function createPortalPageRoutes(deps: PortalPageDeps): Hono {
  const routes = new Hono()
  const bucket = new TokenBucket({ capacity: BURST, refillPerSecond: REFILL_PER_SECOND })
  const now = () => deps.now?.() ?? new Date()

  /** Meetings, and the chat widget when chat is on. */
  async function pageExtras(leadId: number, token: string, language: Language) {
    const meetings = await portalMeetings(deps.tenant, leadId, language, now())
    const chatOn = (await readChatSettings(deps.tenant.db)).enabled
    const scriptUrl = urlUnder(deps.tenant.urls.publicBaseUrl, '/chat.js')
    return { meetings, chat: chatOn ? { token, scriptUrl } : undefined }
  }

  routes.get('/:token', async (c) => {
    const n = nonce()
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return html(c, renderPortalBusy(n, language), n, 429)
    const visit = await openPortal(deps.tenant.db, c.req.param('token'), now())
    const status = visit === undefined ? undefined : await portalStatus(deps.tenant.db, visit.leadId)
    if (status === undefined) return html(c, renderPortalGone(n, language), n, 404)
    const form = await portalForm(deps.tenant.db, visit!.leadId)
    const needed = { action: c.req.path, questions: form.questions, fields: form.fields, sent: c.req.query('sent') === '1' }
    const extras = await pageExtras(visit!.leadId, c.req.param('token'), language)
    return html(c, renderPortalPage({ nonce: n, language, businessName, status, needed, ...extras }), n, 200, !!extras.chat)
  })

  const limit = bodyLimit({
    maxSize: MAX_PAGE_BODY_BYTES,
    onError: (c) => c.text('Too large', 413),
  })
  routes.post('/:token', limit, async (c) => {
    const n = nonce()
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return html(c, renderPortalBusy(n, language), n, 429)
    const visit = await openPortal(deps.tenant.db, c.req.param('token'), now())
    const status = visit === undefined ? undefined : await portalStatus(deps.tenant.db, visit.leadId)
    if (status === undefined) return html(c, renderPortalGone(n, language), n, 404)
    let raw: Record<string, string | File | (string | File)[]>
    try {
      raw = await c.req.parseBody({ all: true })
    } catch {
      raw = {}
    }
    const result = await submitPortalAnswers(deps.tenant, visit!.leadId, raw, { quota: deps.quota, language })
    // Saved: back to the page by GET, so a reload never posts twice.
    if (result.ok) return c.redirect(`${c.req.path}?sent=1`, 303)
    const form = await portalForm(deps.tenant.db, visit!.leadId)
    const needed = {
      action: c.req.path,
      questions: form.questions,
      fields: form.fields,
      values: result.values,
      errors: result.errors,
    }
    const extras = await pageExtras(visit!.leadId, c.req.param('token'), language)
    return html(c, renderPortalPage({ nonce: n, language, businessName, status, needed, ...extras }), n, 400, !!extras.chat)
  })

  return routes
}
