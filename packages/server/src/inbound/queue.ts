import { linkIdentity } from '../channels/identities.ts'
import { and, asc, desc, eq, inArray, isNull, lt } from 'drizzle-orm'
import type { BlobStore } from '@philo/contracts'
import { buffer } from 'node:stream/consumers'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { heldAttachments, leadEvents, leadMessages, leads } from '../db/schema.ts'
import { addAttachment, streamOf, type AttachmentQuota } from '../leads/attachments.ts'
import { MAX_MESSAGE_PAGE, toRecord, type MessageRecord } from '../messages/service.ts'
import { err, ok, type Result } from '../result.ts'

/*
 * The review queue — ADR-0019: inbound mail that named no lead. Any user
 * assigns a message to a lead or discards it. Assigning teaches nothing.
 */

export interface HeldAttachment {
  id: number
  filename: string
  contentType: string
  size: number
}

export interface UnmatchedMessage extends MessageRecord {
  /** Leads whose email is the sender's — a suggestion, never applied by Philo. */
  suggestedLeadIds: number[]
  /** Files kept with the message; they become lead attachments on assignment (5.5). */
  attachments: HeldAttachment[]
}

export interface HeldFile {
  filename: string
  contentType: string
  size: number
  body: ReadableStream<Uint8Array>
}

async function heldOf(db: Executor, messageIds: number[]): Promise<Map<number, HeldAttachment[]>> {
  const byMessage = new Map<number, HeldAttachment[]>()
  if (messageIds.length === 0) return byMessage
  const rows = await db
    .select({
      id: heldAttachments.id,
      messageId: heldAttachments.messageId,
      filename: heldAttachments.filename,
      contentType: heldAttachments.contentType,
      size: heldAttachments.size,
    })
    .from(heldAttachments)
    .where(inArray(heldAttachments.messageId, messageIds))
    .orderBy(asc(heldAttachments.id))
  for (const { messageId, ...file } of rows) {
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), file])
  }
  return byMessage
}

/** A held file's bytes, from the blob store or, before the boot move reaches it, from SQLite. */
async function heldBody(
  blobs: BlobStore,
  row: { data: Buffer | null; blobKey: string | null },
): Promise<ReadableStream<Uint8Array> | undefined> {
  if (row.blobKey !== null) return blobs.get(row.blobKey)
  return row.data === null ? undefined : streamOf(row.data)
}

/** A held file's bytes, for a person deciding where the message belongs. */
export async function getHeldAttachment(
  ctx: PhiloTenantContext,
  messageId: number,
  attachmentId: number,
): Promise<HeldFile | undefined> {
  const { db, blobs } = ctx
  const [row] = await db
    .select({
      filename: heldAttachments.filename,
      contentType: heldAttachments.contentType,
      size: heldAttachments.size,
      data: heldAttachments.data,
      blobKey: heldAttachments.blobKey,
    })
    .from(heldAttachments)
    .where(and(eq(heldAttachments.id, attachmentId), eq(heldAttachments.messageId, messageId)))
    .limit(1)
  if (row === undefined) return undefined
  const body = await heldBody(blobs, row)
  return body === undefined ? undefined : { filename: row.filename, contentType: row.contentType, size: row.size, body }
}

export interface UnmatchedPage {
  messages: UnmatchedMessage[]
  nextBefore: number | null
}

export type QueueError = 'invalid_query' | 'message_not_found' | 'lead_not_found' | 'invalid_lead'

async function suggestions(db: Executor, from: string): Promise<number[]> {
  if (from === '') return []
  return (await db
    .select({ id: leads.id })
    .from(leads)
    .where(eq(leads.email, from))
    .orderBy(desc(leads.id))
    .limit(5))
    .map((row) => row.id)
}

