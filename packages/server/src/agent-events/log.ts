/*
 * The log agents read events from — ADR-0042. The change feed is in memory
 * and forgets; an agent polls, drops off and comes back with a cursor, so
 * what it may ask for is stored for a week.
 */

import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { perTenant } from '../db/dialect.ts'
import { agentEvents, leadEvents, leads, settings, stages } from '../db/schema.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { ChangeEvent } from '../events/feed.ts'
import { parseJsonObject } from '../json-object.ts'
import { CREATED_VIA_IMPORT } from '../leads/service.ts'
import { localClock, readDigestHour, readTimezone } from '../settings/zone.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { QUIET_DAYS, type AgentEventFilter, type AgentEventName } from './catalog.ts'

/** How long an event can still be asked for. */
export const AGENT_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_AGENT_EVENT_PAGE = 100
/** Rows looked at per read, matching or not, so a narrow filter cannot walk a week in one request. */
const SCAN = 500
const DAY_MS = 24 * 60 * 60 * 1000

export interface AgentEventInput {
  name: AgentEventName
  leadId: number
  funnelId: number
  actor: string
  data?: Record<string, unknown>
}

export interface AgentEvent {
  eventId: string
  name: AgentEventName
  occurredAt: string
  /** `leadId` and `funnelId`, and what the event name adds. */
  data: Record<string, unknown>
  /** Where a reader that has handled this event resumes. */
  cursor: number
}

export interface AgentEventPage {
  events: AgentEvent[]
  /** Where the next read resumes. */
  cursor: number
  /** Events since the cursor given are no longer held. */
  truncated: boolean
  hasMore: boolean
}

interface LogState {
  /** The tail of this tenant's writes. One at a time, so ids are in the order things happened. */
  writing: Promise<unknown>
  readonly listeners: Set<() => void>
}

const stateOf = perTenantState<LogState>(() => ({ writing: Promise.resolve(), listeners: new Set() }))

