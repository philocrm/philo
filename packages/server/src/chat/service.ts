import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { leadEvents, leadMessages, leads, settings, siteVisitors, webChatMessages, webChats, conversationClaims } from '../db/schema.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import { channelMessageId, fileChannelInbound } from '../channels/inbound.ts'
import { linkIdentity } from '../channels/identities.ts'
import { MAX_INBOUND_BODY_LENGTH } from '../inbound/file.ts'
import { createLead } from '../leads/service.ts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import { notifyLeadCreated, type LeadCreatedHook } from '../notify.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { joinVisitor, normalizeOrigin, readTrackingSettings, VISITOR_ID } from '../tracking/service.ts'
import { chatHub } from './hub.ts'
import { alertVisitorMessage } from './alerts.ts'
import { translator } from '../i18n/catalog.ts'
import { readEmailSettings } from '../email/settings.ts'

// Live chat — ADR-0038, roadmap 17.1.

export const CHANNEL = 'webchat'
export const ASK_CONTACT = ['never', 'before', 'after_first'] as const
export type AskContact = (typeof ASK_CONTACT)[number]
export const DEFAULT_CHAT_RETENTION_DAYS = 7
export const MAX_CHAT_TEXT = 4_000
export const MAX_GREETING = 300
const MAX_ORIGINS = 20

const KEYS = {
  enabled: 'chat.enabled',
  origins: 'chat.origins',
  greeting: 'chat.greeting',
  askContact: 'chat.ask_contact',
  retentionDays: 'chat.retention_days',
  answerPolicy: 'chat.answer_policy',
  aiNotes: 'chat.ai_notes',
} as const

/** Who answers a website chat — ADR-0038. */
export const ANSWER_POLICIES = ['people', 'ai_draft', 'ai_live'] as const
export type AnswerPolicy = (typeof ANSWER_POLICIES)[number]
export const MAX_AI_NOTES = 4_000

export interface ChatSettings {
  enabled: boolean
  /** Sites the widget may run on. Empty: the website tracking sites. */
  origins: string[]
  greeting: string
  askContact: AskContact
  retentionDays: number
  /** `people` (default), `ai_draft` (the desk suggests replies) or `ai_live` (AI answers, then hands off). */
  answerPolicy: AnswerPolicy
  /** What the AI may tell visitors, written by the business: hours, prices, policies. */
  aiNotes: string
}

export type ChatSettingsError =
  | 'invalid_enabled'
  | 'invalid_origins'
  | 'invalid_greeting'
  | 'invalid_ask_contact'
  | 'invalid_retention_days'
  | 'invalid_answer_policy'
  | 'invalid_ai_notes'

export async function readChatSettings(db: Db): Promise<ChatSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  let origins: string[] = []
  try {
    const parsed: unknown = JSON.parse(stored.get(KEYS.origins) ?? '[]')
    if (Array.isArray(parsed)) origins = parsed.filter((one): one is string => typeof one === 'string')
  } catch {
    origins = []
  }
  const ask = stored.get(KEYS.askContact)
  const days = Number(stored.get(KEYS.retentionDays))
  return {
    enabled: stored.get(KEYS.enabled) === 'true',
    origins,
    greeting: stored.get(KEYS.greeting) ?? translator((await readEmailSettings(db)).leadLanguage)('chat', 'greeting'),
    askContact: (ASK_CONTACT as readonly string[]).includes(ask ?? '') ? (ask as AskContact) : 'after_first',
    retentionDays: Number.isInteger(days) && days >= 1 && days <= 90 ? days : DEFAULT_CHAT_RETENTION_DAYS,
    answerPolicy: (ANSWER_POLICIES as readonly string[]).includes(stored.get(KEYS.answerPolicy) ?? '')
      ? (stored.get(KEYS.answerPolicy) as AnswerPolicy)
      : 'people',
    aiNotes: stored.get(KEYS.aiNotes) ?? '',
  }
}

