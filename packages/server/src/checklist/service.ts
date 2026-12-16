import { and, asc, eq, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { funnelChecklistItems, leads, pipelines, stages } from '../db/schema.ts'
import { FIELD_KEY_PATTERN, MAX_FIELD_TEXT_LENGTH } from '../fields/service.ts'
import { err, errRules, ok, type Result } from '../result.ts'
import { rulesNamingItem } from '../rules/naming.ts'

// Screening checklists a funnel defines — ADR-0014. Items are funnel
// configuration (admins); results live on the lead in `checklist`, written by
// any user's credential through updateLead. A working aid for sorting
// candidates, not a compliance record: no sign-off, no lock, always editable.

/** At most this many items on one funnel's checklist. */
export const MAX_CHECKLIST_ITEMS = 100
/** A question, and an answer. The same bound as a field's text. */
export const MAX_CHECKLIST_TEXT_LENGTH = MAX_FIELD_TEXT_LENGTH
/** Ceiling on a lead's `checklist`, serialized: every item answered in full, and stale results on top. */
export const MAX_CHECKLIST_BYTES = 512_000

/** One item's result on a lead. `unknown` is "looked at, not settled". */
export const CHECKLIST_RESULTS = ['pass', 'flag', 'unknown'] as const
export type ChecklistResult = (typeof CHECKLIST_RESULTS)[number]

/**
 * The derived overall result: `flag` if any current item is flagged, `pass` if
 * every current item passed, `pending` otherwise, and `none` for a funnel with
 * no items — nothing was checked, so it must not read as passed.
 */
export const CHECKLIST_STATUSES = ['pass', 'flag', 'pending', 'none'] as const
export type ChecklistStatus = (typeof CHECKLIST_STATUSES)[number]

export type ChecklistError =
  | 'funnel_not_found'
  | 'item_not_found'
  | 'invalid_key'
  | 'key_taken'
  | 'invalid_question'
  | 'item_fixed'
  | 'too_many_items'
  | 'invalid_order'
  | 'checklist_item_in_use'

export interface ChecklistItem {
  id: number
  funnelId: number
  /** Fixed once created. What `checklist`, filters and the timeline use. */
  key: string
  question: string
  position: number
  createdAt: string
}

/** One item's result as stored on the lead. `by` is the actor, in the timeline's words. */
export interface ChecklistEntry {
  result: ChecklistResult
  answer: string | null
  at: string
  by: string
}

function toItem(row: typeof funnelChecklistItems.$inferSelect): ChecklistItem {
  return {
    id: row.id,
    funnelId: row.pipelineId,
    key: row.key,
    question: row.question,
    position: row.position,
    createdAt: row.createdAt.toISOString(),
  }
}

/** A funnel's items in their order. Empty for a funnel with none, or that does not exist. */
export function checklistOf(db: Pick<Db, 'select'>, funnelId: number): ChecklistItem[] {
  return db
    .select()
    .from(funnelChecklistItems)
    .where(eq(funnelChecklistItems.pipelineId, funnelId))
    .orderBy(asc(funnelChecklistItems.position), asc(funnelChecklistItems.id))
    .all()
    .map(toItem)
}

async function funnelExists(db: Executor, funnelId: number): Promise<boolean> {
  return (await db.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, funnelId)).limit(1)).length > 0
}

/** Still synchronous inside: checklistOf is shared with leads and rules, which convert later. */
export async function listChecklistItems(
  ctx: PhiloTenantContext,
  funnelId: number,
): Promise<Result<ChecklistItem[], ChecklistError>> {
  return (await funnelExists(ctx.db, funnelId)) ? ok(checklistOf(ctx.db, funnelId)) : err('funnel_not_found')
}

function question(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || trimmed.length > MAX_CHECKLIST_TEXT_LENGTH ? undefined : trimmed
}

async function findItem(db: Executor, funnelId: number, itemId: number): Promise<ChecklistItem | undefined> {
  const [row] = await db
    .select()
    .from(funnelChecklistItems)
    .where(and(eq(funnelChecklistItems.id, itemId), eq(funnelChecklistItems.pipelineId, funnelId)))
    .limit(1)
  return row === undefined ? undefined : toItem(row)
}

/**
 * Appended at the end. Philo seeds no items and ships no question sets: every
 * question is the operator's. Adding one turns the funnel's passed leads to
 * pending, which is true — they have not been checked against it.
 */
