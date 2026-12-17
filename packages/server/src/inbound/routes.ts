import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import { kickBlobDeletions } from '../blobs/upkeep.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeFeed } from '../events/feed.ts'
import { readJsonBody } from '../json-body.ts'
import {
  approveDraft,
  discardDraft,
  listDrafts,
  sendMessage,
  updateDraft,
  type MessageDeps,
  type MessageError,
} from '../messages/service.ts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import { contentDisposition } from '../leads/routes.ts'
import { assignUnmatched, discardUnmatched, getHeldAttachment, listUnmatched, type QueueError } from './queue.ts'

/**
 * Mail waiting on a person — ADR-0019: the review queue of unmatched inbound
 * mail, and drafts held for approval. Every route is open to any user
 * (ADR-0012); approving takes the PWA's own credential.
 */
export interface MessageQueueRoutesDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  changes: ChangeFeed
  messages: MessageDeps
  attachmentQuota: AttachmentQuota
}

const DRAFT_STATUS: Partial<Record<MessageError, ContentfulStatusCode>> = {
  invalid_request: 400,
  invalid_query: 400,
  invalid_subject: 400,
  invalid_body: 400,
  message_not_found: 404,
  approval_needs_person: 403,
  spam: 422,
  not_configured: 409,
  draft_changed: 409,
}

const STATUS: Record<QueueError, ContentfulStatusCode> = {
  invalid_query: 400,
  invalid_lead: 400,
  message_not_found: 404,
  lead_not_found: 404,
}

function parseId(raw: string): number | undefined {
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : undefined
}

export function createMessageQueueRoutes(deps: MessageQueueRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  routes.get('/unmatched', async (c) => {
    const result = listUnmatched(deps.tenant.db, { limit: c.req.query('limit'), before: c.req.query('before') })
    return result.ok ? c.json(result.value) : c.json({ error: result.error }, STATUS[result.error])
  })

  routes.post('/:id/assign', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'message_not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await assignUnmatched(deps.tenant.db, deps.tenant.blobs, id, body['leadId'], actorOf(c), deps.attachmentQuota)
    if (!result.ok) return c.json({ error: result.error }, STATUS[result.error])
    if (result.value.leadId !== null) deps.changes.publishMessages(deps.tenant.db, result.value.leadId, [result.value.id], actorOf(c))
    return c.json({ message: result.value })
  })

  /** A file held with a queued message. Always a download, as lead attachments are. */
  routes.get('/:id/attachments/:attachmentId', async (c) => {
    const id = parseId(c.req.param('id'))
    const attachmentId = parseId(c.req.param('attachmentId'))
    const file =
      id === undefined || attachmentId === undefined ? undefined : await getHeldAttachment(deps.tenant.db, deps.tenant.blobs, id, attachmentId)
    if (file === undefined) return c.json({ error: 'attachment_not_found' }, 404)
    return c.body(file.body, 200, {
      'Content-Type': file.contentType,
      'Content-Length': String(file.size),
      'Content-Disposition': contentDisposition(file.filename),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    })
  })

  routes.get('/drafts', async (c) => {
    const result = await listDrafts(deps.tenant, { limit: c.req.query('limit') })
    return result.ok ? c.json(result.value) : c.json({ error: result.error }, DRAFT_STATUS[result.error] ?? 400)
  })

  /** Edits a draft's subject or body. */
  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'message_not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await updateDraft(deps.tenant, id, { subject: body['subject'], body: body['body'] })
    if (!result.ok) return c.json({ error: result.error }, DRAFT_STATUS[result.error] ?? 400)
    if (result.value.leadId !== null) deps.changes.publishMessages(deps.tenant.db, result.value.leadId, [result.value.id], actorOf(c))
    return c.json({ message: result.value })
  })

  /**
   * A person's approval sends the draft. An API key or connector gets 403.
   * `emailHash` is the draft's `draftHash` as the person read it; 409
   * `draft_changed` when the stored text is no longer that.
   */
  routes.post('/:id/approve', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'message_not_found' }, 404)
    const body = await readJsonBody(c)
    const result = await approveDraft(deps.tenant, id, actorOf(c), body?.['emailHash'])
    if (!result.ok) return c.json({ error: result.error }, DRAFT_STATUS[result.error] ?? 400)
    void sendMessage(deps.messages, result.value.id)
    return c.json({ message: result.value })
  })

  /** Discards a draft, or a message waiting in the review queue. */
  routes.delete('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined || !(await discardDraft(deps.tenant, id) || discardUnmatched(deps.tenant.db, id))) {
      return c.json({ error: 'message_not_found' }, 404)
    }
    // A queued message's held files go with it — ADR-0027.
    kickBlobDeletions(deps.tenant.db, deps.tenant.blobs)
    return c.body(null, 204)
  })

  return routes
}
