import type { ChannelDriver } from '@philo/contracts'
import { identityByAddress, identityOfLead } from '../channels/identities.ts'
import { channelsOf } from '../channels/registry.ts'
import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNull, lt, lte, or } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { leadEvents, leadMessages, leads } from '../db/schema.ts'
import { replyToFor } from '../inbound/tokens.ts'
import { maxAttempts, retryDelayMs, type RetryTuning } from '../email/retry.ts'
import {
  isEmailConfigured,
  normalizeEmailAddress,
  readEmailSettings,
  withFunnelOverrides,
  type EmailSettings,
} from '../email/settings.ts'
import { smtpSender, type EmailSenderFactory } from '../email/transport.ts'
import { readFunnelEmailSettings, type FunnelApproval } from '../funnels/service.ts'
import { findLead } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'

/*
 * Messages — ADR-0019, roadmap 5.2. Every email Philo sends to a lead on a
 * person's or agent's behalf is a row here, and the row is the send queue:
 * queued until it goes, retried from `next_attempt_at`, failed after the last
 * attempt. The timeline gets `message_sent` / `message_failed` with the id
 * only; the subject and body stay here, and go with the lead.
 */

/** The same ceiling a rendered subject gets (email/render.ts). */
export const MAX_MESSAGE_SUBJECT_LENGTH = 200

/** Chosen against app.ts's 64 KiB request body, as the template body is. */
export const MAX_MESSAGE_BODY_LENGTH = 20_000

/** How many messages a page of the thread holds at most. */
export const MAX_MESSAGE_PAGE = 100

/** How often queued sends are looked at again. */
export const MESSAGE_SWEEP_MS = 60_000

export type MessageKind = 'composed' | 'stage_email' | 'reply' | 'imported'
export type MessageStatus = 'draft' | 'queued' | 'sent' | 'failed' | 'received' | 'unmatched'

export interface MessageRecord {
  id: number
  /** Null while an inbound message waits in the review queue. */
  leadId: number | null
  direction: 'out' | 'in'
  status: MessageStatus
  kind: MessageKind
  /** ADR-0034: `email`, or the chat channel that carried it. */
  channel: string
  from: string
  to: string
  subject: string
  /** The words as sent, or text taken from a template's HTML. */
  bodyText: string
  /** A template's rendered HTML; null for a composed message. */
  bodyHtml: string | null
  attempts: number
  lastError: string | null
  /** Inbound: an auto-reply or bulk mail. */
  auto: boolean
  /** Labels: `unverified` (failed DMARC, ADR-0020), `unsplit`, `sensitive` and its reasons (ADR-0019 D1). */
  flags: string[]
  actor: string
  /** The person whose approval sent a draft, and when — ADR-0019. */
  approvedBy: string | null
  approvedAt: string | null
  /** A draft's subject and body, hashed: approving passes it back. Null once it is not a draft. */
  draftHash: string | null
  createdAt: string
  sentAt: string | null
}

export interface MessagePage {
  messages: MessageRecord[]
  /** Pass as `before` for the next, older page; null when there is none. */
  nextBefore: number | null
}

export type MessageError =
  | 'not_found'
  | 'invalid_subject'
  | 'invalid_body'
  | 'invalid_query'
  | 'no_email'
  | 'not_configured'
  | 'spam'
  | 'message_not_found'
  | 'not_a_draft'
  | 'approval_needs_person'
  | 'draft_changed'
  | 'not_on_channel'
  | 'opted_out'
  | 'invalid_request'

export interface MessageDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  createSender?: EmailSenderFactory | undefined
  retry?: RetryTuning | undefined
  /** Chat channel drivers by id — ADR-0034. Email is not one: it keeps its own path. */
  channels?: ReadonlyMap<string, ChannelDriver> | undefined
}

type Row = typeof leadMessages.$inferSelect

function parseFlags(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((flag): flag is string => typeof flag === 'string') : []
  } catch {
    return []
  }
}

/**
 * What a person approves: the subject and plain body they were shown, hashed
 * as a stage email's preview is (email/stage.ts). A body edit drops a stage
 * email's HTML, so the HTML cannot change while the text stays.
 */
export function draftHashOf(subject: string, bodyText: string): string {
  return createHash('sha256').update(`${subject}\n${bodyText}`).digest('hex').slice(0, 32)
}