export async function createChecklistItem(
  ctx: PhiloTenantContext,
  funnelId: number,
  input: { key?: unknown; question?: unknown },
): Promise<Result<ChecklistItem, ChecklistError>> {
  const { db } = ctx
  if (typeof input.key !== 'string' || !FIELD_KEY_PATTERN.test(input.key)) return err('invalid_key')
  const key = input.key
  const text = question(input.question)
  if (text === undefined) return err('invalid_question')
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')

  const outcome = await transaction(ctx, async (tx) => {
    const existing = await tx
      .select({ key: funnelChecklistItems.key, position: funnelChecklistItems.position })
      .from(funnelChecklistItems)
      .where(eq(funnelChecklistItems.pipelineId, funnelId))
    if (existing.length >= MAX_CHECKLIST_ITEMS) return 'too_many_items' as const
    if (existing.some((item) => item.key === key)) return 'key_taken' as const
    const position = existing.reduce((next, item) => Math.max(next, item.position + 1), 0)
    const [row] = await tx
      .insert(funnelChecklistItems)
      .values({ pipelineId: funnelId, key, question: text, position })
      .returning({ id: funnelChecklistItems.id })
    return row!.id
  })
  if (typeof outcome === 'string') return err(outcome)
  return ok((await findItem(db, funnelId, outcome))!)
}

/** The question only. `key` is fixed; naming it unchanged is allowed, so a client may send the whole record. */
export async function updateChecklistItem(
  ctx: PhiloTenantContext,
  funnelId: number,
  itemId: number,
  patch: { key?: unknown; question?: unknown },
): Promise<Result<ChecklistItem, ChecklistError>> {
  const { db } = ctx
  const current = await findItem(db, funnelId, itemId)
  if (current === undefined) return err('item_not_found')
  if (patch.key !== undefined && patch.key !== current.key) return err('item_fixed')
  if (patch.question !== undefined) {
    const text = question(patch.question)
    if (text === undefined) return err('invalid_question')
    await db.update(funnelChecklistItems).set({ question: text }).where(eq(funnelChecklistItems.id, itemId))
  }
  return ok((await findItem(db, funnelId, itemId))!)
}

/**
 * Deletes the item and nothing anyone recorded: results under its key stay on
 * the leads and are shown apart, as undefined field values are. An item added
 * later under the same key picks them up again, as a field re-added under its
 * old key finds its values: the key is the identity, not the question.
 */
export async function deleteChecklistItem(
  ctx: PhiloTenantContext,
  funnelId: number,
  itemId: number,
): Promise<Result<ChecklistItem[], ChecklistError>> {
  const { db } = ctx
  const item = await findItem(db, funnelId, itemId)
  if (item === undefined) return err('item_not_found')
  // A rule is never left testing an item that is gone — ADR-0016.
  const naming = await rulesNamingItem(db, funnelId, item.key)
  if (naming.length > 0) return errRules('checklist_item_in_use', naming)
  await db.delete(funnelChecklistItems).where(eq(funnelChecklistItems.id, itemId))
  return ok(checklistOf(db, funnelId))
}

/** The whole funnel's items in their new order. */
export async function reorderChecklistItems(
  ctx: PhiloTenantContext,
  funnelId: number,
  itemIds: unknown,
): Promise<Result<ChecklistItem[], ChecklistError>> {
  const { db } = ctx
  if (!Array.isArray(itemIds)) return err('invalid_order')
  const order: unknown[] = itemIds
  if (!order.every((id) => Number.isSafeInteger(id) && (id as number) > 0)) return err('invalid_order')
  if (new Set(order).size !== order.length) return err('invalid_order')
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')

  const applied = await transaction(ctx, async (tx) => {
    const existing = await tx
      .select({ id: funnelChecklistItems.id })
      .from(funnelChecklistItems)
      .where(eq(funnelChecklistItems.pipelineId, funnelId))
    if (existing.length !== order.length) return false
    const known = new Set(existing.map((item) => item.id))
    if (!order.every((id) => known.has(id as number))) return false
    for (const [position, id] of order.entries()) {
      await tx.update(funnelChecklistItems).set({ position }).where(eq(funnelChecklistItems.id, id as number))
    }
    return true
  })
  return applied ? ok(checklistOf(db, funnelId)) : err('invalid_order')
}

// ---------------------------------------------------------------------------
// Results

/** A lead's stored checklist, keeping only entries of the right shape. */
export function parseChecklist(raw: string): Record<string, ChecklistEntry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const entries = new Map<string, ChecklistEntry>()
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'object' || value === null) continue
    const entry = value as Partial<ChecklistEntry>
    if (!(CHECKLIST_RESULTS as readonly unknown[]).includes(entry.result)) continue
    entries.set(key, {
      result: entry.result!,
      answer: typeof entry.answer === 'string' ? entry.answer : null,
      at: typeof entry.at === 'string' ? entry.at : '',
      by: typeof entry.by === 'string' ? entry.by : '',
    })
  }
  return Object.fromEntries(entries)
}

/** One item in a patch: a result to set, or `null` to remove the item's result. */
export type ChecklistPatchEntry = { result: ChecklistResult; answer: string | null | undefined } | null

