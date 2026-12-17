import { createHash } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { leadEvents, leadMessages, leads, pipelines, users } from '../db/schema.ts'
import { readEmailSettings } from '../email/settings.ts'
import { addAttachment, type AttachmentQuota } from '../leads/attachments.ts'
import { MAX_NOTE_LENGTH } from '../leads/service.ts'
import { MAX_INBOUND_BODY_LENGTH, MAX_INBOUND_SUBJECT_LENGTH, type InboundAttachment, type InboundMail } from './file.ts'
import { splitForward, stripForwardPrefix } from './forward.ts'
import { sensitiveReasons, withSensitiveFlags, type SensitiveReason } from './sensitive.ts'

/*
 * Importing mail onto a lead — ADR-0019 (5.5). Two ways in: someone in the
 * business forwards a thread to the lead's token address, or uploads a .eml
 * on the lead. Either way the messages keep their own dates, so their
 * timeline entries sit where they happened, and they move the lead's clocks
 * by those dates and their direction: outbound when the author is one of the
 * business's own addresses (a user's email, the mail settings' from or
 * reply-to, a funnel's reply-to), inbound otherwise.
 */

/** A message to import, already split out of whatever carried it. */
export interface ImportMessage {
  from: string
  to: string
  subject: string
  body: string
  date: Date | undefined
  /** The message's own Message-ID, when it came whole (a .eml or an attached message). */
  messageId: string | undefined
  auto: boolean
  /** Set where the author does not decide it: a forward Philo could not split is inbound. */
  direction?: 'in' | 'out'
  /**
   * False for a forward Philo could not split: its author and date are the
   * forwarder's, not the thread's, so it moves no clock.
   */
  counts: boolean
}

export interface ImportPlan {
  messages: ImportMessage[]
  /** What the forwarder wrote above the forwarded thread; becomes a note. */
  note: string
  attachments: InboundAttachment[]
}

export interface ImportOutcome {
  /** Ids of the stored messages, in the order they were given. */
  ids: number[]
  /** Messages Philo already held, by Message-ID, and did not store again. */
  duplicates: number
  /** Attachments over the size or storage limit. */
  dropped: string[]
}

/** The business's own addresses, lowercased. */
export async function insiderAddresses(db: Executor): Promise<Set<string>> {
  const settings = readEmailSettings(db)
  const addresses = [
    settings.fromAddress,
    settings.replyTo,
    ...(await db.select({ email: users.email }).from(users)).map((row) => row.email),
    // A funnel's own From and Reply-to are the business's as much as the
    // instance's are: staff forward from them too (#157).
    ...(await db.select({ fromAddress: pipelines.fromAddress, replyTo: pipelines.replyTo }).from(pipelines)).flatMap(
      (row) => [row.fromAddress, row.replyTo],
    ),
  ]
  return new Set(addresses.map((address) => address.trim().toLowerCase()).filter((address) => address !== ''))
}

/** `user:<id>` for a user's own address, else `system`. */
async function actorFor(db: Executor, address: string): Promise<string> {
  if (address === '') return 'system'
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, address)).limit(1)
  return user === undefined ? 'system' : `user:${user.id}`
}

function wholeMessage(mail: InboundMail, counts: boolean): ImportMessage {
  return {
    from: mail.from,
    to: mail.recipients[0] ?? '',
    subject: mail.subject,
    body: mail.text,
    date: mail.date,
    messageId: mail.messageId,
    auto: mail.auto,
    counts,
  }
}

/**
 * What a forward or an upload holds. A forward from one of the business's
 * addresses is split by its markers. A forward from anyone else is
 * not split: it is a reply that quotes something, which the caller files as
 * a reply. An upload that holds no forward is the message itself.
 */
export function planImport(
  mail: InboundMail,
  via: 'forward' | 'upload',
  insiders: Set<string>,
): ImportPlan {
  // A signed-in person uploaded it, or DMARC vouched for the forwarder.
  const insider = insiders.has(mail.from) && !mail.unverified && (via === 'upload' || mail.authenticated)
  const split = insider ? splitForward(mail.text) : undefined
  const fallbackSubject = stripForwardPrefix(mail.subject)
  const messages: ImportMessage[] = (split?.parts ?? []).map((part) => ({
    from: part.from,
    to: part.to,
    subject: part.subject === '' ? fallbackSubject : part.subject,
    body: part.body,
    date: part.date ?? mail.date,
    messageId: undefined,
    auto: false,
    counts: part.date !== undefined && part.from !== '',
  }))
  const attachments = mail.attachments
  if (messages.length > 0) return { messages, note: split?.note ?? '', attachments }
  if (via === 'upload') return { messages: [wholeMessage(mail, true)], note: '', attachments }
  return {
    messages: [{ ...wholeMessage(mail, false), subject: fallbackSubject, messageId: undefined, direction: 'in' }],
    note: '',
    attachments,
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function cleanMessageId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const id = raw.trim()
  return id.length > 2 && id.length <= 998 && /^<[^<>\s]+>$/.test(id) ? id : undefined
}

/**
 * A stable id for a message that came without one, so forwarding the same
 * thread twice stores it once.
 */
function syntheticMessageId(leadId: number, message: ImportMessage, date: Date): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([leadId, message.from, date.toISOString(), message.subject, message.body.trim()]))
    .digest('hex')
    .slice(0, 32)
  return `<imported.${digest}@philo.invalid>`
}

/**
 * Stores the plan on the lead in one transaction: each message, its timeline
 * entry dated when it happened, the clocks, and the forwarder's note.
 * Attachments follow under the usual limits. Undefined when there is no such
 * lead.
 */
