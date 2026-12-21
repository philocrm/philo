import type { ChannelInbound } from '@philo/contracts'
import { eq } from 'drizzle-orm'
import { transaction } from '../db/transaction.ts'
import { leadEvents, leadMessages, leads } from '../db/schema.ts'
import { holdAttachments, MAX_INBOUND_BODY_LENGTH, type FileOutcome } from '../inbound/file.ts'
import { sensitiveReasons, withSensitiveFlags } from '../inbound/sensitive.ts'
import { isReplyToken, leadIdForToken } from '../inbound/tokens.ts'
import { addAttachment, type AttachmentQuota } from '../leads/attachments.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { cleanAddress, identityByAddress, linkIdentity, optOut } from './identities.ts'

/*
 * Filing what a chat driver received — ADR-0034. The same rule as email
 * (ADR-0019): a reply token, then a known identity, else the review queue.
 */

export type ChannelFileOutcome = FileOutcome | { status: 'opted_out'; leadId: number | null } | { status: 'ignored' }

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function channelMessageId(channel: string, externalId: string): string {
  return `<${channel}.${externalId.replace(/[<>\s@]/g, '_').slice(0, 200)}@philo.invalid>`
}

export async function fileChannelInbound(
  ctx: PhiloTenantContext,
  channel: string,
  inbound: ChannelInbound,
  quota: AttachmentQuota,
  now = new Date(),
): Promise<ChannelFileOutcome> {
  const { db } = ctx
  const from = cleanAddress(inbound.from)
  if (from === undefined) return { status: 'ignored' }

  if (inbound.kind === 'opt_out') {
    const leadId = await transaction(ctx, async (tx) => {
      const filed = await optOut(tx, channel, from, now)
      if (filed !== undefined) {
        await tx.insert(leadEvents).values({
          leadId: filed,
          type: 'channel_opt_out',
          payload: JSON.stringify({ channel }),
          actor: 'system',
          createdAt: now,
        })
      }
      return filed
    })
    return { status: 'opted_out', leadId: leadId ?? null }
  }

  const token = inbound.token !== undefined && isReplyToken(inbound.token) ? inbound.token : undefined
  const byToken = token === undefined ? undefined : await leadIdForToken(db, token)
  const messageId = channelMessageId(channel, inbound.externalId)
  const body = inbound.text.replace(/\r\n?/g, '\n').trim()
  const files = (inbound.files ?? []).filter((file) => file.bytes.byteLength > 0)

  const outcome = await transaction(ctx, async (tx) => {
    const [existing] = await tx
      .select({ id: leadMessages.id })
      .from(leadMessages)
      .where(eq(leadMessages.messageId, messageId))
      .limit(1)
    if (existing !== undefined) return { status: 'duplicate' } as const

    if (byToken !== undefined) await linkIdentity(tx, byToken, channel, from)
    const leadId = byToken ?? (await identityByAddress(tx, channel, from))?.leadId
    let lead: { createdAt: Date; lastReplyAt: Date | null } | undefined
    if (leadId !== undefined) {
      ;[lead] = await tx
        .select({ createdAt: leads.createdAt, lastReplyAt: leads.lastReplyAt })
        .from(leads)
        .where(eq(leads.id, leadId))
        .limit(1)
    }
    const filedOn = lead === undefined ? null : (leadId ?? null)
    let sentAt = Number.isNaN(inbound.receivedAt.getTime()) || inbound.receivedAt > now ? now : inbound.receivedAt
    if (lead !== undefined && sentAt < lead.createdAt) sentAt = lead.createdAt

    const flags = withSensitiveFlags(
      [],
      sensitiveReasons(
        body,
        files.map((file) => ({
          filename: file.filename,
          contentType: file.contentType,
          content: Buffer.from(file.bytes),
        })),
      ),
    )
    const [row] = await tx
      .insert(leadMessages)
      .values({
        leadId: filedOn,
        direction: 'in',
        status: filedOn === null ? 'unmatched' : 'received',
        kind: 'reply',
        channel,
        externalId: clip(inbound.externalId, 200),
        fromAddr: from,
        toAddr: channel,
        subject: '',
        bodyText: clip(body, MAX_INBOUND_BODY_LENGTH),
        bodyHtml: null,
        messageId,
        inReplyTo: null,
        auto: false,
        flags: JSON.stringify(flags),
        actor: 'system',
        createdAt: now,
        sentAt,
      })
      .returning({ id: leadMessages.id })
    if (row === undefined) throw new Error('inbound insert returned no row')
    if (filedOn !== null && lead !== undefined) {
      await tx.insert(leadEvents).values({
        leadId: filedOn,
        type: 'message_received',
        payload: JSON.stringify({ messageId: row.id, direction: 'in', kind: 'reply', channel }),
        actor: 'system',
        createdAt: now,
      })
      if (lead.lastReplyAt === null || lead.lastReplyAt < sentAt) {
        await tx.update(leads).set({ lastReplyAt: sentAt }).where(eq(leads.id, filedOn))
      }
    }
    return { status: 'filed', id: row.id, leadId: filedOn } as const
  })
  if (outcome.status !== 'filed') return outcome

  const attachments = files.map((file) => ({
    filename: file.filename,
    contentType: file.contentType,
    content: Buffer.from(file.bytes),
  }))
  const dropped: string[] = []
  if (outcome.leadId === null) {
    dropped.push(...(await holdAttachments(ctx, outcome.id, attachments, quota)))
  } else {
    for (const file of attachments) {
      const added = await addAttachment(
        ctx,
        outcome.leadId,
        { filename: file.filename, contentType: file.contentType, data: file.content },
        'system',
        quota,
      )
      if (!added.ok) dropped.push(file.filename)
    }
    await ctx.feed.publishMessages(db, outcome.leadId, [outcome.id])
  }
  if (dropped.length > 0) {
    const note = `${body}\n\n[Philo did not keep ${dropped.length === 1 ? 'an attachment' : `${dropped.length} attachments`} (over the size or storage limit): ${dropped.join(', ')}]`
    await db
      .update(leadMessages)
      .set({ bodyText: clip(note, MAX_INBOUND_BODY_LENGTH) })
      .where(eq(leadMessages.id, outcome.id))
  }
  return outcome
}