export async function updateChatSettings(
  ctx: PhiloTenantContext,
  patch: Record<string, unknown>,
): Promise<Result<ChatSettings, ChatSettingsError>> {
  const writes: [string, string][] = []
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return err('invalid_enabled')
    writes.push([KEYS.enabled, String(patch['enabled'])])
  }
  if ('origins' in patch) {
    const list = patch['origins']
    if (!Array.isArray(list) || list.length > MAX_ORIGINS) return err('invalid_origins')
    const origins: string[] = []
    for (const one of list) {
      const origin = normalizeOrigin(one)
      if (origin === undefined) return err('invalid_origins')
      if (!origins.includes(origin)) origins.push(origin)
    }
    writes.push([KEYS.origins, JSON.stringify(origins)])
  }
  if ('greeting' in patch) {
    const greeting = patch['greeting']
    if (typeof greeting !== 'string' || greeting.trim().length > MAX_GREETING) return err('invalid_greeting')
    writes.push([KEYS.greeting, greeting.trim()])
  }
  if ('askContact' in patch) {
    const ask = patch['askContact']
    if (typeof ask !== 'string' || !(ASK_CONTACT as readonly string[]).includes(ask)) return err('invalid_ask_contact')
    writes.push([KEYS.askContact, ask])
  }
  if ('retentionDays' in patch) {
    const days = patch['retentionDays']
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 90) {
      return err('invalid_retention_days')
    }
    writes.push([KEYS.retentionDays, String(days)])
  }
  if ('answerPolicy' in patch) {
    const policy = patch['answerPolicy']
    if (typeof policy !== 'string' || !(ANSWER_POLICIES as readonly string[]).includes(policy)) {
      return err('invalid_answer_policy')
    }
    writes.push([KEYS.answerPolicy, policy])
  }
  if ('aiNotes' in patch) {
    const notes = patch['aiNotes']
    if (typeof notes !== 'string' || notes.trim().length > MAX_AI_NOTES) return err('invalid_ai_notes')
    writes.push([KEYS.aiNotes, notes.replace(/\r\n?/g, '\n').trim()])
  }
  await transaction(ctx, async (tx) => {
    for (const [key, value] of writes) {
      await tx
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
    }
  })
  return ok(await readChatSettings(ctx.db))
}

/** The sites the widget may run on: its own list, or else the tracking sites. */
export async function chatOrigins(db: Db): Promise<{ enabled: boolean; origins: string[] }> {
  const chat = await readChatSettings(db)
  if (!chat.enabled) return { enabled: false, origins: [] }
  return { enabled: true, origins: chat.origins.length > 0 ? chat.origins : (await readTrackingSettings(db)).origins }
}

export type ChatRow = typeof webChats.$inferSelect

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

/** A new chat from the widget. Attached at once when the visitor is already a known lead. */
export async function startChat(
  ctx: PhiloTenantContext,
  input: { origin: string; visitorId?: string | undefined },
  now: Date,
): Promise<{ token: string; chat: ChatRow }> {
  const token = randomBytes(24).toString('base64url')
  const visitorId = input.visitorId !== undefined && VISITOR_ID.test(input.visitorId) ? input.visitorId : null
  const [chat] = await ctx.db
    .insert(webChats)
    .values({
      publicId: `c${randomBytes(12).toString('base64url')}`,
      tokenHash: hashToken(token),
      visitorId,
      origin: input.origin,
      createdAt: now,
      lastAt: now,
    })
    .returning()
  if (visitorId !== null) {
    const known = await leadOfVisitorId(ctx.db, visitorId)
    if (known !== undefined) return { token, chat: await attachChat(ctx, chat!, known, now) }
  }
  return { token, chat: chat! }
}

async function leadOfVisitorId(db: Db, visitorId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ leadId: siteVisitors.leadId })
    .from(siteVisitors)
    .innerJoin(leads, eq(leads.id, siteVisitors.leadId))
    .where(and(eq(siteVisitors.visitorId, visitorId), eq(leads.isSpam, false)))
    .limit(1)
  return row?.leadId
}

export async function chatByToken(db: Db, token: string): Promise<ChatRow | undefined> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined
  const [row] = await db
    .select()
    .from(webChats)
    .where(eq(webChats.tokenHash, hashToken(token)))
    .limit(1)
  return row
}