export function toRecord(row: Row): MessageRecord {
  return {
    id: row.id,
    leadId: row.leadId,
    direction: row.direction,
    status: row.status,
    kind: row.kind,
    channel: row.channel,
    from: row.fromAddr,
    to: row.toAddr,
    subject: row.subject,
    bodyText: row.bodyText,
    bodyHtml: row.bodyHtml,
    attempts: row.attempts,
    lastError: row.lastError,
    auto: row.auto,
    flags: parseFlags(row.flags),
    actor: row.actor,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt === null ? null : row.approvedAt.toISOString(),
    draftHash: row.status === 'draft' ? draftHashOf(row.subject, row.bodyText) : null,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt === null ? null : row.sentAt.toISOString(),
  }
}

/** Newest first, `limit` at a time, older than `before` when given. */
export async function listMessages(
  ctx: PhiloTenantContext,
  leadId: number,
  query: { limit?: unknown; before?: unknown },
): Promise<Result<MessagePage, MessageError>> {
  const { db } = ctx
  if (await findLead(db, leadId) === undefined) return err('not_found')
  const limit = query.limit === undefined ? 50 : Number(query.limit)
  const before = query.before === undefined ? undefined : Number(query.before)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE) return err('invalid_query')
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) return err('invalid_query')
  const rows = await db
    .select()
    .from(leadMessages)
    .where(and(eq(leadMessages.leadId, leadId), before === undefined ? undefined : lt(leadMessages.id, before)))
    .orderBy(desc(leadMessages.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  return ok({ messages: page.map(toRecord), nextBefore: rows.length > limit ? page[page.length - 1]!.id : null })
}

/** The funnel's view of the mail settings — its sender name and reply-to. */
export async function funnelMailConfig(db: Db, funnelId: number): Promise<EmailSettings> {
  return withFunnelOverrides(await readEmailSettings(db), await readFunnelEmailSettings(db, funnelId))
}

/** A Message-ID on the From address's domain, so it reads as ours. */
function newMessageId(fromAddress: string): string {
  const domain = fromAddress.split('@')[1] ?? 'philo.invalid'
  return `<${randomUUID()}@${domain}>`
}

/** Block-level closers that read as a line break. */
const BREAK_TAGS = new Set(['br', 'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr'])

/** In an email's text part, closers that end a paragraph rather than a line. */
const PARAGRAPH_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'blockquote'])

/**
 * HTML reduced to something readable, for the thread view and the plain-text
 * part of a template email. A scan rather than a regex strip: every `<...>`
 * is dropped whole, and a script or style element with all it holds. The
 * result is shown and sent as text, never as HTML.
 *
 * With `email`, it is laid out as a text email (#175): whitespace in the
 * source collapses as a browser would, paragraphs are separated by a blank
 * line, list items start with "- ", and a link keeps where it goes:
 * `label (https://…)`, or the address alone when the label already is it.
 * The thread view of inbound mail keeps the plain reduction.
 */
export function textOfHtml(html: string, options: { email?: boolean } = {}): string {
  const email = options.email === true
  let text = ''
  let i = 0
  /** Open links: where each label starts in `text`, and its target. */
  const anchors: { start: number; href: string | undefined }[] = []
  const append = (segment: string) => {
    text += email ? segment.replace(/\s+/g, ' ') : segment
  }
  // Once, not per element: lowercasing inside the loop would cost the length
  // of the whole message for every script tag in it.
  const lower = html.toLowerCase()
  while (i < html.length) {
    const open = html.indexOf('<', i)
    if (open === -1) {
      append(html.slice(i))
      break
    }
    append(html.slice(i, open))
    const close = html.indexOf('>', open + 1)
    if (close === -1) break
    const tag = /^\/?\s*([a-z0-9]+)/i.exec(html.slice(open + 1, close))?.[1]?.toLowerCase() ?? ''
    const closing = html[open + 1] === '/'
    i = close + 1
    if (!closing && (tag === 'script' || tag === 'style')) {
      const end = lower.indexOf(`</${tag}`, i)
      if (end === -1) break
      const after = html.indexOf('>', end)
      i = after === -1 ? html.length : after + 1
    } else if (!email) {
      if (BREAK_TAGS.has(tag) && (closing || tag === 'br')) text += '\n'
    } else if (tag === 'a') {
      if (!closing) anchors.push({ start: text.length, href: hrefOf(html.slice(open + 1, close)) })
      else {
        const anchor = anchors.pop()
        if (anchor?.href !== undefined) text += linkSuffix(decodeEntities(text.slice(anchor.start)), anchor.href)
      }
    } else if (tag === 'li') {
      // The opener starts the line, so a closer adds nothing between items.
      if (!closing) text += '\n- '
    } else if (PARAGRAPH_TAGS.has(tag)) {
      text += '\n\n'
    } else if (BREAK_TAGS.has(tag) && (closing || tag === 'br')) {
      text += '\n'
    }
  }
  const decoded = decodeEntities(text)
  return (email ? decoded.replace(/[ \t]*\n[ \t]*/g, '\n') : decoded).replace(/\n{3,}/g, '\n\n').trim()
}

