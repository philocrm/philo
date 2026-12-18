/*
 * "Reply received" — ADR-0019, "Changes and reply notifications" (#144). A
 * reply the SMTP receiver filed onto a lead by itself is announced through the
 * two channels a new lead is: push and the in-app live stream. Mail a person
 * forwarded, uploaded or assigned is not, because that person already knows,
 * and neither is an auto-reply.
 */

import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeEvent, ChangeFeed } from '../events/feed.ts'
import { getLead } from '../leads/service.ts'
import type { LiveFeed } from './live.ts'
import { buildReplyNotification, createReplyPusher, type PushDeps } from './service.ts'

export interface ReplyNotifyDeps {
  tenant: PhiloTenantContext
  appUrl: string
  changes: ChangeFeed
  live?: LiveFeed | undefined
  push?: PushDeps | undefined
}

/** Whether a change is a reply worth waking someone for. */
export function isNotifiableReply(event: ChangeEvent): boolean {
  const message = event.data.message
  return (
    event.type === 'lead.message' &&
    message !== undefined &&
    message.direction === 'in' &&
    // Not `imported`: a forward from a shared business address files as `system` too.
    message.kind === 'reply' &&
    !message.auto &&
    event.actor === 'system'
  )
}

/** Returns the unsubscribe. A failure is logged; the reply is already stored. */
export function startReplyNotifications(deps: ReplyNotifyDeps): () => void {
  const push = deps.push === undefined ? undefined : createReplyPusher(deps.push)
  return deps.changes.listen(async (event) => {
    if (!isNotifiableReply(event) || event.data.leadId === undefined) return
    const leadId = event.data.leadId
    try {
      if (deps.live !== undefined) {
        const lead = await getLead(deps.tenant.db, leadId)
        if (lead !== undefined && !lead.isSpam) deps.live.publish(buildReplyNotification(lead, deps.appUrl).notification)
      }
    } catch (error: unknown) {
      console.error(`lead ${leadId}: in-app reply notification failed`, error)
    }
    push?.(leadId)
  })
}
