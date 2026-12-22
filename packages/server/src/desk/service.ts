import { and, desc, eq, gt, inArray, max, notInArray, sql, type SQL } from 'drizzle-orm'
import { CHANNEL as WEBCHAT } from '../chat/service.ts'
import type { Db } from '../db/index.ts'
import type { Executor } from '../db/transaction.ts'
import { defaultFunnelId } from '../funnels/service.ts'
import {
  conversationClaims,
  leadMessages,
  leads,
  savedReplies,
  users,
  webChatMessages,
  webChats,
} from '../db/schema.ts'
import { findLead } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import { renderStep } from '../sequences/render.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/** The desk — ADR-0038, roadmap 17.2. */

/** A claim lapses after this long without a message from the person who made it. */
export const CLAIM_LAPSE_MS = 30 * 60_000
const DESK_LIMIT = 100
const PREVIEW = 140

export type DeskTarget = { kind: 'lead'; id: number } | { kind: 'chat'; id: number }

export interface DeskClaim {
  userId: number
  name: string
  at: string
}

export interface DeskItem {
  /** `lead:<id>` or `chat:<id>`. */
  key: string
  kind: 'lead' | 'chat'
  leadId: number | null
  chatId: number | null
  /** The lead's name, or null for an anonymous visitor. */
  name: string | null
  channel: string
  lastAt: string
  /** The last word is the other side's: someone should answer. */
  waiting: boolean
  preview: string
  claim: DeskClaim | null
}