/** Named entities an operator's template is likely to hold, beyond the five every HTML has. */
const NAMED_ENTITIES: Record<string, string> = {
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bull: '\u2022',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
}

/** A numeric reference, or undefined for one that names no character. */
function codePoint(raw: string, radix: number): string | undefined {
  const value = Number.parseInt(raw, radix)
  return Number.isInteger(value) && value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
    ? String.fromCodePoint(value)
    : undefined
}

function decodeEntities(text: string): string {
  return text
    .replace(/&([a-z]+);/g, (whole, name: string) => NAMED_ENTITIES[name] ?? whole)
    .replace(/&#x([0-9a-f]{1,6});/gi, (whole, hex: string) => codePoint(hex, 16) ?? whole)
    .replace(/&#([0-9]{1,7});/g, (whole, dec: string) => codePoint(dec, 10) ?? whole)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/** An `<a …>` tag's href, quoted or bare, or undefined when it has none worth showing. */
function hrefOf(tag: string): string | undefined {
  const match = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag)
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
  if (raw === '' || raw.startsWith('#')) return undefined
  // A target that is itself markup cannot be kept as text without leaking tags.
  return raw.includes('<') ? undefined : raw
}

/**
 * What follows a link's label: ` (target)`, or nothing when the label already
 * says it, so `<a href="https://x">https://x</a>` is not written twice. The
 * target goes in still entity-encoded, like the text around it, for the
 * caller's one decode pass; only the comparison reads it decoded.
 */
function linkSuffix(label: string, href: string): string {
  const raw = href.replace(/^mailto:/i, '')
  const target = decodeEntities(href)
  const shown = label.trim()
  if (shown === target || shown === decodeEntities(raw)) return ''
  return shown === '' ? raw : ` (${raw})`
}

/** A composed message's text as the HTML part: escaped, line breaks kept. */
export function htmlOfText(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  return `<div style="white-space: pre-wrap">${escaped}</div>`
}

interface QueueInput {
  leadId: number
  kind: MessageKind
  from: string
  to: string
  subject: string
  bodyText: string
  bodyHtml: string | null
  actor: string
  /** Saved for a person to approve instead of queued — ADR-0019. */
  draft?: boolean | undefined
  /** ADR-0034: a chat channel; `to` is then the lead's identity on it. Default `email`. */
  channel?: string | undefined
}

/**
 * Whether mail this actor writes must wait for a person — ADR-0019. An agent
 * is an API key or a connector (`api_key:`, `oauth:`); a person is the PWA's
 * own credential (`user:`).
 */
export function needsApproval(approval: FunnelApproval, actor: string): boolean {
  if (approval === 'everyone') return true
  if (approval === 'agents') return !actor.startsWith('user:')
  return false
}

/** The lead's funnel's approval setting; `off` when the lead or funnel is gone. */
export async function approvalForLead(db: Db, leadId: number): Promise<FunnelApproval> {
  const lead = await findLead(db, leadId)
  if (lead === undefined) return 'off'
  return (await readFunnelEmailSettings(db, lead.funnelId))?.approval ?? 'off'
}

/**
 * Stores the message as queued and due now — the caller hands its id to
 * `sendMessage` — or, for a draft, saved with `message_drafted` on the
 * timeline until a person approves it.
 */
export async function queueMessage(ctx: PhiloTenantContext, input: QueueInput): Promise<MessageRecord> {
  const draft = input.draft === true
  return transaction(ctx, async (tx) => {
    const [row] = await tx
      .insert(leadMessages)
      .values({
        leadId: input.leadId,
        direction: 'out',
        status: draft ? 'draft' : 'queued',
        kind: input.kind,
        channel: input.channel ?? 'email',
        fromAddr: input.from,
        toAddr: input.to,
        subject: input.subject,
        bodyText: input.bodyText,
        bodyHtml: input.bodyHtml,
        messageId: input.channel === undefined || input.channel === 'email' ? newMessageId(input.from) : `<${crypto.randomUUID()}@philo.invalid>`,
        nextAttemptAt: draft ? null : new Date(),
        actor: input.actor,
      })
      .returning()
    if (draft) {
      await tx.insert(leadEvents)
        .values({
          leadId: input.leadId,
          type: 'message_drafted',
          payload: JSON.stringify({ messageId: row!.id, direction: 'out', kind: input.kind }),
          actor: input.actor,
        })
    }
    return toRecord(row!)
  })
}

/** What a person or agent wrote, checked: plain text, a one-line subject and a body. */
function cleanContent(
  input: { subject?: unknown; body?: unknown },
  needsSubject = true,
): Result<{ subject: string; body: string }, MessageError> {
  // A chat has no subject — ADR-0034.
  if (!needsSubject && (input.subject === undefined || input.subject === null)) input = { ...input, subject: '' }
  if (typeof input.subject !== 'string') return err('invalid_subject')
  // One header line: collapsed, as a rendered subject is, so nothing is smuggled in.
  const subject = input.subject.replace(/\s+/g, ' ').trim()
  if ((needsSubject && subject === '') || subject.length > MAX_MESSAGE_SUBJECT_LENGTH) return err('invalid_subject')
  if (typeof input.body !== 'string') return err('invalid_body')
  const body = input.body.replace(/\r\n?/g, '\n').trimEnd()
  if (body.trim() === '' || body.length > MAX_MESSAGE_BODY_LENGTH) return err('invalid_body')
  return ok({ subject, body })
}

/**
 * A person or agent writing to a lead. Saved as a draft when asked (`draft`)
 * or when the lead's funnel holds this actor's mail for approval. Refused
 * before anything is stored when it could not go: no address, no SMTP, or a
 * lead quarantined as spam.
 */
export async function composeMessage(
  ctx: PhiloTenantContext,
  leadId: number,
  input: { subject?: unknown; body?: unknown; draft?: unknown; channel?: unknown; to?: unknown },
  actor: string,
  channels?: ReadonlyMap<string, ChannelDriver>,
): Promise<Result<MessageRecord, MessageError>> {
  const { db } = ctx
  const lead = await findLead(db, leadId)
  if (lead === undefined) return err('not_found')
  if (input.channel !== undefined && input.channel !== 'email') return composeOnChannel(ctx, lead, input, actor, channels)
  const content = cleanContent(input)
  if (!content.ok) return content
  const { subject, body } = content.value
  if (lead.isSpam) return err('spam')
  const to = lead.email === null ? undefined : normalizeEmailAddress(lead.email)
  if (to === undefined) return err('no_email')
  const config = await funnelMailConfig(db, lead.funnelId)
  if (!isEmailConfigured(config)) return err('not_configured')

  const approval = (await readFunnelEmailSettings(db, lead.funnelId))?.approval ?? 'off'
  return ok(
    await queueMessage(ctx, {
      leadId,
      kind: 'composed',
      from: config.fromAddress,
      to,
      subject,
      bodyText: body,
      bodyHtml: null,
      actor,
      draft: input.draft === true || needsApproval(approval, actor),
    }),
  )
}

/** Writing to a lead on a chat channel — ADR-0034. Only once the lead is on it, and not after an opt-out. */
async function composeOnChannel(
  ctx: PhiloTenantContext,
  lead: { id: number; funnelId: number; isSpam: boolean },
  input: { body?: unknown; draft?: unknown; channel?: unknown; to?: unknown },
  actor: string,
  channels: ReadonlyMap<string, ChannelDriver> | undefined,
): Promise<Result<MessageRecord, MessageError>> {
  if (typeof input.channel !== 'string') return err('invalid_request')
  const channel = input.channel
  const content = cleanContent({ body: input.body }, false)
  if (!content.ok) return content
  if (lead.isSpam) return err('spam')
  const driver = (channels ?? channelsOf(ctx)).get(channel)
  if (driver === undefined) return err('not_configured')
  // `to` picks one of the lead's addresses on the channel (a web chat names its own); default the newest.
  if (input.to !== undefined && typeof input.to !== 'string') return err('invalid_request')
  const named = typeof input.to === 'string' ? await identityByAddress(ctx.db, channel, input.to) : undefined
  const identity = typeof input.to === 'string' ? (named?.leadId === lead.id ? named : undefined) : await identityOfLead(ctx.db, lead.id, channel)
  if (identity === undefined) return err('not_on_channel')
  if (identity.optedOut) return err('opted_out')
  const approval = (await readFunnelEmailSettings(ctx.db, lead.funnelId))?.approval ?? 'off'
  return ok(
    await queueMessage(ctx, {
      leadId: lead.id,
      kind: 'composed',
      channel,
      from: channel,
      to: identity.address,
      subject: '',
      bodyText: content.value.body,
      bodyHtml: null,
      actor,
      draft: input.draft === true || needsApproval(approval, actor),
    }),
  )
}

async function findDraft(db: Executor, id: number): Promise<Row | undefined> {
  return (await db
    .select()
    .from(leadMessages)
    .where(and(eq(leadMessages.id, id), eq(leadMessages.status, 'draft')))
    .limit(1))[0]
}

/** Any user edits a draft — ADR-0019. A new body is plain text, a stage email's included. */
export async function updateDraft(
  ctx: PhiloTenantContext,
  id: number,
  input: { subject?: unknown; body?: unknown },
): Promise<Result<MessageRecord, MessageError>> {
  const { db } = ctx
  const row = await findDraft(db, id)
  if (row === undefined) return err('message_not_found')
  const content = cleanContent({ subject: input.subject ?? row.subject, body: input.body ?? row.bodyText }, row.channel === 'email')
  if (!content.ok) return content
  const [updated] = await db
    .update(leadMessages)
    // A new body is plain text; a subject alone keeps a stage email's HTML.
    .set({
      subject: content.value.subject,
      bodyText: content.value.body,
      ...(input.body === undefined ? {} : { bodyHtml: null }),
    })
    .where(and(eq(leadMessages.id, id), eq(leadMessages.status, 'draft')))
    .returning()
  return updated === undefined ? err('message_not_found') : ok(toRecord(updated))
}

/** Gone for good, by any user. A draft that was never sent leaves no trace but its drafted event. */
export async function discardDraft(ctx: PhiloTenantContext, id: number): Promise<boolean> {
  const { db } = ctx
  return (
    (await db
      .delete(leadMessages)
      .where(and(eq(leadMessages.id, id), eq(leadMessages.status, 'draft')))
      .returning({ id: leadMessages.id })).length > 0
  )
}

/**
 * A person approves a draft, which sends it — ADR-0019. Only the PWA's own
 * credential (`user:`) approves; an API key or connector never does. The
 * message keeps its author; the approver is recorded beside it. The caller
 * hands the id to `sendMessage`.
 *
 * `draftHash` is the `draftHash` of the draft the person read, sent as
 * `emailHash` as a stage move's is. The row is
 * queued only while it still holds exactly the text that was read and
 * matched, so an edit landing at any point after the person loaded it is
 * `draft_changed` and nothing goes.
 */
export async function approveDraft(ctx: PhiloTenantContext, id: number, actor: string, draftHash: unknown): Promise<Result<MessageRecord, MessageError>> {
  const { db } = ctx
  if (!actor.startsWith('user:')) return err('approval_needs_person')
  if (typeof draftHash !== 'string') return err('invalid_request')
  const row = await findDraft(db, id)
  if (row === undefined) return err('message_not_found')
  if (row.leadId === null) return err('message_not_found')
  if (draftHashOf(row.subject, row.bodyText) !== draftHash) return err('draft_changed')
  const lead = await findLead(db, row.leadId)
  if (lead === undefined) return err('message_not_found')
  if (lead.isSpam) return err('spam')
  // A chat reply needs no mail server — ADR-0034.
  if (row.channel === 'email' && !isEmailConfigured(await funnelMailConfig(db, lead.funnelId))) return err('not_configured')
  const now = new Date()
  const [updated] = await db
    .update(leadMessages)
    .set({ status: 'queued', nextAttemptAt: now, approvedBy: actor, approvedAt: now })
    .where(
      and(
        eq(leadMessages.id, id),
        eq(leadMessages.status, 'draft'),
        eq(leadMessages.subject, row.subject),
        eq(leadMessages.bodyText, row.bodyText),
        row.bodyHtml === null ? isNull(leadMessages.bodyHtml) : eq(leadMessages.bodyHtml, row.bodyHtml),
      ),
    )
    .returning()
  if (updated !== undefined) return ok(toRecord(updated))
  return (await findDraft(db, id)) === undefined ? err('message_not_found') : err('draft_changed')
}

/** Every draft waiting for approval, across funnels, oldest first — ADR-0019. */
export async function listDrafts(ctx: PhiloTenantContext, query: { limit?: unknown }): Promise<Result<MessagePage, MessageError>> {
  const { db } = ctx
  const limit = query.limit === undefined ? 50 : Number(query.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_PAGE) return err('invalid_query')
  const rows = await db
    .select()
    .from(leadMessages)
    .where(eq(leadMessages.status, 'draft'))
    .orderBy(asc(leadMessages.id))
    .limit(limit)
  return ok({ messages: rows.map(toRecord), nextBefore: null })
}

/** Messages being sent now, so a sweep and a fresh send never both take one. */
const inFlightOf = perTenantState(() => new Set<number>())

const MAX_ERROR = 400

function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim()
  return (text === '' ? 'no reason given' : text).slice(0, MAX_ERROR)
}

/**
 * Sent: the row says so, the timeline says so as whoever wrote it, and
 * `last_contact_at` moves forward — a person reached the lead (ADR-0019).
 */
async function recordSent(ctx: PhiloTenantContext, row: Row, sentAt: Date, externalId: string | null = null): Promise<void> {
  await transaction(ctx, async (tx) => {
    await tx.update(leadMessages)
      .set({ status: 'sent', sentAt, attempts: row.attempts + 1, nextAttemptAt: null, lastError: null, ...(externalId === null ? {} : { externalId }) })
      .where(eq(leadMessages.id, row.id))
    if (row.leadId === null) return
    await tx.insert(leadEvents)
      .values({
        leadId: row.leadId,
        type: 'message_sent',
        payload: JSON.stringify({ messageId: row.id, direction: 'out', kind: row.kind }),
        actor: row.actor,
        createdAt: sentAt,
      })
    await tx.update(leads)
      .set({ lastContactAt: sentAt })
      .where(and(eq(leads.id, row.leadId), or(isNull(leads.lastContactAt), lt(leads.lastContactAt, sentAt))))
  })
}

/** Not this time: try again later, or give up and say so on the timeline. */
async function recordFailure(deps: MessageDeps, row: Row, error: unknown, now: Date, final = false): Promise<void> {
  const attempts = row.attempts + 1
  const lastError = errorText(error)
  if (!final && attempts < maxAttempts(deps.retry)) {
    await deps.tenant.db
      .update(leadMessages)
      .set({ attempts, lastError, nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts, deps.retry)) })
      .where(eq(leadMessages.id, row.id))
    return
  }
  await transaction(deps.tenant, async (tx) => {
    await tx.update(leadMessages)
      .set({ status: 'failed', attempts, lastError, nextAttemptAt: null })
      .where(eq(leadMessages.id, row.id))
    if (row.leadId === null) return
    await tx.insert(leadEvents)
      .values({
        leadId: row.leadId,
        type: 'message_failed',
        payload: JSON.stringify({ messageId: row.id, direction: 'out', kind: row.kind, attempts }),
        actor: 'system',
      })
  })
}

