import { Hono } from 'hono'
import { actorOf, currentUser, type AuthEnv } from '../auth/middleware.ts'
import { touchClaim } from '../desk/service.ts'
import { readJsonBody } from '../json-body.ts'
import { composeMessage, sendMessage, type MessageDeps } from '../messages/service.ts'
import { openEventStream, type LiveTuning, type StreamSlots } from '../sse.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { AiDeps } from '../ai/service.ts'
import { pauseAi, suggestChatReply } from './ai.ts'
import { chatHub } from './hub.ts'
import { CHANNEL, chatById, chatMessages, closeChat, listChats, staffSays } from './service.ts'

/** Web chats for people — ADR-0038. Any user; the desk (17.2) is built on these. */

export interface ChatRouteDeps {
  tenant: PhiloTenantContext
  messages: MessageDeps
  streams: StreamSlots
  liveTuning?: LiveTuning | undefined
  ai: AiDeps
}

function parseId(raw: string | undefined): number | undefined {
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function createChatStaffRoutes(deps: ChatRouteDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const ctx = deps.tenant

  routes.get('/', async (c) => {
    const raw = c.req.query('status') ?? 'open'
    if (raw !== 'open' && raw !== 'closed' && raw !== 'all') return c.json({ error: 'invalid_request' }, 400)
    return c.json({ chats: await listChats(ctx.db, raw) })
  })

  routes.get('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    const chat = id === undefined ? undefined : await chatById(ctx.db, id)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404)
    return c.json({
      chat: {
        id: chat.id,
        status: chat.status,
        leadId: chat.leadId,
        origin: chat.origin,
        createdAt: chat.createdAt.toISOString(),
        lastAt: chat.lastAt.toISOString(),
        watched: chatHub(ctx).watched(chat.publicId),
        aiPaused: chat.aiPaused,
      },
      messages: await chatMessages(ctx.db, chat),
    })
  })

  routes.get('/:id/events', async (c) => {
    const id = parseId(c.req.param('id'))
    const chat = id === undefined ? undefined : await chatById(ctx.db, id)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404)
    return openEventStream(
      c,
      deps.streams,
      (send) => chatHub(ctx).listen(chat.publicId, (event) => send(event.type, event)),
      deps.liveTuning,
    )
  })

  routes.post('/:id/messages', async (c) => {
    const id = parseId(c.req.param('id'))
    const chat = id === undefined ? undefined : await chatById(ctx.db, id)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    if (chat.leadId !== null) {
      // An attached chat is the lead's conversation: the reply goes through the
      // lead's messages, with its approval rules — ADR-0034.
      const result = await composeMessage(
        ctx,
        chat.leadId,
        { body: body['text'], channel: CHANNEL, to: chat.publicId },
        actorOf(c),
        deps.messages.channels,
      )
      if (!result.ok)
        return c.json(
          { error: result.error },
          result.error === 'invalid_request' || result.error === 'invalid_body' ? 400 : 409,
        )
      if (result.value.status === 'queued') await sendMessage(deps.messages, result.value.id)
      await touchClaim(ctx.db, { kind: 'chat', id: chat.id }, currentUser(c).id)
      // A person answered: the AI stays out of this chat from now on.
      await pauseAi(ctx, chat.id)
      return c.json({ message: { id: `m${result.value.id}`, status: result.value.status } }, 201)
    }
    const said = await staffSays(ctx, chat, body['text'], actorOf(c), new Date())
    if (!said.ok)
      return c.json({ error: said.error }, said.error === 'attached' ? 409 : said.error === 'not_found' ? 404 : 400)
    await touchClaim(ctx.db, { kind: 'chat', id: chat.id }, currentUser(c).id)
    await pauseAi(ctx, chat.id)
    return c.json({ message: { ...said.value, status: 'sent' } }, 201)
  })

  /** A reply the AI proposes for a person to read, edit and send — ADR-0038, 17.3. */
  routes.post('/:id/suggest', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'not_found' }, 404)
    const suggested = await suggestChatReply(deps.ai, id, currentUser(c).id)
    if (!suggested.ok) {
      const status = suggested.error === 'not_found' ? 404 : suggested.error === 'ai_off' ? 409 : suggested.error === 'busy' || suggested.error === 'limit_reached' ? 429 : suggested.error === 'no_suggestion' ? 422 : 502
      return c.json({ error: suggested.error }, status)
    }
    return c.json({ text: suggested.value })
  })

  routes.post('/:id/typing', async (c) => {
    const id = parseId(c.req.param('id'))
    const chat = id === undefined ? undefined : await chatById(ctx.db, id)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404)
    chatHub(ctx).publish(chat.publicId, { type: 'typing', who: 'staff' })
    return c.body(null, 204)
  })

  routes.post('/:id/close', async (c) => {
    const id = parseId(c.req.param('id'))
    const chat = id === undefined ? undefined : await chatById(ctx.db, id)
    if (chat === undefined) return c.json({ error: 'not_found' }, 404)
    await closeChat(ctx, chat)
    return c.body(null, 204)
  })

  return routes
}