export async function chatById(db: Executor, id: number): Promise<ChatRow | undefined> {
  const [row] = await db.select().from(webChats).where(eq(webChats.id, id)).limit(1)
  return row
}

export interface ChatMessage {
  id: string
  direction: 'in' | 'out'
  body: string
  at: string
}

/** What the visitor sees: this chat's newest messages in order, and nothing else of the lead's. Drafts never show. */
export async function chatMessages(db: Db, chat: ChatRow, limit = 200): Promise<ChatMessage[]> {
  if (chat.leadId === null) {
    const rows = await db
      .select()
      .from(webChatMessages)
      .where(eq(webChatMessages.chatId, chat.id))
      .orderBy(desc(webChatMessages.at), desc(webChatMessages.id))
      .limit(limit)
    return rows.toReversed().map((row) => ({ id: `w${row.id}`, direction: row.direction, body: row.body, at: row.at.toISOString() }))
  }
  const rows = await db
    .select({
      id: leadMessages.id,
      direction: leadMessages.direction,
      body: leadMessages.bodyText,
      at: leadMessages.sentAt,
      createdAt: leadMessages.createdAt,
    })
    .from(leadMessages)
    .where(
      and(
        eq(leadMessages.leadId, chat.leadId),
        eq(leadMessages.channel, CHANNEL),
        or(
          and(eq(leadMessages.direction, 'in'), eq(leadMessages.fromAddr, chat.publicId)),
          and(
            eq(leadMessages.direction, 'out'),
            eq(leadMessages.toAddr, chat.publicId),
            eq(leadMessages.status, 'sent'),
          ),
        ),
      ),
    )
    .orderBy(desc(leadMessages.id))
    .limit(limit)
  return rows
    .toReversed()
    .map((row) => ({
      id: `m${row.id}`,
      direction: row.direction,
      body: row.body,
      at: (row.at ?? row.createdAt).toISOString(),
    }))
}

function cleanText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\r\n?/g, '\n').trim()
  return text === '' || text.length > MAX_CHAT_TEXT ? undefined : text
}

export type ChatError = 'invalid_text' | 'closed' | 'invalid_contact' | 'not_found' | 'attached' | 'no_stage'

/** The visitor writes. On an attached chat it files onto the lead like any channel message. */
export async function visitorSays(
  ctx: PhiloTenantContext,
  chat: ChatRow,
  raw: unknown,
  quota: AttachmentQuota,
  now: Date,
): Promise<Result<ChatMessage, ChatError>> {
  const text = cleanText(raw)
  if (text === undefined) return err('invalid_text')
  // The chat as it is now, in the write that adds to it: it may have joined a
  // lead since the request began, and that moved its messages.
  const stored = await transaction(ctx, async (tx) => {
    const current = await chatById(tx, chat.id)
    if (current === undefined) return undefined
    await tx.update(webChats).set({ lastAt: now, status: 'open' }).where(eq(webChats.id, chat.id))
    if (current.leadId !== null) return { id: null, news: false }
    const [earlier] = await tx
      .select({ id: webChatMessages.id })
      .from(webChatMessages)
      .where(eq(webChatMessages.chatId, chat.id))
      .limit(1)
    const [row] = await tx
      .insert(webChatMessages)
      .values({ chatId: chat.id, direction: 'in', body: text, actor: 'visitor', at: now })
      .returning({ id: webChatMessages.id })
    return { id: row!.id, news: earlier === undefined || current.status === 'closed' }
  })
  if (stored === undefined) return err('not_found')
  let message: ChatMessage
  if (stored.id !== null) {
    message = { id: `w${stored.id}`, direction: 'in', body: text, at: now.toISOString() }
    void alertVisitorMessage(ctx, chat.id, text, stored.news)
  } else {
    const filed = await fileChannelInbound(
      ctx,
      CHANNEL,
      { kind: 'message', from: chat.publicId, text, externalId: randomUUID(), receivedAt: now },
      quota,
      now,
    )
    const id = filed.status === 'filed' ? `m${filed.id}` : `x${randomUUID()}`
    message = { id, direction: 'in', body: text, at: now.toISOString() }
  }
  chatHub(ctx).publish(chat.publicId, { type: 'message', message })
  return ok(message)
}