export async function importToLead(
  ctx: PhiloTenantContext,
  leadId: number,
  plan: ImportPlan,
  quota: AttachmentQuota,
  options: { actor?: string; insiders?: Set<string>; now?: Date; forwarder?: string } = {},
): Promise<ImportOutcome | undefined> {
  const { db, blobs } = ctx
  const now = options.now ?? new Date()
  const insiders = options.insiders ?? (await insiderAddresses(db))
  const actor = options.actor ?? (await actorFor(db, options.forwarder ?? ''))

  const stored = await transaction(ctx, async (tx) => {
    const [lead] = await tx
      .select({ createdAt: leads.createdAt, lastReplyAt: leads.lastReplyAt, lastContactAt: leads.lastContactAt })
      .from(leads)
      .where(eq(leads.id, leadId))
      .limit(1)
    if (lead === undefined) return undefined
    let { lastContactAt, lastReplyAt } = lead
    const ids: number[] = []
    let duplicates = 0
    const rows = plan.messages.map((message) => {
      let date = message.date !== undefined && !Number.isNaN(message.date.getTime()) ? message.date : now
      if (date > now) date = now
      const messageId = cleanMessageId(message.messageId) ?? syntheticMessageId(leadId, message, date)
      return { message, date, messageId }
    })
    const known = new Set(
      rows.length === 0
        ? []
        : (await tx
            .select({ messageId: leadMessages.messageId })
            .from(leadMessages)
            .where(inArray(leadMessages.messageId, rows.map((row) => row.messageId))))
            .map((row) => row.messageId),
    )
    // D1: inbound text is scanned per message; a document among the files
    // marks the first inbound message stored (the files are the lead's, not
    // any one message's).
    let documentPending = sensitiveReasons('', plan.attachments).includes('document')
    for (const { message, date, messageId } of rows) {
      if (known.has(messageId)) {
        duplicates++
        continue
      }
      known.add(messageId)
      const direction = message.direction ?? (insiders.has(message.from) ? 'out' : 'in')
      const reasons: SensitiveReason[] = direction === 'in' ? sensitiveReasons(message.body) : []
      if (direction === 'in' && documentPending) {
        reasons.push('document')
        documentPending = false
      }
      const [row] = await tx
        .insert(leadMessages)
        .values({
          leadId,
          direction,
          status: direction === 'out' ? 'sent' : 'received',
          kind: 'imported',
          fromAddr: clip(message.from, 320),
          toAddr: clip(message.to, 320),
          subject: clip(message.subject.replace(/\s+/g, ' ').trim(), MAX_INBOUND_SUBJECT_LENGTH),
          bodyText: clip(message.body.replace(/\r\n?/g, '\n').trim(), MAX_INBOUND_BODY_LENGTH),
          bodyHtml: null,
          messageId,
          auto: message.auto,
          flags: JSON.stringify(withSensitiveFlags(message.counts ? [] : ['unsplit'], reasons)),
          actor,
          createdAt: now,
          sentAt: date,
        })
        .returning({ id: leadMessages.id })
      if (row === undefined) throw new Error('import insert returned no row')
      ids.push(row.id)
      await tx.insert(leadEvents)
        .values({
          leadId,
          type: direction === 'out' ? 'message_sent' : 'message_received',
          payload: JSON.stringify({ messageId: row.id, direction, kind: 'imported' }),
          actor,
          // Where it happened, not when it was imported.
          createdAt: date < lead.createdAt ? lead.createdAt : date,
        })
      // The clocks count from the lead's creation; older mail is history only.
      if (!message.counts || message.auto || date < lead.createdAt) continue
      if (direction === 'out' && (lastContactAt === null || lastContactAt < date)) lastContactAt = date
      if (direction === 'in' && (lastReplyAt === null || lastReplyAt < date)) lastReplyAt = date
    }
    if (lastContactAt !== lead.lastContactAt || lastReplyAt !== lead.lastReplyAt) {
      await tx.update(leads).set({ lastContactAt, lastReplyAt }).where(eq(leads.id, leadId))
    }
    const note = plan.note.trim()
    if (note !== '' && ids.length > 0) {
      await tx.insert(leadEvents)
        .values({ leadId, type: 'note_added', payload: JSON.stringify({ note: clip(note, MAX_NOTE_LENGTH) }), actor, createdAt: now })
    }
    return { ids, duplicates }
  })
  if (stored === undefined) return undefined

  const dropped: string[] = []
  // A thread that was all duplicates brings no new files either.
  if (stored.ids.length > 0) {
    for (const file of plan.attachments) {
      if (file.content.byteLength === 0) continue
      const added = await addAttachment(
        db,
        blobs,
        leadId,
        { filename: file.filename ?? 'attachment', contentType: file.contentType, data: file.content },
        actor,
        quota,
      )
      if (!added.ok) dropped.push(file.filename ?? 'unnamed')
    }
  }
  if (dropped.length > 0 && stored.ids[0] !== undefined) {
    const [first] = await db.select({ bodyText: leadMessages.bodyText }).from(leadMessages).where(eq(leadMessages.id, stored.ids[0]))
    const line = `[Philo did not keep ${dropped.length === 1 ? 'an attachment' : `${dropped.length} attachments`} (over the size or storage limit): ${dropped.join(', ')}]`
    await db.update(leadMessages)
      .set({ bodyText: clip(`${first?.bodyText ?? ''}\n\n${line}`, MAX_INBOUND_BODY_LENGTH) })
      .where(eq(leadMessages.id, stored.ids[0]))
  }
  return { ...stored, dropped }
}
