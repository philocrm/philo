import { and, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm'
import { newBlobKey } from '../blobs/fs-store.ts'
import type { Db } from '../db/index.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { heldAttachments, leadEvents, leadMessages, leads } from '../db/schema.ts'
import { addAttachment, cleanContentType, cleanFilename, MAX_ATTACHMENT_BYTES, storedBytes, type AttachmentQuota } from '../leads/attachments.ts'
import { importToLead, insiderAddresses, planImport } from './import.ts'
import {
  MAX_INBOUND_BODY_LENGTH,
  MAX_INBOUND_SUBJECT_LENGTH,
  UNMATCHED_RETENTION_MS,
  type InboundMail,
} from './mail.ts'
import { sensitiveReasons, withSensitiveFlags } from './sensitive.ts'
import { INBOX_LOCAL_PART, isReplyToken, leadIdForToken } from './tokens.ts'

/*
 * Filing one inbound email — ADR-0019, ADR-0020. The receiver has already
 * refused every recipient that is not ours; what reaches here is mail to a
 * lead's token address or to the review queue's `inbox@`. Philo never files
 * mail on a guess: a token, then a threading header naming a message Philo
 * holds, else the queue.
 */

export {
  MAX_INBOUND_BODY_LENGTH,
  MAX_INBOUND_SUBJECT_LENGTH,
  UNMATCHED_RETENTION_MS,
  type InboundAttachment,
  type InboundMail,
} from './mail.ts'

export type FileOutcome =
  | { status: 'filed'; id: number; leadId: number | null }
  /** A forward from the business, split onto the lead (5.5). */
  | { status: 'imported'; ids: number[]; leadId: number }
  /** The same Message-ID is already stored: a sender retrying after a lost 250. */
  | { status: 'duplicate' }

/** The lead a recipient address names by its token, if any. */
async function leadByToken(db: Db, mail: InboundMail): Promise<{ leadId: number; to: string } | undefined> {
  for (const address of mail.recipients) {
    const at = address.lastIndexOf('@')
    if (at < 1 || address.slice(at + 1) !== mail.replyDomain) continue
    const local = address.slice(0, at)
    if (!isReplyToken(local)) continue
    const leadId = await leadIdForToken(db, local)
    if (leadId !== undefined) return { leadId, to: address }
  }
  return undefined
}

/** A lead that holds a message the headers name — mail to `inbox@` that is a reply. */
async function leadByThread(db: Executor, mail: InboundMail): Promise<number | undefined> {
  const ids = [mail.inReplyTo, ...mail.references].filter((id): id is string => id !== undefined && id !== '')
  if (ids.length === 0) return undefined
  const [row] = await db
    .select({ leadId: leadMessages.leadId })
    .from(leadMessages)
    .where(and(inArray(leadMessages.messageId, ids.slice(0, 50)), isNotNull(leadMessages.leadId)))
    .limit(1)
  return row?.leadId ?? undefined
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** A sender-supplied Message-ID kept only when it looks like one. */
function cleanMessageId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const id = raw.trim()
  return id.length > 2 && id.length <= 998 && /^<[^<>\s]+>$/.test(id) ? id : undefined
}

/**
 * Stores the message, and on a lead writes `message_received` and moves
 * `last_reply_at` — all in one transaction, so the receiver's 250 means it is
 * all there. Attachments on a matched lead follow as lead attachments under
 * the usual limits; one that does not fit is named in the message instead.
 * Throws on a database failure, which the receiver answers with a 451.
 */
/**
 * Files a received message. Async only for its attachments, whose bytes are
 * stored before their rows commit — ADR-0027; the message itself commits first.
 */
export async function fileInbound(
  ctx: PhiloTenantContext,
  mail: InboundMail,
  quota: AttachmentQuota,
  now = new Date(),
): Promise<FileOutcome> {
  const { db } = ctx
  const byToken = await leadByToken(db, mail)
  const insiders = await insiderAddresses(db)
  if (insiders.has(mail.from) && !mail.authenticated) {
    // Mail claiming to be the business that DMARC did not vouch for is filed
    // as a plain reply, and labelled so nobody takes it for the staff member.
    mail = { ...mail, unverified: true }
  }
  if (byToken !== undefined && mail.authenticated) {
    if (insiders.has(mail.from)) {
      const imported = await importToLead(ctx, byToken.leadId, planImport(mail, 'forward', insiders), quota, {
        insiders,
        now,
        forwarder: mail.from,
      })
      if (imported !== undefined) {
        return imported.ids.length === 0 && imported.duplicates > 0
          ? { status: 'duplicate' }
          : { status: 'imported', ids: imported.ids, leadId: byToken.leadId }
      }
    }
  }
  const leadId = byToken?.leadId ?? (await leadByThread(db, mail))
  const to = byToken?.to ?? mail.recipients.find((address) => address === `${INBOX_LOCAL_PART}@${mail.replyDomain}`) ?? mail.recipients[0] ?? ''
  const messageId = cleanMessageId(mail.messageId) ?? `<${crypto.randomUUID()}@${mail.replyDomain || 'philo.invalid'}>`

  let body = mail.text.replace(/\r\n?/g, '\n').trim()
  const dropped: string[] = []
  const files = mail.attachments.filter((file) => file.content.byteLength > 0)

  const outcome = await transaction(ctx, async (tx) => {
    const [existing] = await tx
      .select({ id: leadMessages.id })
      .from(leadMessages)
      .where(eq(leadMessages.messageId, messageId))
      .limit(1)
    if (existing !== undefined) return { status: 'duplicate' } as const

    let lead: { createdAt: Date; lastReplyAt: Date | null } | undefined
    if (leadId !== undefined) {
      ;[lead] = await tx
        .select({ createdAt: leads.createdAt, lastReplyAt: leads.lastReplyAt })
        .from(leads)
        .where(eq(leads.id, leadId))
        .limit(1)
    }
    const filedOn = lead === undefined ? null : (leadId ?? null)
    // The sender's clock, kept between the lead's creation and now.
    let sentAt = mail.date !== undefined && !Number.isNaN(mail.date.getTime()) ? mail.date : now
    if (sentAt > now) sentAt = now
    if (lead !== undefined && sentAt < lead.createdAt) sentAt = lead.createdAt

    // D1: labelled, never hidden or redacted.
    const flags = withSensitiveFlags(mail.unverified ? ['unverified'] : [], sensitiveReasons(body, files))
    const [row] = await tx
      .insert(leadMessages)
      .values({
        leadId: filedOn,
        direction: 'in',
        status: filedOn === null ? 'unmatched' : 'received',
        kind: 'reply',
        fromAddr: clip(mail.from, 320),
        toAddr: clip(to, 320),
        subject: clip(mail.subject.replace(/\s+/g, ' ').trim(), MAX_INBOUND_SUBJECT_LENGTH),
        bodyText: clip(body, MAX_INBOUND_BODY_LENGTH),
        bodyHtml: null,
        messageId,
        inReplyTo: cleanMessageId(mail.inReplyTo) ?? null,
        auto: mail.auto,
        flags: JSON.stringify(flags),
        actor: 'system',
        createdAt: now,
        sentAt,
      })
      .returning({ id: leadMessages.id })
    if (row === undefined) throw new Error('inbound insert returned no row')

    if (filedOn !== null && lead !== undefined) {
      await tx.insert(leadEvents)
        .values({
          leadId: filedOn,
          type: 'message_received',
          payload: JSON.stringify({ messageId: row.id, direction: 'in', kind: 'reply' }),
          actor: 'system',
          createdAt: now,
        })
      if (!mail.auto && (lead.lastReplyAt === null || lead.lastReplyAt < sentAt)) {
        await tx.update(leads).set({ lastReplyAt: sentAt }).where(eq(leads.id, filedOn))
      }
    }
    return { status: 'filed', id: row.id, leadId: filedOn } as const
  })

  if (outcome.status !== 'filed') return outcome

  if (outcome.leadId === null) {
    dropped.push(...(await holdAttachments(ctx, outcome.id, files, quota)))
  } else {
    for (const file of files) {
      const added = await addAttachment(
        ctx,
        outcome.leadId,
        { filename: file.filename ?? 'attachment', contentType: file.contentType, data: file.content },
        'system',
        quota,
      )
      if (!added.ok) dropped.push(file.filename ?? 'unnamed')
    }
  }
  if (dropped.length > 0) {
    const reason = 'over the size or storage limit'
    body = `${body}\n\n[Philo did not keep ${dropped.length === 1 ? 'an attachment' : `${dropped.length} attachments`} (${reason}): ${dropped.join(', ')}]`
    await db.update(leadMessages)
      .set({ bodyText: clip(body, MAX_INBOUND_BODY_LENGTH) })
      .where(eq(leadMessages.id, outcome.id))
  }
  return outcome
}

/**
 * Keeps a review-queue message's attachments until it is assigned — 5.5.
 * They count toward the instance's storage total like lead attachments, and
 * the queue as a whole may hold no more than one lead's worth. Returns the
 * names of those that did not fit.
 */
export async function holdAttachments(
  ctx: PhiloTenantContext,
  messageId: number,
  files: InboundMail['attachments'],
  quota: AttachmentQuota,
): Promise<string[]> {
  const { db, blobs } = ctx
  const dropped: string[] = []
  const fits = (stored: { held: number; total: number }, size: number) =>
    size <= MAX_ATTACHMENT_BYTES && stored.held + size <= quota.leadBytes && stored.total + size <= quota.totalBytes
  for (const file of files) {
    const size = file.content.byteLength
    const name = cleanFilename(file.filename) ?? 'attachment'
    // Checked before the bytes are written, and again where the row commits.
    if (!fits(await storedBytes(db, 0), size)) {
      dropped.push(file.filename ?? 'unnamed')
      continue
    }
    const blobKey = newBlobKey()
    await blobs.put(blobKey, file.content)
    let kept = false
    try {
      kept = await transaction(ctx, async (tx) => {
        if (!fits(await storedBytes(tx, 0), size)) return false
        await tx.insert(heldAttachments)
          .values({ messageId, filename: name, contentType: cleanContentType(file.contentType), size, blobKey })
        return true
      })
    } finally {
      if (!kept) await blobs.delete(blobKey).catch(() => undefined)
    }
    if (!kept) dropped.push(file.filename ?? 'unnamed')
  }
  return dropped
}

/** Unassigned queue rows past their 30 days — ADR-0019. */
export async function purgeUnmatched(ctx: PhiloTenantContext, now = new Date()): Promise<number> {
  const { db } = ctx
  return (await db
    .delete(leadMessages)
    .where(
      and(
        eq(leadMessages.status, 'unmatched'),
        isNull(leadMessages.leadId),
        lt(leadMessages.createdAt, new Date(now.getTime() - UNMATCHED_RETENTION_MS)),
      ),
    )
    .returning({ id: leadMessages.id })).length
}