/** A person answers a chat that is still anonymous. An attached chat is answered through the lead's messages. */
export async function staffSays(
  ctx: PhiloTenantContext,
  chat: ChatRow,
  raw: unknown,
  actor: string,
  now: Date,
): Promise<Result<ChatMessage, ChatError>> {
  const text = cleanText(raw)
  if (text === undefined) return err(chat.leadId === null ? 'invalid_text' : 'attached')
  const stored = await transaction(ctx, async (tx) => {
    const current = await chatById(tx, chat.id)
    if (current === undefined) return 'not_found' as const
    if (current.leadId !== null) return 'attached' as const
    const [row] = await tx
      .insert(webChatMessages)
      .values({ chatId: chat.id, direction: 'out', body: text, actor, at: now })
      .returning({ id: webChatMessages.id })
    await tx.update(webChats).set({ lastAt: now }).where(eq(webChats.id, chat.id))
    return row!.id
  })
  if (typeof stored === 'string') return err(stored)
  const message: ChatMessage = { id: `w${stored}`, direction: 'out', body: text, at: now.toISOString() }
  chatHub(ctx).publish(chat.publicId, { type: 'message', message })
  return ok(message)
}

/**
 * Joins a chat to a lead — ADR-0038: the chat's address becomes the lead's
 * `webchat` identity, and what was said so far moves onto the lead. A chat
 * that joined a lead in the meantime stays with that one.
 */
export async function attachChat(ctx: PhiloTenantContext, chat: ChatRow, leadId: number, now: Date): Promise<ChatRow> {
  const moved = await transaction(ctx, async (tx) => {
    const current = await chatById(tx, chat.id)
    if (current === undefined || current.leadId !== null) return current
    await tx.update(webChats).set({ leadId }).where(eq(webChats.id, chat.id))
    await linkIdentity(tx, leadId, CHANNEL, chat.publicId)
    const said = await tx
      .select()
      .from(webChatMessages)
      .where(eq(webChatMessages.chatId, chat.id))
      .orderBy(asc(webChatMessages.at), asc(webChatMessages.id))
    const ids: number[] = []
    for (const row of said) {
      const [inserted] = await tx
        .insert(leadMessages)
        .values({
          leadId,
          direction: row.direction,
          status: row.direction === 'in' ? 'received' : 'sent',
          kind: row.direction === 'in' ? 'reply' : 'composed',
          channel: CHANNEL,
          externalId: `${chat.publicId}.${row.id}`,
          fromAddr: row.direction === 'in' ? chat.publicId : CHANNEL,
          toAddr: row.direction === 'in' ? CHANNEL : chat.publicId,
          subject: '',
          bodyText: row.body.slice(0, MAX_INBOUND_BODY_LENGTH),
          bodyHtml: null,
          messageId: channelMessageId(CHANNEL, `${chat.publicId}.${row.id}`),
          inReplyTo: null,
          auto: false,
          flags: '[]',
          actor: row.direction === 'in' ? 'system' : row.actor,
          createdAt: row.at,
          sentAt: row.at,
        })
        .returning({ id: leadMessages.id })
      ids.push(inserted!.id)
    }
    await tx.delete(webChatMessages).where(eq(webChatMessages.chatId, chat.id))
    await tx.insert(leadEvents).values({
      leadId,
      type: 'chat_started',
      payload: JSON.stringify({ chatId: chat.id, messages: said.length }),
      actor: 'lead',
      createdAt: now,
    })
    return ids
  })
  if (!Array.isArray(moved)) return moved ?? chat
  if (moved.length > 0) await ctx.feed.publishMessages(ctx.db, leadId, moved)
  const attached = { ...chat, leadId }
  chatHub(ctx).publish(chat.publicId, { type: 'attached' })
  return attached
}

/** Contact details being filed now, by chat, so a double click files one lead. */
const filingOf = perTenantState(() => new Map<number, Promise<unknown>>())

