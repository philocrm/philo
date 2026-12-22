import { Hono } from 'hono'
import { currentUser, type AuthEnv } from '../auth/middleware.ts'
import { chatHub } from '../chat/hub.ts'
import { readJsonBody } from '../json-body.ts'
import { parseId } from '../path-id.ts'
import { openEventStream, type LiveTuning, type StreamSlots } from '../sse.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { deskHub } from './hub.ts'
import {
  claimConversation,
  createSavedReply,
  deleteSavedReply,
  listDesk,
  listSavedReplies,
  releaseConversation,
  renderSavedReply,
  updateSavedReply,
  type DeskTarget,
  type SavedReplyError,
} from './service.ts'

/** The desk and saved replies — ADR-0038, roadmap 17.2. */

export interface DeskRouteDeps {
  tenant: PhiloTenantContext
  streams: StreamSlots
  liveTuning?: LiveTuning | undefined
}

function targetOf(kind: string | undefined, raw: string | undefined): DeskTarget | undefined {
  const id = parseId(raw)
  if (id === undefined) return undefined
  return kind === 'lead' || kind === 'chat' ? { kind, id } : undefined
}

function personOf(user: { id: number; name: string | null; email: string }) {
  return { userId: user.id, name: user.name ?? user.email }
}

export function createDeskRoutes(deps: DeskRouteDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const ctx = deps.tenant

  routes.get('/', async (c) => c.json({ items: await listDesk(ctx), people: deskHub(ctx).people() }))

  routes.get('/events', (c) => {
    const person = personOf(currentUser(c))
    return openEventStream(
      c,
      deps.streams,
      (send) => {
        const hub = deskHub(ctx)
        const leave = hub.join(person, (event) => send(event.type, event))
        const quietChats = chatHub(ctx).listenAll((_chat, event) => {
          if (event.type !== 'typing') send('changed', { type: 'changed', key: '*' })
        })
        const quietLeads = ctx.feed.listen((event) => {
          if (event.type === 'lead.message' && event.data.leadId !== undefined) {
            send('changed', { type: 'changed', key: `lead:${event.data.leadId}` })
          }
        })
        return () => {
          quietLeads()
          quietChats()
          leave()
        }
      },
      deps.liveTuning,
    )
  })

  routes.post('/:kind/:id/claim', async (c) => {
    const target = targetOf(c.req.param('kind'), c.req.param('id'))
    if (target === undefined) return c.json({ error: 'not_found' }, 404)
    const claimed = await claimConversation(ctx, target, currentUser(c).id)
    if (!claimed.ok) return c.json({ error: claimed.error }, 404)
    deskHub(ctx).publish({ type: 'claim', key: `${target.kind}:${target.id}` })
    return c.json({ claim: claimed.value })
  })

  routes.post('/:kind/:id/release', async (c) => {
    const target = targetOf(c.req.param('kind'), c.req.param('id'))
    if (target === undefined) return c.json({ error: 'not_found' }, 404)
    await releaseConversation(ctx.db, target)
    deskHub(ctx).publish({ type: 'claim', key: `${target.kind}:${target.id}` })
    return c.body(null, 204)
  })

  /** Someone at the desk is writing in this conversation: a hint for the others. */
  routes.post('/:kind/:id/typing', (c) => {
    const target = targetOf(c.req.param('kind'), c.req.param('id'))
    if (target === undefined) return c.json({ error: 'not_found' }, 404)
    const person = personOf(currentUser(c))
    deskHub(ctx).publish({ type: 'typing', key: `${target.kind}:${target.id}`, ...person })
    return c.body(null, 204)
  })

  return routes
}

const REPLY_STATUS: Record<SavedReplyError, 400 | 404 | 409> = {
  invalid_title: 400,
  invalid_body: 400,
  too_many: 409,
  not_found: 404,
}

/** Reading and filling in is any user's; writing is an admin's (app.ts lists the user routes). */
export function createSavedReplyRoutes(deps: { tenant: PhiloTenantContext }): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const ctx = deps.tenant

  routes.get('/', async (c) => c.json({ replies: await listSavedReplies(ctx.db) }))

  routes.post('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const created = await createSavedReply(ctx.db, body)
    if (!created.ok) return c.json({ error: created.error }, REPLY_STATUS[created.error])
    return c.json({ reply: created.value }, 201)
  })

  routes.patch('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const updated = await updateSavedReply(ctx.db, id, body)
    if (!updated.ok) return c.json({ error: updated.error }, REPLY_STATUS[updated.error])
    return c.json({ reply: updated.value })
  })

  routes.delete('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isSafeInteger(id) || id <= 0 || !(await deleteSavedReply(ctx.db, id))) {
      return c.json({ error: 'not_found' }, 404)
    }
    return c.body(null, 204)
  })

  /** `{ leadId }` fills in that lead's details; none (an anonymous chat) leaves them empty. */
  routes.post('/:id/render', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404)
    const body = (await readJsonBody(c)) ?? {}
    const raw = body['leadId']
    if (raw !== undefined && raw !== null && (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const rendered = await renderSavedReply(ctx, id, typeof raw === 'number' ? raw : null)
    if (!rendered.ok) return c.json({ error: rendered.error }, rendered.error === 'not_found' ? 404 : 422)
    return c.json({ text: rendered.value })
  })

  return routes
}