/**
 * One attempt at one queued message. Sends exactly what is stored — what the
 * person wrote or confirmed — with the funnel's sender name and reply-to as
 * they are now. Never throws.
 */
export async function sendMessage(deps: MessageDeps, id: number, now = new Date()): Promise<void> {
  const inFlight = inFlightOf(deps.tenant)
  if (inFlight.has(id)) return
  inFlight.add(id)
  try {
    const [row] = await deps.tenant.db.select().from(leadMessages).where(eq(leadMessages.id, id)).limit(1)
    if (row === undefined || row.status !== 'queued' || row.leadId === null) return
    // A sweep may have picked this up just before another attempt pushed it back.
    if (row.nextAttemptAt === null || row.nextAttemptAt.getTime() > now.getTime()) return
    const lead = await findLead(deps.tenant.db, row.leadId)
    if (lead === undefined) return
    if (row.channel !== 'email') {
      await sendOnChannel(deps, row, now)
      return
    }
    try {
      const config = await funnelMailConfig(deps.tenant.db, lead.funnelId)
      if (!isEmailConfigured(config)) throw new Error('email is not set up')
      const send = (deps.createSender ?? smtpSender)(config)
      const { accepted } = await send({
        to: [row.toAddr],
        subject: row.subject,
        html: row.bodyHtml ?? htmlOfText(row.bodyText),
        text: row.bodyText,
        replyTo: await replyToFor(deps.tenant.db, row.leadId, config),
        messageId: row.messageId,
      })
      if (accepted.length === 0) throw new Error('the server refused the recipient')
    } catch (error: unknown) {
      console.error(`message ${id}: send failed`, error)
      await recordFailure(deps, row, error, now)
      return
    }
    await settleSent(deps, row)
  } catch (error: unknown) {
    console.error(`message ${id}: could not be sent or recorded`, error)
  } finally {
    inFlight.delete(id)
  }
}