/** The visitor leaves contact details: a new lead in the default funnel, and the chat joins it. */
export async function submitContact(
  ctx: PhiloTenantContext,
  chat: ChatRow,
  input: { name?: unknown; email?: unknown; phone?: unknown },
  hook: LeadCreatedHook | undefined,
  now: Date,
): Promise<Result<ChatRow, ChatError>> {
  const filing = filingOf(ctx)
  while (filing.has(chat.id)) await filing.get(chat.id)!.catch(() => undefined)
  const work = fileContact(ctx, chat.id, input, hook, now)
  filing.set(chat.id, work)
  try {
    return await work
  } finally {
    filing.delete(chat.id)
  }
}

async function fileContact(
  ctx: PhiloTenantContext,
  chatId: number,
  input: { name?: unknown; email?: unknown; phone?: unknown },
  hook: LeadCreatedHook | undefined,
  now: Date,
): Promise<Result<ChatRow, ChatError>> {
  const chat = await chatById(ctx.db, chatId)
  if (chat === undefined) return err('not_found')
  if (chat.leadId !== null) return err('attached')
  const created = await createLead(
    ctx,
    { name: input.name, email: input.email, phone: input.phone, source: 'Web chat' },
    'system',
  )
  if (!created.ok) return err(created.error === 'no_stage' ? 'no_stage' : 'invalid_contact')
  const leadId = created.value.id
  if (chat.visitorId !== null) await joinVisitor(ctx, chat.visitorId, leadId)
  // Announced before the messages that move onto it.
  await ctx.feed.publishLead(ctx.db, 'lead.created', leadId, 'system')
  const attached = await attachChat(ctx, chat, leadId, now)
  notifyLeadCreated(hook, { id: leadId, formId: null, isSpam: false })
  return ok(attached)
}

export async function closeChat(ctx: PhiloTenantContext, chat: ChatRow): Promise<void> {
  await ctx.db.update(webChats).set({ status: 'closed' }).where(eq(webChats.id, chat.id))
  // A claim goes with the chat — ADR-0038.
  await ctx.db.delete(conversationClaims).where(eq(conversationClaims.chatId, chat.id))
  chatHub(ctx).publish(chat.publicId, { type: 'closed' })
}

export interface ChatSummary {
  id: number
  status: 'open' | 'closed'
  leadId: number | null
  leadName: string | null
  origin: string
  createdAt: string
  lastAt: string
}

/** Chats for people, newest activity first. */
export async function listChats(db: Db, status: 'open' | 'closed' | 'all', limit = 100): Promise<ChatSummary[]> {
  const rows = await db
    .select({
      id: webChats.id,
      status: webChats.status,
      leadId: webChats.leadId,
      leadName: leads.name,
      origin: webChats.origin,
      createdAt: webChats.createdAt,
      lastAt: webChats.lastAt,
    })
    .from(webChats)
    .leftJoin(leads, eq(leads.id, webChats.leadId))
    .where(status === 'all' ? undefined : eq(webChats.status, status))
    .orderBy(desc(webChats.lastAt), desc(webChats.id))
    .limit(limit)
  return rows.map((row) => ({
    ...row,
    leadName: row.leadName ?? null,
    createdAt: row.createdAt.toISOString(),
    lastAt: row.lastAt.toISOString(),
  }))
}

/** Deletes anonymous chats idle past the retention period, with what was said in them. */
export async function pruneAnonymousChats(ctx: PhiloTenantContext, now: Date = new Date()): Promise<number> {
  const { retentionDays } = await readChatSettings(ctx.db)
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60_000)
  const gone = await ctx.db
    .delete(webChats)
    .where(and(isNull(webChats.leadId), lt(webChats.lastAt, cutoff)))
    .returning({ id: webChats.id })
  return gone.length
}

export function startChatUpkeep(tenants: Tenants, intervalMs = 60 * 60_000): () => void {
  return startTenantJob(tenants, 'chats: prune', (ctx) => pruneAnonymousChats(ctx), intervalMs)
}