function preview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1)}…` : line
}

/** Live claims, keyed `lead:<id>` / `chat:<id>`. */
async function activeClaims(db: Db, now: Date, only?: SQL): Promise<Map<string, DeskClaim>> {
  const rows = await db
    .select({
      leadId: conversationClaims.leadId,
      chatId: conversationClaims.chatId,
      userId: conversationClaims.userId,
      name: users.name,
      email: users.email,
      claimedAt: conversationClaims.claimedAt,
    })
    .from(conversationClaims)
    .innerJoin(users, eq(users.id, conversationClaims.userId))
    .where(and(gt(conversationClaims.lastAt, new Date(now.getTime() - CLAIM_LAPSE_MS)), only))
  const out = new Map<string, DeskClaim>()
  for (const row of rows) {
    const key = row.leadId !== null ? `lead:${row.leadId}` : `chat:${row.chatId}`
    out.set(key, { userId: row.userId, name: row.name ?? row.email, at: row.claimedAt.toISOString() })
  }
  return out
}

/** Nothing the other side has seen: a lead with only a draft or a failed answer still waits. */
const UNSENT = ['draft', 'failed'] as const

interface LastWords {
  direction: 'in' | 'out'
  body: string
}

/** The newest message of each chat that has one, by the chat's public id. */
async function lastWords(
  db: Db,
  chats: readonly { id: number; leadId: number | null; publicId: string }[],
): Promise<Map<string, LastWords>> {
  const out = new Map<string, LastWords>()
  const anonymous = new Map(chats.filter((chat) => chat.leadId === null).map((chat) => [chat.id, chat.publicId]))
  if (anonymous.size > 0) {
    const newest = db
      .select({ lastId: max(webChatMessages.id).as('last_id') })
      .from(webChatMessages)
      .where(inArray(webChatMessages.chatId, [...anonymous.keys()]))
      .groupBy(webChatMessages.chatId)
      .as('newest')
    const rows = await db
      .select({ chatId: webChatMessages.chatId, direction: webChatMessages.direction, body: webChatMessages.body })
      .from(newest)
      .innerJoin(webChatMessages, eq(webChatMessages.id, newest.lastId))
    for (const row of rows) out.set(anonymous.get(row.chatId)!, row)
  }
  const joined = chats.filter((chat) => chat.leadId !== null)
  if (joined.length > 0) {
    // The visitor's side of a chat message is the chat's public id, whichever way it went.
    const visitor = sql<string>`case when ${leadMessages.direction} = 'in' then ${leadMessages.fromAddr} else ${leadMessages.toAddr} end`
    const newest = db
      .select({ lastId: max(leadMessages.id).as('last_id') })
      .from(leadMessages)
      .where(
        and(
          inArray(leadMessages.leadId, [...new Set(joined.map((chat) => chat.leadId!))]),
          eq(leadMessages.channel, WEBCHAT),
          notInArray(leadMessages.status, [...UNSENT]),
        ),
      )
      .groupBy(visitor)
      .as('newest')
    const rows = await db
      .select({ publicId: visitor, direction: leadMessages.direction, body: leadMessages.bodyText })
      .from(newest)
      .innerJoin(leadMessages, eq(leadMessages.id, newest.lastId))
    for (const row of rows) out.set(row.publicId, row)
  }
  return out
}

/**
 * Open conversations, newest activity first: leads whose latest message came
 * in and has no answer, and open website chats. A lead waiting in an open chat
 * shows as the chat; one waiting on another channel shows as itself.
 */
export async function listDesk(ctx: PhiloTenantContext, now: Date = new Date()): Promise<DeskItem[]> {
  const db = ctx.db
  const claims = await activeClaims(db, now)
  const items: DeskItem[] = []

  const chats = await db
    .select({
      id: webChats.id,
      leadId: webChats.leadId,
      publicId: webChats.publicId,
      lastAt: webChats.lastAt,
      name: leads.name,
    })
    .from(webChats)
    .leftJoin(leads, eq(leads.id, webChats.leadId))
    .where(eq(webChats.status, 'open'))
    .orderBy(desc(webChats.lastAt), desc(webChats.id))
    .limit(DESK_LIMIT)
  const said = await lastWords(db, chats)
  const chatLeads = new Set<number>()
  for (const chat of chats) {
    const last = said.get(chat.publicId)
    if (last === undefined) continue
    if (chat.leadId !== null) chatLeads.add(chat.leadId)
    items.push({
      key: `chat:${chat.id}`,
      kind: 'chat',
      leadId: chat.leadId,
      chatId: chat.id,
      name: chat.name ?? null,
      channel: WEBCHAT,
      lastAt: chat.lastAt.toISOString(),
      waiting: last.direction === 'in',
      preview: preview(last.body),
      claim: claims.get(`chat:${chat.id}`) ?? null,
    })
  }

  // Each lead's newest message; the lead is waiting when that message came in.
  const newest = db
    .select({ leadId: leadMessages.leadId, lastId: max(leadMessages.id).as('last_id') })
    .from(leadMessages)
    .where(notInArray(leadMessages.status, [...UNSENT]))
    .groupBy(leadMessages.leadId)
    .as('newest')
  const waiting = await db
    .select({
      leadId: leads.id,
      name: leads.name,
      channel: leadMessages.channel,
      body: leadMessages.bodyText,
      at: leadMessages.createdAt,
    })
    .from(newest)
    .innerJoin(leadMessages, eq(leadMessages.id, newest.lastId))
    .innerJoin(leads, eq(leads.id, newest.leadId))
    .where(and(eq(leadMessages.direction, 'in'), eq(leads.isSpam, false)))
    .orderBy(desc(leadMessages.id))
    .limit(DESK_LIMIT)
  for (const row of waiting) {
    if (row.channel === WEBCHAT && chatLeads.has(row.leadId)) continue
    items.push({
      key: `lead:${row.leadId}`,
      kind: 'lead',
      leadId: row.leadId,
      chatId: null,
      name: row.name,
      channel: row.channel,
      lastAt: row.at.toISOString(),
      waiting: true,
      preview: preview(row.body),
      claim: claims.get(`lead:${row.leadId}`) ?? null,
    })
  }
  return items.toSorted((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, DESK_LIMIT)
}

function targetWhere(target: DeskTarget) {
  return target.kind === 'lead' ? eq(conversationClaims.leadId, target.id) : eq(conversationClaims.chatId, target.id)
}

async function targetExists(db: Db, target: DeskTarget): Promise<boolean> {
  if (target.kind === 'lead') return (await findLead(db, target.id)) !== undefined
  const [chat] = await db.select({ id: webChats.id }).from(webChats).where(eq(webChats.id, target.id)).limit(1)
  return chat !== undefined
}

/** Takes the conversation for this person, replacing any claim on it. */
export async function claimConversation(
  ctx: PhiloTenantContext,
  target: DeskTarget,
  userId: number,
  now: Date = new Date(),
): Promise<Result<DeskClaim, 'not_found'>> {
  if (!(await targetExists(ctx.db, target))) return err('not_found')
  await ctx.db.delete(conversationClaims).where(targetWhere(target))
  await ctx.db.insert(conversationClaims).values({
    leadId: target.kind === 'lead' ? target.id : null,
    chatId: target.kind === 'chat' ? target.id : null,
    userId,
    claimedAt: now,
    lastAt: now,
  })
  const [user] = await ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId))
  return ok({ userId, name: user?.name ?? user?.email ?? '', at: now.toISOString() })
}

/** Lets go of a conversation. Anyone may release a claim: a claim stops nobody. */
export async function releaseConversation(db: Executor, target: DeskTarget): Promise<void> {
  await db.delete(conversationClaims).where(targetWhere(target))
}

/** A message from the claimant keeps the claim alive. */
export async function touchClaim(
  db: Executor,
  target: DeskTarget,
  userId: number,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(conversationClaims)
    .set({ lastAt: now })
    .where(and(targetWhere(target), eq(conversationClaims.userId, userId)))
}

/** The claim on a conversation, if it is still live. */
export async function claimOf(db: Db, target: DeskTarget, now: Date = new Date()): Promise<DeskClaim | null> {
  return (await activeClaims(db, now, targetWhere(target))).get(`${target.kind}:${target.id}`) ?? null
}

// Saved replies.

export const MAX_REPLY_TITLE = 80
export const MAX_REPLY_BODY = 4_000
const MAX_SAVED_REPLIES = 200

export interface SavedReply {
  id: number
  title: string
  body: string
  updatedAt: string
}

export type SavedReplyError = 'invalid_title' | 'invalid_body' | 'too_many' | 'not_found'

function toReply(row: typeof savedReplies.$inferSelect): SavedReply {
  return { id: row.id, title: row.title, body: row.body, updatedAt: row.updatedAt.toISOString() }
}

export async function listSavedReplies(db: Db): Promise<SavedReply[]> {
  const rows = await db.select().from(savedReplies).orderBy(savedReplies.title, savedReplies.id)
  return rows.map(toReply)
}

function readReply(input: { title?: unknown; body?: unknown }, partial: boolean) {
  const out: { title?: string; body?: string } = {}
  if (input.title !== undefined || !partial) {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (title === '' || title.length > MAX_REPLY_TITLE) return err('invalid_title' as const)
    out.title = title
  }
  if (input.body !== undefined || !partial) {
    const body = typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim() : ''
    if (body === '' || body.length > MAX_REPLY_BODY) return err('invalid_body' as const)
    out.body = body
  }
  return ok(out)
}

export async function createSavedReply(
  db: Db,
  input: { title?: unknown; body?: unknown },
  now: Date = new Date(),
): Promise<Result<SavedReply, SavedReplyError>> {
  const read = readReply(input, false)
  if (!read.ok) return read
  const [{ count } = { count: 0 }] = await db.select({ count: sql<number>`count(*)` }).from(savedReplies)
  if (Number(count) >= MAX_SAVED_REPLIES) return err('too_many')
  const [row] = await db
    .insert(savedReplies)
    .values({ title: read.value.title!, body: read.value.body!, createdAt: now, updatedAt: now })
    .returning()
  return ok(toReply(row!))
}

export async function updateSavedReply(
  db: Db,
  id: number,
  input: { title?: unknown; body?: unknown },
  now: Date = new Date(),
): Promise<Result<SavedReply, SavedReplyError>> {
  const read = readReply(input, true)
  if (!read.ok) return read
  const [row] = await db
    .update(savedReplies)
    .set({ ...read.value, updatedAt: now })
    .where(eq(savedReplies.id, id))
    .returning()
  return row === undefined ? err('not_found') : ok(toReply(row))
}

export async function deleteSavedReply(db: Db, id: number): Promise<boolean> {
  const gone = await db.delete(savedReplies).where(eq(savedReplies.id, id)).returning({ id: savedReplies.id })
  return gone.length > 0
}

/**
 * A saved reply filled in for one conversation, as a stage email would be. An
 * anonymous chat has no lead: its name reads "there" ("Hi there"), and the
 * other details come out empty.
 */
export async function renderSavedReply(
  ctx: PhiloTenantContext,
  id: number,
  leadId: number | null,
): Promise<Result<string, 'not_found' | 'render_failed'>> {
  const [reply] = await ctx.db.select().from(savedReplies).where(eq(savedReplies.id, id))
  if (reply === undefined) return err('not_found')
  let lead
  if (leadId !== null) {
    lead = await findLead(ctx.db, leadId)
    if (lead === undefined) return err('not_found')
  } else {
    lead = {
      id: 0,
      name: 'there',
      email: null,
      phone: null,
      source: null,
      fields: {},
      funnelId: (await defaultFunnelId(ctx.db)) ?? 0,
    }
  }
  const rendered = await renderStep(ctx, lead, { subject: '', body: reply.body }, leadId !== null)
  return rendered.ok ? ok(rendered.body) : err('render_failed')
}