/**
 * One attempt on a chat channel — ADR-0034. The driver carries it; the queue
 * keeps retries, and a refusal the driver calls final, an unknown channel or
 * an opted-out identity fails the message at once.
 */
async function sendOnChannel(deps: MessageDeps, row: Row, now: Date): Promise<void> {
  const driver = deps.channels?.get(row.channel)
  if (driver === undefined) {
    await recordFailure(deps, row, new Error(`the ${row.channel} channel is not set up`), now, true)
    return
  }
  const identity = await identityByAddress(deps.tenant.db, row.channel, row.toAddr)
  if (identity === undefined || identity.leadId !== row.leadId || identity.optedOut) {
    const why = identity?.optedOut === true ? 'the lead opted out of this channel' : 'the lead is not on this channel'
    await recordFailure(deps, row, new Error(why), now, true)
    return
  }
  let result: Awaited<ReturnType<ChannelDriver['send']>>
  try {
    result = await driver.send({
      to: row.toAddr,
      subject: row.subject,
      text: row.bodyText,
      html: null,
      messageId: row.id,
    })
  } catch (error: unknown) {
    console.error(`message ${row.id}: ${row.channel} send failed`, error)
    await recordFailure(deps, row, error, now)
    return
  }
  if (!result.ok) {
    await recordFailure(deps, row, new Error(result.error), now, !result.retryable)
    return
  }
  await settleSent(deps, row, result.externalId)
}