/** Called after events are stored. Returns the unsubscribe. */
export function onAgentEvents(ctx: PhiloTenantContext, listener: () => void): () => void {
  const { listeners } = stateOf(ctx)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Runs `write` after every write before it; tells listeners when it stored anything. */
async function write(ctx: PhiloTenantContext, work: () => Promise<number>): Promise<void> {
  const state = stateOf(ctx)
  const run = state.writing.then(work)
  state.writing = run.catch(() => {})
  if ((await run) > 0) for (const listener of state.listeners) listener()
}

async function insert(db: Executor, events: readonly AgentEventInput[], at: Date): Promise<number> {
  // Well under SQLite's bound on variables in one statement.
  for (let i = 0; i < events.length; i += 200) {
    await db.insert(agentEvents).values(
      events.slice(i, i + 200).map((event) => ({
        eventId: randomUUID(),
        name: event.name,
        leadId: event.leadId,
        funnelId: event.funnelId,
        actor: event.actor,
        data: JSON.stringify(event.data ?? {}),
        occurredAt: at,
      })),
    )
  }
  return events.length
}

/** Never throws: what happened is committed already, and an agent not hearing of it is not its caller's failure. */
export async function recordAgentEvent(ctx: PhiloTenantContext, event: AgentEventInput, at = new Date()): Promise<void> {
  try {
    await write(ctx, () => transaction(ctx, (tx) => insert(tx, [event], at)))
  } catch (error: unknown) {
    notStored(event, error)
  }
}

function notStored(event: AgentEventInput, error: unknown): void {
  console.error(`agent events: could not store ${event.name} for lead ${event.leadId}`, error)
}

/** The changes agents can subscribe to; every other change is not an agent event. */
function fromChange(event: ChangeEvent): AgentEventInput | undefined {
  const { lead, leadId, from, message } = event.data
  const base = { funnelId: event.funnelId, actor: event.actor }
  if (event.type === 'lead.created' && lead !== undefined) {
    return { ...base, name: 'lead.created', leadId: lead.id, data: { stageId: lead.stageId } }
  }
  if (event.type === 'lead.stage_changed' && lead !== undefined) {
    return {
      ...base,
      name: 'lead.stage_changed',
      leadId: lead.id,
      data: { stageId: lead.stageId, ...(from && { fromStageId: from.id, fromFunnelId: from.funnelId }) },
    }
  }
  // Imported mail is history filed later, not something that just arrived.
  if (event.type === 'lead.message' && leadId !== undefined && message?.direction === 'in' && message.kind !== 'imported') {
    return { ...base, name: 'lead.message_received', leadId, data: { messageId: message.id, auto: message.auto } }
  }
  return undefined
}

/** Stores the changes agents can subscribe to as they are published. Returns the stop. */
export function startAgentEventLog(ctx: PhiloTenantContext): () => void {
  return ctx.feed.listen((change) => {
    const event = fromChange(change)
    if (event === undefined) return
    void write(ctx, async () => {
      if (event.name === 'lead.created' && (await wasImported(ctx.db, event.leadId))) return 0
      return await transaction(ctx, (tx) => insert(tx, [event], new Date(change.occurredAt)))
    }).catch((error: unknown) => notStored(event, error))
  })
}

/** A lead from a spreadsheet did not just arrive, and a file of them would wake an agent once a row. */
async function wasImported(db: Executor, leadId: number): Promise<boolean> {
  const [created] = await db
    .select({ payload: leadEvents.payload })
    .from(leadEvents)
    .where(and(eq(leadEvents.leadId, leadId), eq(leadEvents.type, 'created')))
    .limit(1)
  return created !== undefined && parseJsonObject(created.payload)['via'] === CREATED_VIA_IMPORT
}

/** The id of the newest row, or 0. The newest is never pruned, so this never goes back. */
async function headOf(db: Executor): Promise<number> {
  const [row] = await db.select({ id: agentEvents.id }).from(agentEvents).orderBy(desc(agentEvents.id)).limit(1)
  return row?.id ?? 0
}

/**
 * Whether events after `position` may be gone. A cursor is the id of a row
 * its reader was given, so a row still there means nothing after it was
 * pruned. Zero is an empty log's.
 */
async function isLost(db: Executor, position: number): Promise<boolean> {
  if (position === 0) return false
  return (await db.select({ id: agentEvents.id }).from(agentEvents).where(eq(agentEvents.id, position)).limit(1)).length === 0
}

/** Where a new subscription starts: its cursor, or now, and nothing from before `notBefore`. */
export async function startingPosition(
  db: Executor,
  cursor: number | undefined,
  notBefore: Date | undefined,
): Promise<{ position: number; truncated: boolean }> {
  const head = await headOf(db)
  if (cursor === undefined) return { position: head, truncated: false }
  if (cursor > head) return { position: head, truncated: true }
  let floor = 0
  if (notBefore !== undefined) {
    const older = lt(agentEvents.occurredAt, notBefore)
    const [last] = await db.select({ id: agentEvents.id }).from(agentEvents).where(older).orderBy(desc(agentEvents.id)).limit(1)
    floor = last?.id ?? 0
  }
  return { position: Math.max(cursor, floor), truncated: floor > cursor || (await isLost(db, cursor)) }
}

function matches(
  row: typeof agentEvents.$inferSelect,
  data: Record<string, unknown>,
  filter: AgentEventFilter,
  reader: string,
): boolean {
  if (!filter.includeOwn && row.actor === reader) return false
  // A lead moved out of the funnel counts, as it does for a webhook.
  if (filter.funnelId !== undefined && row.funnelId !== filter.funnelId && data['fromFunnelId'] !== filter.funnelId) return false
  if (filter.stageId !== undefined && data['stageId'] !== filter.stageId) return false
  if (row.name === 'lead.message_received' && !filter.includeAuto && data['auto'] === true) return false
  if (row.name === 'lead.went_quiet' && data['days'] !== filter.days) return false
  return true
}

/**
 * The events of one name after `after`, oldest first; undefined starts from
 * now and answers only the cursor. A lead deleted or quarantined since is left
 * out: an event must not outlive what it is about.
 */
export async function readAgentEvents(
  ctx: PhiloTenantContext,
  query: {
    name: AgentEventName
    filter: AgentEventFilter
    /** The credential reading, whose own changes are left out unless asked for. */
    reader: string
    after?: number | undefined
    limit?: number | undefined
  },
): Promise<AgentEventPage> {
  const { db } = ctx
  // Before the rows: one stored in between is then read now or next time, never skipped.
  const head = await headOf(db)
  if (query.after === undefined) return { events: [], cursor: head, truncated: false, hasMore: false }

  // A cursor past the end is from before a backup was restored.
  const ahead = query.after > head
  const truncated = ahead || (await isLost(db, query.after))
  const after = ahead ? head : query.after
  const limit = Math.min(query.limit ?? MAX_AGENT_EVENT_PAGE, MAX_AGENT_EVENT_PAGE)
  const rows = await db
    .select()
    .from(agentEvents)
    .where(and(eq(agentEvents.name, query.name), gt(agentEvents.id, after)))
    .orderBy(asc(agentEvents.id))
    .limit(SCAN)
  const leadIds = [...new Set(rows.map((row) => row.leadId))]
  const present = new Set(
    leadIds.length === 0
      ? []
      : (await db.select({ id: leads.id }).from(leads).where(and(inArray(leads.id, leadIds), eq(leads.isSpam, false)))).map((row) => row.id),
  )

  const events: AgentEvent[] = []
  for (const row of rows) {
    const data = parseJsonObject(row.data)
    if (!present.has(row.leadId) || !matches(row, data, query.filter, query.reader)) continue
    if (events.length === limit) return { events, cursor: events.at(-1)!.cursor, truncated, hasMore: true }
    events.push({
      eventId: `evt_${row.eventId}`,
      name: query.name,
      occurredAt: row.occurredAt.toISOString(),
      data: { leadId: row.leadId, funnelId: row.funnelId, ...data },
      cursor: row.id,
    })
  }
  const last = rows.at(-1)?.id ?? 0
  const hasMore = rows.length === SCAN
  return { events, cursor: hasMore ? last : Math.max(head, last), truncated, hasMore }
}

/** Whether the lead behind an event may still be spoken of. */
export async function leadIsPresent(ctx: PhiloTenantContext, leadId: number): Promise<boolean> {
  const rows = await ctx.db.select({ id: leads.id }).from(leads).where(and(eq(leads.id, leadId), eq(leads.isSpam, false))).limit(1)
  return rows.length > 0
}

const CLOCK_KEY = 'agent_events.clock'

/**
 * The two events nobody causes: a next step coming due and a lead going
 * quiet. Each pass covers the time since the last one, kept in the same
 * transaction as the events, so a restart neither repeats nor drops any. The
 * first pass only starts the clock: what was already due is not news.
 */
export async function recordTimedEvents(ctx: PhiloTenantContext, now = new Date()): Promise<void> {
  const { db } = ctx
  const local = localClock(await readTimezone(db), now).now
  // A day has no time of its own, so it comes due when the day's digest does — ADR-0017.
  const dayTime = `T${String(await readDigestHour(db)).padStart(2, '0')}:00`
  await write(ctx, () =>
    transaction(ctx, async (tx) => {
      const [stored] = await tx.select({ value: settings.value }).from(settings).where(eq(settings.key, CLOCK_KEY)).limit(1)
      const last = parseJsonObject(stored?.value ?? '')
      const value = JSON.stringify({ at: now.getTime(), local })
      await tx
        .insert(settings)
        .values({ key: CLOCK_KEY, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
      const { at, local: lastLocal } = last
      if (typeof at !== 'number' || typeof lastLocal !== 'string') return 0
      const since = Math.max(at, now.getTime() - AGENT_EVENT_RETENTION_MS)

      const found: AgentEventInput[] = []
      const due = sql`CASE WHEN length(${leads.nextStepAt}) = 10 THEN ${leads.nextStepAt} || ${dayTime} ELSE ${leads.nextStepAt} END`
      const steps = await tx
        .select({ leadId: leads.id, funnelId: stages.pipelineId, dueAt: leads.nextStepAt })
        .from(leads)
        .innerJoin(stages, eq(stages.id, leads.currentStageId))
        .where(and(eq(leads.isSpam, false), isNotNull(leads.nextStepAt), sql`${due} > ${lastLocal}`, sql`${due} <= ${local}`))
      for (const { leadId, funnelId, dueAt } of steps) {
        found.push({ name: 'lead.follow_up_due', leadId, funnelId, actor: 'system', data: { dueAt } })
      }

      for (const days of QUIET_DAYS) {
        const until = new Date(now.getTime() - days * DAY_MS)
        const from = new Date(since - days * DAY_MS)
        // Silent since `until` at the latest, and not already so at the last pass.
        const quiet = await tx
          .select({ leadId: leads.id, funnelId: stages.pipelineId })
          .from(leads)
          .innerJoin(stages, eq(stages.id, leads.currentStageId))
          .where(
            and(
              eq(leads.isSpam, false),
              eq(stages.isTerminal, false),
              lte(leads.stageEnteredAt, until),
              or(isNull(leads.lastContactAt), lte(leads.lastContactAt, until)),
              or(isNull(leads.lastReplyAt), lte(leads.lastReplyAt, until)),
              or(gt(leads.stageEnteredAt, from), gt(leads.lastContactAt, from), gt(leads.lastReplyAt, from)),
            ),
          )
        for (const { leadId, funnelId } of quiet) {
          found.push({ name: 'lead.went_quiet', leadId, funnelId, actor: 'system', data: { days } })
        }
      }
      return insert(tx, found, now)
    }),
  )
}

/** Drops events past their week, but never the newest: its id is where a reader starting now begins. */
export async function pruneAgentEvents(ctx: PhiloTenantContext, now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - AGENT_EVENT_RETENTION_MS)
  await ctx.db.delete(agentEvents).where(and(lt(agentEvents.occurredAt, cutoff), lt(agentEvents.id, await headOf(ctx.db))))
}