export async function listUnmatched(ctx: PhiloTenantContext, query: { limit?: unknown; before?: unknown }): Promise<Result<UnmatchedPage, QueueError>> {
  const { db } = ctx
  const limit = query.limit === undefined ? 50 : Number(query.limit)
  const before = query.before === undefined ? undefined : Number(query.before)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE) return err('invalid_query')
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return err('invalid_query')
  const rows = await db
    .select()
    .from(leadMessages)
    .where(
      and(
        eq(leadMessages.status, 'unmatched'),
        isNull(leadMessages.leadId),
        before === undefined ? undefined : lt(leadMessages.id, before),
      ),
    )
    .orderBy(desc(leadMessages.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const held = await heldOf(db, page.map((row) => row.id))
  const messages: UnmatchedMessage[] = []
  for (const row of page) {
    messages.push({ ...toRecord(row), suggestedLeadIds: await suggestions(db, row.fromAddr), attachments: held.get(row.id) ?? [] })
  }
  return ok({
    messages,
    nextBefore: rows.length > limit ? page[page.length - 1]!.id : null,
  })
}

/**
 * Files a queued message on a lead, as if it had arrived with the token: its
 * event is written and the lead's `last_reply_at` moves, both by the
 * assigner's hand. Held attachments then become lead attachments under the
 * usual limits; one that no longer fits is named in the message.
 */
export async function assignUnmatched(
  ctx: PhiloTenantContext,
  messageId: number,
  rawLeadId: unknown,
  actor: string,
  quota: AttachmentQuota,
): Promise<Result<MessageRecord, QueueError>> {
  const { db, blobs } = ctx
  const leadId = typeof rawLeadId === 'number' ? rawLeadId : Number.NaN
  if (!Number.isSafeInteger(leadId) || leadId < 1) return err('invalid_lead')
  // Read before the held rows go: once they do, their bytes are queued for deletion.
  const heldRows = await db
    .select({
      filename: heldAttachments.filename,
      contentType: heldAttachments.contentType,
      data: heldAttachments.data,
      blobKey: heldAttachments.blobKey,
    })
    .from(heldAttachments)
    .where(eq(heldAttachments.messageId, messageId))
    .orderBy(asc(heldAttachments.id))
  const files: { filename: string; contentType: string; data: Buffer }[] = []
  for (const row of heldRows) {
    const body = await heldBody(blobs, row)
    if (body !== undefined) files.push({ filename: row.filename, contentType: row.contentType, data: await buffer(body) })
  }
  const assigned = await transaction(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(leadMessages)
      .where(and(eq(leadMessages.id, messageId), eq(leadMessages.status, 'unmatched')))
      .limit(1)
    if (row === undefined) return err('message_not_found')
    const [lead] = await tx
      .select({ createdAt: leads.createdAt, lastReplyAt: leads.lastReplyAt })
      .from(leads)
      .where(eq(leads.id, leadId))
      .limit(1)
    if (lead === undefined) return err('lead_not_found')
    const now = new Date()
    let sentAt = row.sentAt ?? row.createdAt
    if (sentAt < lead.createdAt) sentAt = lead.createdAt
    if (sentAt > now) sentAt = now
    const [updated] = await tx
      .update(leadMessages)
      .set({ leadId, status: 'received', sentAt })
      .where(eq(leadMessages.id, messageId))
      .returning()
    await tx.insert(leadEvents)
      .values({
        leadId,
        type: 'message_received',
        payload: JSON.stringify({ messageId, direction: 'in', kind: row.kind, assigned: true }),
        actor,
      })
    if (!row.auto && (lead.lastReplyAt === null || lead.lastReplyAt < sentAt)) {
      await tx.update(leads).set({ lastReplyAt: sentAt }).where(eq(leads.id, leadId))
    }
    // A chat filed by a person: the sender is now this lead on that channel — ADR-0034.
    if (row.channel !== 'email') await linkIdentity(tx, leadId, row.channel, row.fromAddr)
    // Out of the held table in the same write, so they stop counting there
    // before they are counted on the lead.
    await tx.delete(heldAttachments).where(eq(heldAttachments.messageId, messageId))
    return ok({ row: updated! })
  })
  if (!assigned.ok) return assigned
  const { row } = assigned.value
  const dropped: string[] = []
  for (const file of files) {
    const added = await addAttachment(ctx, leadId, file, actor, quota)
    if (!added.ok) dropped.push(file.filename)
  }
  if (dropped.length === 0) return ok(toRecord(row))
  const bodyText = `${row.bodyText}\n\n[Philo did not keep ${dropped.length === 1 ? 'an attachment' : `${dropped.length} attachments`} (over the size or storage limit): ${dropped.join(', ')}]`
  await db.update(leadMessages).set({ bodyText }).where(eq(leadMessages.id, messageId))
  return ok(toRecord({ ...row, bodyText }))
}

/** Gone for good. Only a queued message: one on a lead goes with the lead. */
export async function discardUnmatched(ctx: PhiloTenantContext, messageId: number): Promise<boolean> {
  const { db } = ctx
  return (
    (await db
      .delete(leadMessages)
      .where(and(eq(leadMessages.id, messageId), eq(leadMessages.status, 'unmatched')))
      .returning({ id: leadMessages.id })).length > 0
  )
}