/**
 * Records a message that has left. Kept apart from the attempt, so a database
 * that refuses the row is never taken for a send that failed, which would send
 * the lead the same message again. When it cannot be recorded the row is taken
 * off the queue instead, and says why.
 */
async function settleSent(deps: MessageDeps, row: Row, externalId: string | null = null): Promise<void> {
  const sentAt = new Date()
  try {
    await recordSent(deps.tenant, row, sentAt, externalId)
  } catch (error: unknown) {
    console.error(`message ${row.id}: sent, but could not be recorded`, error)
    await deps.tenant.db
      .update(leadMessages)
      .set({ status: 'sent', sentAt, nextAttemptAt: null })
      .where(eq(leadMessages.id, row.id))
  }
  if (row.leadId !== null) await deps.tenant.feed.publishMessages(deps.tenant.db, row.leadId, [row.id])
}

/** Every queued message that is due, oldest first. Never throws. */
export async function sweepMessages(deps: MessageDeps, now = new Date()): Promise<number> {
  try {
    const due = await deps.tenant.db
      .select({ id: leadMessages.id })
      .from(leadMessages)
      .where(and(eq(leadMessages.status, 'queued'), lte(leadMessages.nextAttemptAt, now)))
      .orderBy(asc(leadMessages.id))
      .limit(200)
    for (const { id } of due) await sendMessage(deps, id, now)
    return due.length
  } catch (error: unknown) {
    console.error('message sweep failed', error)
    return 0
  }
}

/** At boot and every minute after, `unref`'d like the rule runner, per tenant — ADR-0029. */
export function startMessageSender(
  tenants: Tenants,
  depsFor: (ctx: PhiloTenantContext) => MessageDeps,
  intervalMs = MESSAGE_SWEEP_MS,
): () => void {
  return startTenantJob(tenants, 'message sweep', (ctx) => sweepMessages(depsFor(ctx)), intervalMs)
}
