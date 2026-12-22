import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { clientKey } from '../client-key.ts'
import { TokenBucket } from '../intake/rate-limit.ts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import type { LeadCreatedHook } from '../notify.ts'
import { openKeyedEventStream, StreamSlots, type LiveTuning } from '../sse.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { answerVisitor, type ResponderDeps } from './ai.ts'
import { chatHub } from './hub.ts'
import { chatScript } from './script.ts'
import { readEmailSettings } from '../email/settings.ts'
import { translator } from '../i18n/catalog.ts'
import { openPortal } from '../portal/service.ts'
import {
  attachChat,
  chatByToken,
  chatMessages,
  chatOrigins,
  closeChat,
  readChatSettings,
  startChat,
  submitContact,
  visitorSays,
  type ChatRow,
} from './service.ts'

/** `GET /chat.js` and `/api/chat/*` — ADR-0038. Public: the site list and the chat token are the gates. */

const MAX_BODY_BYTES = 8 * 1024
/** Requests per caller: a burst of 30, then one every two seconds. */
const BURST = 30
const REFILL_PER_SECOND = 0.5
/** New chats per caller: a burst of 5, then one a minute. */
const START_BURST = 5
const START_REFILL_PER_SECOND = 1 / 60
/** Open streams per chat, and for every chat in this app. */
const STREAMS_PER_CHAT = 3
const STREAMS_TOTAL = 200
export const CHAT_TOKEN_HEADER = 'x-philo-chat'

export interface ChatDeps {
  tenant: PhiloTenantContext
  quota: AttachmentQuota
  trustProxy?: boolean | undefined
  onLeadCreated?: LeadCreatedHook | undefined
  live?: LiveTuning | undefined
  /** The AI first responder, when the app has one — ADR-0038, 17.3. */
  responder?: ResponderDeps | undefined
  now?: () => Date
}

export function createChatScriptRoutes(deps: { tenant: PhiloTenantContext }): Hono {
  const app = new Hono()
  app.get('/', async (c) => {
    const { db } = deps.tenant
    const t = translator((await readEmailSettings(db)).leadLanguage)
    return c.body(chatScript(t, await readChatSettings(db)), 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    })
  })
  return app
}

async function view(ctx: PhiloTenantContext, chat: ChatRow) {
  const config = await readChatSettings(ctx.db)
  return {
    chat: {
      greeting: config.greeting,
      askContact: config.askContact,
      attached: chat.leadId !== null,
      status: chat.status,
    },
    messages: await chatMessages(ctx.db, chat),
  }
}

async function body(c: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await c.req.text())
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export function createChatRoutes(deps: ChatDeps): Hono {
  const app = new Hono()
  const bucket = new TokenBucket({ capacity: BURST, refillPerSecond: REFILL_PER_SECOND })
  const starts = new TokenBucket({ capacity: START_BURST, refillPerSecond: START_REFILL_PER_SECOND })
  const streams = new StreamSlots(STREAMS_PER_CHAT, STREAMS_TOTAL)
  const now = deps.now ?? (() => new Date())
  const ctx = deps.tenant

  /** Philo's own public origin: the lead portal's chat — ADR-0041, 19.1c. */
  function ownOrigin(): string | undefined {
    try {
      return new URL(ctx.urls.publicBaseUrl).origin
    } catch {
      return undefined
    }
  }

  async function allowed(c: Context): Promise<Record<string, string> | undefined> {
    // A same-origin GET carries no Origin; the browser's own fetch metadata says where it came from.
    const origin =
      c.req.header('origin') ?? (c.req.header('sec-fetch-site') === 'same-origin' ? ownOrigin() : undefined)
    if (origin === undefined) return undefined
    const sites = await chatOrigins(ctx.db)
    if (!sites.enabled) return undefined
    if (!sites.origins.includes(origin) && origin !== ownOrigin()) return undefined
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
  }

  /** The chat the request's token names, on the site it started on. */
  async function chatOf(c: Context, cors: Record<string, string>): Promise<ChatRow | undefined> {
    const token = c.req.header(CHAT_TOKEN_HEADER)
    if (token === undefined) return undefined
    const chat = await chatByToken(ctx.db, token)
    return chat !== undefined && chat.origin === cors['Access-Control-Allow-Origin'] ? chat : undefined
  }

  app.options('*', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    return c.body(null, 204, {
      ...cors,
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': `Content-Type, ${CHAT_TOKEN_HEADER}`,
      'Access-Control-Max-Age': '86400',
    })
  })

  app.use('*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.body(null, 413) }))

  // A new chat.
  app.post('/', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    if (!starts.take(clientKey(c, deps.trustProxy))) return c.json({ error: 'too_many_requests' }, 429, cors)
    const input = (await body(c)) ?? {}
    const origin = cors['Access-Control-Allow-Origin']!
    if (origin === ownOrigin()) {
      // Philo's own pages start a chat only from the portal, for the lead its link names.
      const visit = typeof input['portal'] === 'string' ? await openPortal(ctx.db, input['portal'], now()) : undefined
      if (visit === undefined) return c.json({ error: 'not_found' }, 404, cors)
      const started = await startChat(ctx, { origin }, now())
      const chat = await attachChat(ctx, started.chat, visit.leadId, now())
      return c.json({ token: started.token, ...(await view(ctx, chat)) }, 201, cors)
    }
    const visitorId = typeof input['visitorId'] === 'string' ? input['visitorId'] : undefined
    const started = await startChat(ctx, { origin, visitorId }, now())
    return c.json({ token: started.token, ...(await view(ctx, started.chat)) }, 201, cors)
  })

  app.get('/', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return c.json({ error: 'too_many_requests' }, 429, cors)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    return c.json(await view(ctx, chat), 200, cors)
  })

  app.get('/events', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    const stream = openKeyedEventStream(
      streams,
      chat.id,
      (send) => chatHub(ctx).listen(chat.publicId, (event) => send(event.type, event), true),
      deps.live,
      cors,
    )
    return stream ?? c.json({ error: 'too_many_requests' }, 429, cors)
  })

  app.post('/messages', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return c.json({ error: 'too_many_requests' }, 429, cors)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    const said = await visitorSays(ctx, chat, (await body(c))?.['text'], deps.quota, now())
    if (!said.ok) return c.json({ error: said.error }, said.error === 'not_found' ? 404 : 400, cors)
    if (deps.responder !== undefined) void answerVisitor(deps.responder, chat.id, said.value.body)
    return c.json({ message: said.value }, 201, cors)
  })

  app.post('/typing', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return c.body(null, 429, cors)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    chatHub(ctx).publish(chat.publicId, { type: 'typing', who: 'visitor' })
    return c.body(null, 204, cors)
  })

  app.post('/contact', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    if (!starts.take(clientKey(c, deps.trustProxy))) return c.json({ error: 'too_many_requests' }, 429, cors)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    const input = (await body(c)) ?? {}
    const result = await submitContact(ctx, chat, input, deps.onLeadCreated, now())
    if (!result.ok) {
      const status = result.error === 'no_stage' ? 503 : result.error === 'attached' ? 409 : result.error === 'not_found' ? 404 : 400
      return c.json({ error: result.error }, status, cors)
    }
    return c.json(await view(ctx, result.value), 200, cors)
  })

  app.post('/close', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    const chat = await chatOf(c, cors)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404, cors)
    await closeChat(ctx, chat)
    return c.body(null, 204, cors)
  })

  return app
}