/**
 * A `checklist` patch: key → `{ result, answer? }` or `null`. An `answer`
 * left out keeps the one stored; `null` clears it. Undefined for a malformed
 * patch; the key of a bad entry is returned so the caller can name it.
 */
export function checklistPatch(raw: unknown): Map<string, ChecklistPatchEntry> | { badKey: string } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const patch = new Map<string, ChecklistPatchEntry>()
  for (const [key, value] of Object.entries(raw)) {
    if (!FIELD_KEY_PATTERN.test(key)) return { badKey: key }
    if (value === null) {
      patch.set(key, null)
      continue
    }
    if (typeof value !== 'object' || Array.isArray(value)) return { badKey: key }
    const { result, answer } = value as { result?: unknown; answer?: unknown }
    if (!(CHECKLIST_RESULTS as readonly unknown[]).includes(result)) return { badKey: key }
    if (answer !== undefined && answer !== null && (typeof answer !== 'string' || answer.length > MAX_CHECKLIST_TEXT_LENGTH)) {
      return { badKey: key }
    }
    const trimmed = typeof answer === 'string' ? answer.trim() || null : answer
    patch.set(key, { result: result as ChecklistResult, answer: trimmed as string | null | undefined })
  }
  return patch
}

/** One change, as the timeline records it: the key and the result before and after. Never the answer. */
export interface ChecklistChange {
  key: string
  from: ChecklistResult | null
  to: ChecklistResult | null
}

/**
 * Applies a patch against the funnel's items. A result can be set only for an
 * item the funnel has; a stale one (a deleted item, another funnel's) can only
 * be removed. Built through a Map, so a `__proto__` key stays data.
 */
export function mergeChecklist(
  current: Record<string, ChecklistEntry>,
  patch: Map<string, ChecklistPatchEntry>,
  items: readonly ChecklistItem[],
  actor: string,
  at: Date,
): { ok: true; checklist: Record<string, ChecklistEntry>; changes: ChecklistChange[] } | { ok: false; key: string } {
  const merged = new Map(Object.entries(current))
  const changes: ChecklistChange[] = []
  for (const [key, entry] of patch) {
    const before = merged.get(key)
    if (entry === null) {
      if (before !== undefined) {
        merged.delete(key)
        changes.push({ key, from: before.result, to: null })
      }
      continue
    }
    if (!items.some((item) => item.key === key)) return { ok: false, key }
    const answer = entry.answer === undefined ? (before?.answer ?? null) : entry.answer
    if (before !== undefined && before.result === entry.result && before.answer === answer) continue
    merged.set(key, { result: entry.result, answer, at: at.toISOString(), by: actor })
    changes.push({ key, from: before?.result ?? null, to: entry.result })
  }
  return { ok: true, checklist: Object.fromEntries(merged), changes: changes.toSorted((a, b) => a.key.localeCompare(b.key)) }
}

/** The funnel a lead is in, by its current stage — usable where `stages` is not joined. */
const LEAD_FUNNEL = sql`(SELECT ${stages.pipelineId} FROM ${stages} WHERE ${stages.id} = ${leads.currentStageId})`

/** `checklist -> '$.<item key>.result'`. Item keys are slugs (FIELD_KEY_PATTERN), so the path needs no escaping. */
const ITEM_RESULT = sql`json_extract(${leads.checklist}, '$.' || ${funnelChecklistItems.key} || '.result')`

function itemsWhere(extra?: SQL): SQL {
  return sql`SELECT 1 FROM ${funnelChecklistItems} WHERE ${funnelChecklistItems.pipelineId} = ${LEAD_FUNNEL}${
    extra === undefined ? sql`` : sql` AND ${extra}`
  }`
}

/**
 * The derived overall result as SQL, so the list, the record and the
 * `checklist=` filter all compute it the one way, from the funnel's current
 * items — ADR-0014: derived, never stored.
 */
export const CHECKLIST_STATUS_SQL = sql<ChecklistStatus>`CASE
  WHEN NOT EXISTS (${itemsWhere()}) THEN 'none'
  WHEN EXISTS (${itemsWhere(sql`${ITEM_RESULT} = 'flag'`)}) THEN 'flag'
  WHEN NOT EXISTS (${itemsWhere(sql`coalesce(${ITEM_RESULT}, '') <> 'pass'`)}) THEN 'pass'
  ELSE 'pending' END`

/** `check.<key>=pass|flag|unknown`; `unknown` also matches an item with no result yet. */
export function itemResultCondition(key: string, result: ChecklistResult): SQL {
  const path = sql`json_extract(${leads.checklist}, ${`$.${key}.result`})`
  return result === 'unknown' ? sql`coalesce(${path}, 'unknown') NOT IN ('pass', 'flag')` : sql`${path} = ${result}`
}
