import { enterStageInTx } from '../sequences/runs.ts'
import { phoneKey } from './phone-key.ts'
import { kickBlobDeletions } from '../blobs/upkeep.ts'
import { deleteUnmatchedFrom } from '../inbound/erasure.ts'
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { scrubAfterErasure, type Db } from '../db/index.ts'
import {
  asNumber,
  jsonArrayAtHasAnyString,
  jsonArrayLength,
  jsonBoolean,
  jsonBooleanIs,
  jsonIsNull,
  jsonNumber,
  jsonString,
  jsonText,
  leadSearchMatch,
} from '../db/dialect.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { leadAttachments, leadEvents, leads, pipelines, stages } from '../db/schema.ts'
import { resolveFunnelId } from '../funnels/service.ts'
import { parseAttribution, type Attribution } from '../intake/attribution.ts'
import { isWithinDepthLimit } from '../intake/payload.ts'
import { err, errKey, ok, type Result } from '../result.ts'
import {
  checkValue,
  fieldsOf,
  intakeFieldValues,
  parseFieldIssues,
  type FieldDefinition,
  type FieldValue,
} from '../fields/service.ts'
import {
  CHECKLIST_STATUS_SQL,
  checklistOf,
  checklistPatch,
  itemResultCondition,
  mergeChecklist,
  parseChecklist,
  MAX_CHECKLIST_BYTES,
  type ChecklistChange,
  type ChecklistEntry,
  type ChecklistResult,
  type ChecklistStatus,
} from '../checklist/service.ts'
import { localClock, readTimezone, type LocalClock } from '../settings/zone.ts'
import {
  nextStepCondition,
  parseNextStep,
  toNextStep,
  type NextStep,
  type NextStepFilter,
  type NextStepWrite,
} from './next-step.ts'

/** Leads per page when the caller does not say, and the ceiling on what it may ask for. */
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 200

/**
 * Longest search string accepted. Past it the search matches nothing rather
 * than being truncated: dropping the tail would quietly widen the result, and a
 * filter that widens itself is the one failure direction a list must not have.
 */
export const MAX_SEARCH_LENGTH = 256

export const MAX_NOTE_LENGTH = 5_000
/** RFC 5321's practical ceiling, matching auth/routes.ts. */
export const MAX_EMAIL_LENGTH = 254
export const MAX_CONTACT_FIELD_LENGTH = 200
export const MAX_DETAIL_KEY_LENGTH = 100
/**
 * Ceiling on a lead's whole `details` object, serialized. Each PATCH is already
 * bounded by the request-body limit; this bounds what repeated ones add up to.
 */
export const MAX_DETAILS_BYTES = 32_000

/**
 * How a note says the business reached the lead — ADR-0014. A note with one is
 * a contact and moves `lastContactAt`; a note without one is just a note.
 */
export const CONTACT_KINDS = ['call', 'email', 'text', 'meeting'] as const
export type ContactKind = (typeof CONTACT_KINDS)[number]

/**
 * How far ahead of the server's clock a `contactedAt` may be and still count as
 * "now": a phone whose clock runs a little fast should not be told its call has
 * not happened yet. Anything inside it is stored as the server's now.
 */
export const CONTACTED_AT_SKEW_MS = 60_000

/** The ceiling on an `inStageOver` / `noContactOver` filter, in hours: a year. */
export const MAX_TIMER_HOURS = 8_760

/** Every type the timeline holds — mirrors the `lead_events.type` enum. */
export const LEAD_EVENT_TYPES = leadEvents.type.enumValues
export type LeadEventType = (typeof LEAD_EVENT_TYPES)[number]

/**
 * Ceiling on a lead's `fieldValues`, serialized. Each value is bounded by its
 * definition and a funnel by MAX_FIELDS; this bounds stale extras on top.
 */
export const MAX_FIELD_VALUES_BYTES = 256_000

/** How the lead list may be ordered — ADR-0014, ADR-0017. `created` is the default. */
export const LEAD_SORTS = ['created', 'stageEntered', 'lastContact', 'lastReply', 'nextStep'] as const
export type LeadSort = (typeof LEAD_SORTS)[number]

/** The note the timeline records when a quarantined lead is promoted. */
export const NOT_SPAM_NOTE = 'Marked as not spam.'

/**
 * The `via` a lead's `created` event carries. Only intake's own means the lead
 * was *submitted*; every other one (`api`, `import`, `booking`) was entered
 * through `createLead`. `attemptNewLeadEmails` reads it to decide that no
 * new-lead email was ever owed, which memory could not answer across a restart.
 */
export const CREATED_VIA_API = 'api'
export const CREATED_VIA_INTAKE = 'intake'
export const CREATED_VIA_IMPORT = 'import'

export type LeadError =
  | 'not_found'
  | 'invalid_stage'
  | 'invalid_note'
  | 'invalid_contact_kind'
  | 'invalid_contacted_at'
  | 'invalid_contact'
  | 'invalid_source'
  | 'invalid_fields'
  | 'invalid_details'
  | 'invalid_field_values'
  | 'invalid_field_value'
  | 'invalid_checklist'
  | 'invalid_checklist_item'
  | 'invalid_next_step'
  | 'email_or_phone_required'
  | 'no_stage'
  | 'invalid_funnel'

export interface LeadRecord {
  id: number
  name: string | null
  email: string | null
  phone: string | null
  source: string | null
  formId: number | null
  /** The funnel the lead's current stage belongs to — ADR-0009. */
  funnelId: number
  stageId: number
  stageName: string
  isSpam: boolean
  /** The intake payload's non-reserved keys, parsed — see ADR-0003. */
  fields: Record<string, unknown>
  /** Added after intake by users and agents — ADR-0008. */
  details: Record<string, unknown>
  /**
   * Typed values, keyed by field key — ADR-0014. Read against the funnel's
   * definitions: a key it does not define, or a value that no longer fits (a
   * removed option), is kept and shown as an extra.
   */
  fieldValues: Record<string, unknown>
  /** Keys whose intake answer did not fit the field. Keys only, never the answer. */
  fieldIssues: string[]
  /** Where the lead came from, filled once at intake — ADR-0018. `{}` when nothing was captured. */
  attribution: Attribution
  /**
   * Screening results by item key — ADR-0014. Results for items the funnel no
   * longer has are kept, and shown apart.
   */
  checklist: Record<string, ChecklistEntry>
  /** Derived from the funnel's current items, never stored: see CHECKLIST_STATUSES. */
  checklistStatus: ChecklistStatus
  /** When the lead entered its current stage; time in stage is now minus this — ADR-0014. */
  stageEnteredAt: string
  /** The latest logged contact, or null if nobody has logged reaching the lead — ADR-0014. */
  lastContactAt: string | null
  /** The lead's latest reply by email, or null — ADR-0019. */
  lastReplyAt: string | null
  /**
   * What is promised to the lead next, or null — ADR-0017. `overdue` and `due`
   * are computed on read against the instance's time zone, so no client has to.
   */
  nextStep: NextStep | null
  createdAt: string
  updatedAt: string
}

export interface LeadEventRecord {
  id: number
  type: string
  payload: Record<string, unknown>
  actor: string
  createdAt: string
}

export interface LeadAttachmentRecord {
  id: number
  filename: string
  contentType: string
  size: number
  sha256: string
  actor: string
  createdAt: string
}

export interface LeadDetail extends LeadRecord {
  events: LeadEventRecord[]
  attachments: LeadAttachmentRecord[]
}

export interface LeadPage {
  leads: LeadRecord[]
  total: number
  limit: number
  offset: number
}

/** One page of a lead's timeline, newest first — ADR-0014. */
export interface LeadEventPage {
  events: LeadEventRecord[]
  total: number
  limit: number
  offset: number
}

export interface LeadEventQuery {
  /** Only these types; absent or empty is every type. */
  types?: readonly LeadEventType[] | undefined
  limit: number
  offset: number
}

export interface ListLeadsFilters {
  /** Absent lists every funnel's leads. */
  funnelId?: number | undefined
  stageId?: number | undefined
  formId?: number | undefined
  /** Spam is quarantined, so the default list is the non-spam one. */
  isSpam: boolean
  search?: string | undefined
  createdAfter?: Date | undefined
  createdBefore?: Date | undefined
  /** In the current stage for at least this many hours. */
  inStageOver?: number | undefined
  /** No contact logged for at least this many hours; a lead never contacted counts as over. */
  noContactOver?: number | undefined
  /** No reply from the lead for at least this many hours; a lead who never replied counts as over — ADR-0019. */
  noReplyOver?: number | undefined
  /** Typed-field conditions, already checked against the funnel's definitions — ADR-0014. */
  fieldFilters?: readonly FieldFilter[] | undefined
  /** True: only leads with an intake answer that did not fit; false: only those without. */
  fieldIssues?: boolean | undefined
  /** The derived overall checklist result — ADR-0014. */
  checklistStatus?: ChecklistStatus | undefined
  /** Exact matches on attribution, ignoring case — ADR-0018. */
  utmSource?: string | undefined
  utmMedium?: string | undefined
  utmCampaign?: string | undefined
  /** `check.<key>=` conditions, keys already checked against the funnel's items. */
  itemFilters?: readonly { key: string; result: ChecklistResult }[] | undefined
  /** `nextStep=` — ADR-0017, read against the instance's time zone. */
  nextStep?: NextStepFilter | undefined
  /** Defaults to `created`. Leads with no value for the sort key come last either way. */
  sort?: LeadSort | undefined
  /** With `sortField`, orders by that field's value instead of `sort`. */
  sortField?: FieldDefinition | undefined
  /** Defaults to `desc`, except for `nextStep`, which defaults to soonest first. */
  order?: 'asc' | 'desc' | undefined
  /** The clock the hour filters measure from. Defaults to the real one. */
  now?: Date | undefined
  limit: number
  offset: number
}

/** Values arrive unvalidated — from a REST body today, from an MCP tool call next. */
export interface ContactPatch {
  name?: unknown
  email?: unknown
  phone?: unknown
}

/** `details` merges by key: a value sets it, `null` removes it, an absent key is untouched. */
export interface LeadPatch extends ContactPatch {
  details?: unknown
  /** Merges like `details`, each value checked against its field's definition — ADR-0014. */
  fieldValues?: unknown
  /** `{ key: { result, answer? } | null }`, merged by item key — ADR-0014. */
  checklist?: unknown
  /** `{ at, note? }` sets the next step, `null` clears it — ADR-0017. */
  nextStep?: unknown
}

/** One condition on a typed field, from `f.<key>...` — ADR-0014. */
export type FieldFilter =
  | { field: FieldDefinition; op: 'eq'; value: string | number | boolean }
  | { field: FieldDefinition; op: 'gte' | 'lte'; value: string | number }
  | { field: FieldDefinition; op: 'in'; values: string[] }
  | { field: FieldDefinition; op: 'empty'; empty: boolean }

/** A lead entered by hand rather than submitted. Same unvalidated contract. */
export interface CreateLeadInput extends ContactPatch {
  /** Where it came from, in the operator's words — intake stores the form's name here. */
  source?: unknown
  /**
   * Omitted files the lead under the first stage of `funnelId`'s funnel (the
   * default funnel when that is omitted too), as intake does.
   */
  stageId?: unknown
  /** Ignored when `stageId` names a stage, unless the two disagree — then refused. */
  funnelId?: unknown
  /** Pre-screening answers, the same free-form shape intake stores — see ADR-0003. */
  fields?: unknown
  /** Typed values to start with, checked like `updateLead`'s. Win over what `fields` maps to. */
  fieldValues?: unknown
}

/** What only the server's own callers set: CSV import keeps a lead's original date. */
export interface CreateLeadOptions {
  /** When the lead came in, if not now. Also when it entered its stage. */
  createdAt?: Date | undefined
  /** The `created` event's `via`; default `api`. */
  via?: string | undefined
}

/** A note, and optionally the contact it records — ADR-0014. Same unvalidated contract. */
export interface NoteInput {
  note?: unknown
  /** One of CONTACT_KINDS. Present, the note is a contact. */
  contact?: unknown
  /**
   * When the contact happened, if not now: an ISO timestamp, no later than now
   * and no earlier than the lead's creation. Only accepted with `contact`.
   */
  contactedAt?: unknown
  /** As on `LeadPatch`: set or clear the next step in the note's own write — ADR-0017. */
  nextStep?: unknown
}

/**
 * A search box is not a query language: the input is reduced to bare tokens,
 * each a prefix every match must contain. db/dialect.ts (leadSearchMatch)
 * rebuilds them as the database's own query, so no user input reaches its
 * grammar. Returns undefined when nothing tokenizable was typed — a search for
 * `***` matches nothing, which is not the same as no search at all.
 */
export function searchTokens(search: string): string[] | undefined {
  if (search.length > MAX_SEARCH_LENGTH) return undefined
  const tokens = search.match(/[\p{L}\p{N}_]+/gu)
  if (tokens === null || tokens.length === 0) return undefined
  return tokens
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  // Returned as data, never spread or merged: a stored payload can carry a
  // `__proto__` key — see intake/payload.ts (mapSubmission).
  return parsed as Record<string, unknown>
}

const LEAD_COLUMNS = {
  id: leads.id,
  name: leads.name,
  email: leads.email,
  phone: leads.phone,
  source: leads.source,
  formId: leads.formId,
  funnelId: stages.pipelineId,
  stageId: leads.currentStageId,
  stageName: stages.name,
  isSpam: leads.isSpam,
  fields: leads.fields,
  details: leads.details,
  fieldValues: leads.fieldValues,
  fieldIssues: leads.fieldIssues,
  attribution: leads.attribution,
  checklist: leads.checklist,
  checklistStatus: CHECKLIST_STATUS_SQL,
  stageEnteredAt: leads.stageEnteredAt,
  lastContactAt: leads.lastContactAt,
  lastReplyAt: leads.lastReplyAt,
  nextStepAt: leads.nextStepAt,
  nextStepNote: leads.nextStepNote,
  createdAt: leads.createdAt,
  updatedAt: leads.updatedAt,
} as const

function toRecord(
  row: {
    id: number
    name: string | null
    email: string | null
    phone: string | null
    source: string | null
    formId: number | null
    funnelId: number
    stageId: number
    stageName: string
    isSpam: boolean
    fields: string
    details: string
    fieldValues: string
    fieldIssues: string
    attribution: string
    checklist: string
    checklistStatus: ChecklistStatus
    stageEnteredAt: Date
    lastContactAt: Date | null
    lastReplyAt: Date | null
    nextStepAt: string | null
    nextStepNote: string | null
    createdAt: Date
    updatedAt: Date
  },
  clock: LocalClock,
): LeadRecord {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    source: row.source,
    formId: row.formId,
    funnelId: row.funnelId,
    stageId: row.stageId,
    stageName: row.stageName,
    isSpam: row.isSpam,
    fields: parseJsonObject(row.fields),
    details: parseJsonObject(row.details),
    fieldValues: parseJsonObject(row.fieldValues),
    fieldIssues: parseFieldIssues(row.fieldIssues),
    attribution: parseAttribution(row.attribution),
    checklist: parseChecklist(row.checklist),
    checklistStatus: row.checklistStatus,
    stageEnteredAt: row.stageEnteredAt.toISOString(),
    lastContactAt: row.lastContactAt?.toISOString() ?? null,
    lastReplyAt: row.lastReplyAt?.toISOString() ?? null,
    nextStep: toNextStep(row.nextStepAt, row.nextStepNote, clock, row.isSpam),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function buildFilters(filters: ListLeadsFilters, match: readonly string[] | undefined, clock: LocalClock): SQL | undefined {
  const conditions: SQL[] = [eq(leads.isSpam, filters.isSpam)]
  if (filters.stageId !== undefined) conditions.push(eq(leads.currentStageId, filters.stageId))
  if (filters.funnelId !== undefined) {
    conditions.push(sql`${leads.currentStageId} IN (SELECT ${stages.id} FROM ${stages} WHERE ${stages.pipelineId} = ${filters.funnelId})`)
  }
  if (filters.formId !== undefined) conditions.push(eq(leads.formId, filters.formId))
  if (filters.createdAfter !== undefined) conditions.push(gte(leads.createdAt, filters.createdAfter))
  if (filters.createdBefore !== undefined) conditions.push(lte(leads.createdAt, filters.createdBefore))
  const now = (filters.now ?? new Date()).getTime()
  if (filters.inStageOver !== undefined) {
    conditions.push(lte(leads.stageEnteredAt, new Date(now - filters.inStageOver * HOUR_MS)))
  }
  if (filters.noContactOver !== undefined) {
    const cutoff = new Date(now - filters.noContactOver * HOUR_MS)
    // `or` is only undefined when handed nothing; it is handed two conditions.
    conditions.push(or(isNull(leads.lastContactAt), lte(leads.lastContactAt, cutoff))!)
  }
  if (filters.noReplyOver !== undefined) {
    const cutoff = new Date(now - filters.noReplyOver * HOUR_MS)
    conditions.push(or(isNull(leads.lastReplyAt), lte(leads.lastReplyAt, cutoff))!)
  }
  for (const filter of filters.fieldFilters ?? []) conditions.push(fieldCondition(filter))
  if (filters.fieldIssues !== undefined) {
    conditions.push(
      filters.fieldIssues ? sql`${jsonArrayLength(leads.fieldIssues)} > 0` : sql`${jsonArrayLength(leads.fieldIssues)} = 0`,
    )
  }
  if (filters.checklistStatus !== undefined) conditions.push(sql`${CHECKLIST_STATUS_SQL} = ${filters.checklistStatus}`)
  for (const key of ['utmSource', 'utmMedium', 'utmCampaign'] as const) {
    const value = filters[key]
    // Stored as sent; matched ignoring case, so `Facebook` and `facebook` group together.
    if (value !== undefined) conditions.push(sql`lower(${jsonText(leads.attribution, `$.${key}`)}) = lower(${value})`)
  }
  for (const filter of filters.itemFilters ?? []) conditions.push(itemResultCondition(filter.key, filter.result))
  if (filters.nextStep !== undefined) conditions.push(nextStepCondition(filters.nextStep, clock))
  if (match !== undefined) {
    conditions.push(leadSearchMatch(leads.id, match))
  }
  return and(...conditions)
}

const HOUR_MS = 3_600_000

/**
 * A field's value in `field_values`, read as its type: a number field's
 * number, a text, date or select field's string, a yes/no field's boolean.
 * A value of another type (left from before the field's type changed) reads
 * as null. Keys are slugs (FIELD_KEY_PATTERN), so the path needs no escaping,
 * but it is still bound as a parameter, never spliced.
 */
function fieldPath(field: FieldDefinition): SQL {
  const at = `$.${field.key}`
  switch (field.type) {
    case 'number':
      return jsonNumber(leads.fieldValues, at)
    case 'boolean':
      return jsonBoolean(leads.fieldValues, at)
    case 'multi_select':
      return jsonText(leads.fieldValues, at)
    default:
      return jsonString(leads.fieldValues, at)
  }
}

function fieldCondition(filter: FieldFilter): SQL {
  const { field } = filter
  const at = `$.${field.key}`
  const path = fieldPath(field)
  const multi = field.type === 'multi_select'
  switch (filter.op) {
    case 'eq':
      // Equals; for a multi-select, "has this one among its values".
      if (multi) return jsonArrayAtHasAnyString(leads.fieldValues, at, [String(filter.value)])
      if (typeof filter.value === 'boolean') return jsonBooleanIs(leads.fieldValues, at, filter.value)
      return sql`${path} = ${filter.value}`
    case 'gte':
      return sql`${path} >= ${filter.value}`
    case 'lte':
      return sql`${path} <= ${filter.value}`
    case 'in': {
      if (multi) return jsonArrayAtHasAnyString(leads.fieldValues, at, filter.values)
      const values = sql.join(
        filter.values.map((value) => sql`${value}`),
        sql`, `,
      )
      return sql`${path} IN (${values})`
    }
    case 'empty': {
      const absent = jsonIsNull(leads.fieldValues, at)
      return filter.empty ? absent : sql`NOT ${absent}`
    }
  }
}

/**
 * The ORDER BY for a sort. `id` follows the key in the same direction and
 * breaks ties, so a page boundary cannot show the same lead twice.
 * `lastContact` and `nextStep` can be empty, and empties go last whichever way
 * they run: a list sorted by either is read for the leads that have one.
 */
function orderFor(sort: LeadSort, order: 'asc' | 'desc'): SQL[] {
  const dir = order === 'asc' ? asc : desc
  switch (sort) {
    case 'created':
      return [dir(leads.createdAt), dir(leads.id)]
    case 'stageEntered':
      return [dir(leads.stageEnteredAt), dir(leads.id)]
    case 'lastContact':
      return [sql`${leads.lastContactAt} IS NULL`, dir(leads.lastContactAt), dir(leads.id)]
    case 'lastReply':
      return [sql`${leads.lastReplyAt} IS NULL`, dir(leads.lastReplyAt), dir(leads.id)]
    case 'nextStep':
      // As text: a day-only step sorts before the timed ones on its day.
      return [sql`${leads.nextStepAt} IS NULL`, dir(leads.nextStepAt), dir(leads.id)]
  }
}

/** By a field's value, empties last either way, `id` breaking ties in the same direction. */
function fieldOrder(field: FieldDefinition, order: 'asc' | 'desc'): SQL[] {
  const path = fieldPath(field)
  const dir = order === 'asc' ? sql`ASC` : sql`DESC`
  return [sql`${path} IS NULL`, sql`${path} ${dir}`, order === 'asc' ? asc(leads.id) : desc(leads.id)]
}

/**
 * Ordered newest first by default, with `id` breaking ties so a page boundary
 * cannot show the same lead twice. Relevance ranking is deliberately not used
 * even when searching: recency is the ordering the funnel is read in, and one
 * ordering that never changes underfoot beats two that do. A caller may ask
 * for another key — ADR-0014 — but never for relevance.
 */
export async function listLeads(ctx: PhiloTenantContext, filters: ListLeadsFilters): Promise<LeadPage> {
  const { db } = ctx
  // An empty or blank `search` is no search at all — a client that clears its
  // search box still sends the key — so it is not the "matched nothing" case
  // below. Getting that wrong answers the funnel's main screen with "no leads".
  const search = filters.search?.trim() ?? ''
  const match = search.length === 0 ? undefined : searchTokens(search)
  // A search that tokenized to nothing matched nothing, which is not the same
  // answer as running the query with no search filter at all.
  if (search.length > 0 && match === undefined) {
    return { leads: [], total: 0, limit: filters.limit, offset: filters.offset }
  }

  const clock = localClock(await readTimezone(db), filters.now)
  const where = buildFilters(filters, match, clock)
  const sort = filters.sort ?? 'created'
  const rows = await db
    .select(LEAD_COLUMNS)
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .where(where)
    .orderBy(
      ...(filters.sortField === undefined
        ? orderFor(sort, filters.order ?? (sort === 'nextStep' ? 'asc' : 'desc'))
        : fieldOrder(filters.sortField, filters.order ?? 'desc')),
    )
    .limit(filters.limit)
    .offset(filters.offset)

  const [counted] = await db
    .select({ total: asNumber(sql<number>`count(*)`) })
    .from(leads)
    .where(where)

  return {
    leads: rows.map((row) => toRecord(row, clock)),
    total: counted?.total ?? 0,
    limit: filters.limit,
    offset: filters.offset,
  }
}

/** The record alone, without the timeline and files `getLead` adds. */
export async function findLead(db: Db, id: number): Promise<LeadRecord | undefined> {
  const [row] = await db
    .select(LEAD_COLUMNS)
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .where(eq(leads.id, id))
    .limit(1)
  return row === undefined ? undefined : toRecord(row, localClock(await readTimezone(db)))
}

async function timeline(db: Db, leadId: number): Promise<LeadEventRecord[]> {
  return (await db
    .select({
      id: leadEvents.id,
      type: leadEvents.type,
      payload: leadEvents.payload,
      actor: leadEvents.actor,
      createdAt: leadEvents.createdAt,
    })
    .from(leadEvents)
    .where(eq(leadEvents.leadId, leadId))
    .orderBy(asc(leadEvents.createdAt), asc(leadEvents.id)))
    .map((event) => ({
      id: event.id,
      type: event.type,
      payload: parseJsonObject(event.payload),
      actor: event.actor,
      createdAt: event.createdAt.toISOString(),
    }))
}

/**
 * One page of a lead's timeline, newest first, optionally narrowed to some
 * types — ADR-0014. `getLead` still returns the whole timeline oldest first;
 * this is for a long-lived lead whose record should not come back whole.
 * Undefined when there is no such lead, so an empty page always means a lead
 * with nothing (of those types) on it.
 */
export async function listLeadEvents(ctx: PhiloTenantContext, leadId: number, query: LeadEventQuery): Promise<LeadEventPage | undefined> {
  const { db } = ctx
  const [lead] = await db.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).limit(1)
  if (lead === undefined) return undefined

  const types = query.types ?? []
  const where = and(
    eq(leadEvents.leadId, leadId),
    types.length === 0 ? undefined : inArray(leadEvents.type, [...types]),
  )
  const events = (await db
    .select({
      id: leadEvents.id,
      type: leadEvents.type,
      payload: leadEvents.payload,
      actor: leadEvents.actor,
      createdAt: leadEvents.createdAt,
    })
    .from(leadEvents)
    .where(where)
    .orderBy(desc(leadEvents.createdAt), desc(leadEvents.id))
    .limit(query.limit)
    .offset(query.offset))
    .map((event) => ({
      id: event.id,
      type: event.type,
      payload: parseJsonObject(event.payload),
      actor: event.actor,
      createdAt: event.createdAt.toISOString(),
    }))
  const [counted] = await db.select({ total: asNumber(sql<number>`count(*)`) }).from(leadEvents).where(where)
  return { events, total: counted?.total ?? 0, limit: query.limit, offset: query.offset }
}

async function attachments(db: Db, leadId: number): Promise<LeadAttachmentRecord[]> {
  return (await db
    .select({
      id: leadAttachments.id,
      filename: leadAttachments.filename,
      contentType: leadAttachments.contentType,
      size: leadAttachments.size,
      sha256: leadAttachments.sha256,
      actor: leadAttachments.actor,
      createdAt: leadAttachments.createdAt,
    })
    .from(leadAttachments)
    .where(eq(leadAttachments.leadId, leadId))
    .orderBy(asc(leadAttachments.createdAt), asc(leadAttachments.id)))
    .map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }))
}

/** The record plus its timeline and files — the shape every action here answers with. */
export async function getLead(db: Db, id: number): Promise<LeadDetail | undefined> {
  const record = await findLead(db, id)
  if (record === undefined) return undefined
  return { ...record, events: await timeline(db, id), attachments: await attachments(db, id) }
}

/** At most this many earlier or later leads are named on a lead — DESIGN.md (Repeat applicants). */
export const MAX_RELATED_LEADS = 10

/** Another lead with the same email or phone: a hint, never a merge — DESIGN.md. */
export interface RelatedLead {
  id: number
  name: string | null
  funnelId: number
  funnelName: string
  stageId: number
  stageName: string
  createdAt: string
  /** Which contact detail is the same. */
  matchedOn: Array<'email' | 'phone'>
}

/**
 * Other leads with this lead's exact email, or the same phone number as
 * leads/phone-key.ts reads it, newest first. Quarantined leads are left out,
 * as everywhere a person works leads.
 */
export async function relatedLeads(
  db: Db,
  lead: { id: number; email: string | null; phone: string | null },
): Promise<RelatedLead[]> {
  const key = phoneKey(lead.phone)
  const email = lead.email === null || lead.email === '' ? undefined : lead.email
  const matches: SQL[] = []
  if (email !== undefined) matches.push(eq(leads.email, email))
  if (key !== null) matches.push(eq(leads.phoneKey, key))
  if (matches.length === 0) return []
  const rows = await db
    .select({
      id: leads.id,
      name: leads.name,
      email: leads.email,
      phoneKey: leads.phoneKey,
      funnelId: stages.pipelineId,
      funnelName: pipelines.name,
      stageId: leads.currentStageId,
      stageName: stages.name,
      createdAt: leads.createdAt,
    })
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .innerJoin(pipelines, eq(pipelines.id, stages.pipelineId))
    .where(and(sql`${leads.id} <> ${lead.id}`, eq(leads.isSpam, false), or(...matches)))
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(MAX_RELATED_LEADS)
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    funnelId: row.funnelId,
    funnelName: row.funnelName,
    stageId: row.stageId,
    stageName: row.stageName,
    createdAt: row.createdAt.toISOString(),
    matchedOn: [
      ...(email !== undefined && row.email === email ? (['email'] as const) : []),
      ...(key !== null && row.phoneKey === key ? (['phone'] as const) : []),
    ],
  }))
}

async function requireLead(db: Db, id: number): Promise<Result<LeadDetail, LeadError>> {
  const detail = await getLead(db, id)
  return detail === undefined ? err('not_found') : ok(detail)
}

function trimmedOrNull(value: string, max: number): string | null | undefined {
  if (value.length > max) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * One contact field from the patch: `undefined` for "not being changed", `null`
 * for "cleared", a string for a new value. A value of the wrong type or past
 * the length cap is a validation failure, not a silent drop, so it comes back
 * as the sentinel the caller checks.
 */
const INVALID = Symbol('invalid')

function contactField(raw: unknown, max: number): string | null | undefined | typeof INVALID {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') return INVALID
  const value = trimmedOrNull(raw, max)
  return value === undefined ? INVALID : value
}

/**
 * The `fields` column as JSON, or undefined for a value that cannot be stored.
 * The depth cap is the same one intake applies: the FTS trigger walks this with
 * `json_tree`, and a payload past SQLite's parser limit would turn every later
 * insert into a failed write.
 */
function leadFields(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return '{}'
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const fields = raw as Record<string, unknown>
  return isWithinDepthLimit(fields) ? JSON.stringify(fields) : undefined
}

type DetailsPatch = Map<string, unknown>

/**
 * The patch's `details` as key → new value (`null` meaning remove), or INVALID.
 * Keys are trimmed, so " phone " and "phone" cannot become two entries.
 */
function detailsPatch(raw: unknown): DetailsPatch | undefined | typeof INVALID {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return INVALID
  const patch: DetailsPatch = new Map()
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim()
    if (key.length === 0 || key.length > MAX_DETAIL_KEY_LENGTH || value === undefined) return INVALID
    patch.set(key, value)
  }
  return patch
}

/**
 * Applies the patch to the stored object. Built through a Map and
 * `Object.fromEntries`, never by assignment: a key may be `__proto__`, and
 * assigning that onto an ordinary object would set the prototype instead.
 */
function mergeDetails(current: Record<string, unknown>, patch: DetailsPatch) {
  const merged = new Map(Object.entries(current))
  const changed: string[] = []
  for (const [key, value] of patch) {
    if (value === null) {
      if (merged.delete(key)) changed.push(key)
      continue
    }
    if (!merged.has(key) || JSON.stringify(merged.get(key)) !== JSON.stringify(value)) changed.push(key)
    merged.set(key, value)
  }
  return { details: Object.fromEntries(merged) as Record<string, unknown>, changed: changed.toSorted() }
}

type FieldValuesPatch = Map<string, unknown>

/** The patch's `fieldValues` as key → value (`null` meaning clear), or INVALID for a malformed one. */
function fieldValuesPatch(raw: unknown): FieldValuesPatch | undefined | typeof INVALID {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return INVALID
  const patch: FieldValuesPatch = new Map()
  for (const [key, value] of Object.entries(raw)) {
    if (key.length === 0 || key.length > MAX_DETAIL_KEY_LENGTH || value === undefined) return INVALID
    patch.set(key, value)
  }
  return patch
}

type FieldMerge =
  | { ok: true; values: Record<string, unknown>; changed: string[] }
  | { ok: false; key: string }

/**
 * Applies a `fieldValues` patch against the definitions of the lead's funnel.
 * A value must fit its field's type; a key the funnel does not define can only
 * be cleared (it is an extra left by a deleted definition or another funnel).
 * Built through a Map, as mergeDetails is, so a `__proto__` key stays data.
 */
function mergeFieldValues(
  current: Record<string, unknown>,
  patch: FieldValuesPatch,
  fields: readonly FieldDefinition[],
): FieldMerge {
  const merged = new Map(Object.entries(current))
  const changed: string[] = []
  for (const [key, raw] of patch) {
    const field = fields.find((candidate) => candidate.key === key)
    let value: FieldValue | null
    if (raw === null) value = null
    else {
      if (field === undefined) return { ok: false, key }
      const checked = checkValue(field, raw)
      if (checked === undefined) return { ok: false, key }
      value = checked
    }
    if (value === null) {
      if (merged.delete(key)) changed.push(key)
      continue
    }
    if (!merged.has(key) || JSON.stringify(merged.get(key)) !== JSON.stringify(value)) changed.push(key)
    merged.set(key, value)
  }
  return { ok: true, values: Object.fromEntries(merged) as Record<string, unknown>, changed: changed.toSorted() }
}

/**
 * A lead entered rather than submitted — an agent writing up a phone screen, a
 * script importing from elsewhere. `formId` stays null (there is no form behind
 * it) and `isSpam` false (there was no honeypot to trip).
 *
 * Deliberately sends nothing — DESIGN.md (Email). Both MVP templates speak to a
 * submission that just arrived: the acknowledgment would thank someone for an
 * application they never sent, and the notification would announce a lead to the
 * person whose own agent just filed it. An email nobody asked for cannot be
 * taken back.
 *
 * Withholding the hook is not enough to carry that, and this is the subtle part:
 * the boot sweep reaches every recent lead with no send recorded against it, and
 * a lead the hook never fired for looks exactly like one whose process died
 * mid-send. `CREATED_VIA_API` on the timeline is what tells them apart.
 */
export async function createLead(
  ctx: PhiloTenantContext,
  input: CreateLeadInput,
  actor: string,
  options: CreateLeadOptions = {},
): Promise<Result<LeadDetail, LeadError>> {
  const { db } = ctx
  const name = contactField(input.name, MAX_CONTACT_FIELD_LENGTH)
  const email = contactField(input.email, MAX_EMAIL_LENGTH)
  const phone = contactField(input.phone, MAX_CONTACT_FIELD_LENGTH)
  if (name === INVALID || email === INVALID || phone === INVALID) return err('invalid_contact')

  const source = contactField(input.source, MAX_CONTACT_FIELD_LENGTH)
  if (source === INVALID) return err('invalid_source')

  const fields = leadFields(input.fields)
  if (fields === undefined) return err('invalid_fields')
  const initialValues = fieldValuesPatch(input.fieldValues)
  if (initialValues === INVALID) return err('invalid_field_values')

  // Lowercased for the same reason updateLeadContact does it: the unique lookups
  // intake and auth run against this column are case-sensitive.
  const nextEmail = email?.toLowerCase() ?? null
  const nextPhone = phone ?? null
  // The rule intake applies at 422 — a lead nobody can answer is not a lead.
  if (nextEmail === null && nextPhone === null) return err('email_or_phone_required')

  const requested = input.stageId
  if (requested !== undefined && (!Number.isSafeInteger(requested) || (requested as number) <= 0)) {
    return err('invalid_stage')
  }
  const requestedStageId = requested as number | undefined

  const requestedFunnel = input.funnelId
  if (
    requestedFunnel !== undefined &&
    (!Number.isSafeInteger(requestedFunnel) || (requestedFunnel as number) <= 0)
  ) {
    return err('invalid_funnel')
  }
  const funnelId = await resolveFunnelId(db, requestedFunnel as number | undefined)
  if (funnelId === undefined) return err(requestedFunnel === undefined ? 'no_stage' : 'invalid_funnel')

  const outcome = await transaction(ctx, async (tx) => {
    // Unnamed files the lead under the funnel's first stage, exactly as intake
    // does — ADR-0009.
    const [stage] =
      requestedStageId === undefined
        ? await tx
            .select({ id: stages.id, pipelineId: stages.pipelineId })
            .from(stages)
            .where(eq(stages.pipelineId, funnelId))
            .orderBy(asc(stages.position), asc(stages.id))
            .limit(1)
        : await tx
            .select({ id: stages.id, pipelineId: stages.pipelineId })
            .from(stages)
            .where(eq(stages.id, requestedStageId))
            .limit(1)
    if (stage === undefined) return requestedStageId === undefined ? 'no_stage' : 'invalid_stage'
    if (requestedFunnel !== undefined && stage.pipelineId !== funnelId) return 'invalid_stage'

    // `fields` maps onto the funnel's typed fields exactly as intake's answers
    // do — ADR-0014 — and values given outright win over what it mapped to.
    const definitions = await fieldsOf(tx, stage.pipelineId)
    const mapped = intakeFieldValues(definitions, JSON.parse(fields) as Record<string, unknown>)
    let fieldValues: Record<string, unknown> = mapped.values
    let fieldIssues = mapped.issues
    if (initialValues !== undefined) {
      const mergedValues = mergeFieldValues(mapped.values, initialValues, definitions)
      if (!mergedValues.ok) return { invalidKey: mergedValues.key }
      fieldValues = mergedValues.values
      fieldIssues = fieldIssues.filter((key) => !initialValues.has(key))
    }

    // One instant for both, so a new lead's time in stage is exactly its age.
    const now = options.createdAt ?? new Date()
    const [lead] = await tx
      .insert(leads)
      .values({
        name: name ?? null,
        email: nextEmail,
        phone: nextPhone,
        phoneKey: phoneKey(nextPhone),
        source: source ?? null,
        currentStageId: stage.id,
        fields,
        fieldValues: JSON.stringify(fieldValues),
        fieldIssues: JSON.stringify(fieldIssues),
        createdAt: now,
        stageEnteredAt: now,
      })
      .returning({ id: leads.id })
    if (lead === undefined) throw new Error('lead insert returned no row')

    // Same transaction as the row it records — DESIGN.md (Data model). `via`
    // names the shape of the caller, not the surface: `actor` already carries
    // which key did it, and REST would write the same thing if it grew a create.
    await tx.insert(leadEvents)
      .values({
        leadId: lead.id,
        type: 'created',
        payload: JSON.stringify({ via: options.via ?? CREATED_VIA_API }),
        actor,
        createdAt: now,
      })
    // ADR-0035: a new lead enters its first stage, so its sequence starts — not
    // for an import, whose leads entered long ago.
    if (options.via !== CREATED_VIA_IMPORT) await enterStageInTx(tx, lead.id, stage.id, now)
    return lead.id
  })

  if (typeof outcome === 'string') return err(outcome)
  if (typeof outcome === 'object') return errKey('invalid_field_value', outcome.invalidKey)
  return await requireLead(db, outcome)
}

/**
 * Contact fields and `details`. `fields` is the intake payload as submitted and
 * stays that way; editing it would make the record disagree with what the
 * applicant actually sent. What was learned since goes in `details` — ADR-0008.
 *
 * The result must stay contactable — the same rule intake applies at 422, kept
 * here so an edit cannot leave behind a lead nobody can answer. A patch may set
 * email and phone together, so there is always a way through.
 *
 * A `details` change is recorded by key only. The values may be sensitive, and
 * the timeline must not become a second copy of them that outlives an edit.
 */
export async function updateLead(
  ctx: PhiloTenantContext,
  id: number,
  patch: LeadPatch,
  actor: string,
): Promise<Result<LeadDetail, LeadError>> {
  const { db } = ctx
  const name = contactField(patch.name, MAX_CONTACT_FIELD_LENGTH)
  const email = contactField(patch.email, MAX_EMAIL_LENGTH)
  const phone = contactField(patch.phone, MAX_CONTACT_FIELD_LENGTH)
  if (name === INVALID || email === INVALID || phone === INVALID) return err('invalid_contact')
  const details = detailsPatch(patch.details)
  if (details === INVALID) return err('invalid_details')
  const valuesPatch = fieldValuesPatch(patch.fieldValues)
  if (valuesPatch === INVALID) return err('invalid_field_values')
  const resultsPatch = patch.checklist === undefined ? undefined : checklistPatch(patch.checklist)
  if (patch.checklist !== undefined && resultsPatch === undefined) return err('invalid_checklist')
  if (resultsPatch !== undefined && !(resultsPatch instanceof Map)) return errKey('invalid_checklist_item', resultsPatch.badKey)
  const now = new Date()
  const nextStep = parseNextStep(patch.nextStep, localClock(await readTimezone(db), now))
  if (nextStep === 'invalid') return err('invalid_next_step')

  const outcome = await transaction(ctx, async (tx) => {
    const [current] = await tx
      .select({
        email: leads.email,
        phone: leads.phone,
        details: leads.details,
        fieldValues: leads.fieldValues,
        fieldIssues: leads.fieldIssues,
        checklist: leads.checklist,
        nextStepAt: leads.nextStepAt,
        nextStepNote: leads.nextStepNote,
        funnelId: stages.pipelineId,
      })
      .from(leads)
      .innerJoin(stages, eq(stages.id, leads.currentStageId))
      .where(eq(leads.id, id))
      .limit(1)
    if (current === undefined) return 'not_found' as const

    // Lowercased to match intake and auth, whose unique lookups are case-sensitive.
    const nextEmail = email === undefined ? current.email : (email?.toLowerCase() ?? null)
    const nextPhone = phone === undefined ? current.phone : phone
    if (nextEmail === null && nextPhone === null) return 'email_or_phone_required' as const

    const merged = details === undefined ? undefined : mergeDetails(parseJsonObject(current.details), details)
    let storedDetails: string | undefined
    if (merged !== undefined && merged.changed.length > 0) {
      // The same depth cap `fields` gets, for the same reason: the FTS trigger
      // walks this with `json_tree`.
      if (!isWithinDepthLimit(merged.details)) return 'invalid_details' as const
      storedDetails = JSON.stringify(merged.details)
      if (Buffer.byteLength(storedDetails) > MAX_DETAILS_BYTES) return 'invalid_details' as const
    }

    // Typed values, against the lead's own funnel — ADR-0014. A key written
    // here leaves `field_issues`: someone has now given the field a value, or
    // decided it has none, and the intake answer stops being the open question.
    let storedValues: string | undefined
    let storedIssues: string | undefined
    let changedValues: string[] = []
    if (valuesPatch !== undefined) {
      const mergedValues = mergeFieldValues(
        parseJsonObject(current.fieldValues),
        valuesPatch,
        await fieldsOf(tx, current.funnelId),
      )
      if (!mergedValues.ok) return { invalidKey: mergedValues.key }
      changedValues = mergedValues.changed
      if (changedValues.length > 0) {
        storedValues = JSON.stringify(mergedValues.values)
        if (Buffer.byteLength(storedValues) > MAX_FIELD_VALUES_BYTES) return 'invalid_field_values' as const
      }
      const issues = parseFieldIssues(current.fieldIssues)
      const remaining = issues.filter((key) => !valuesPatch.has(key))
      if (remaining.length !== issues.length) storedIssues = JSON.stringify(remaining)
    }

    // Screening results, against the funnel's current items — ADR-0014.
    let storedChecklist: string | undefined
    let checklistChanges: ChecklistChange[] = []
    if (resultsPatch !== undefined) {
      const mergedChecklist = mergeChecklist(
        parseChecklist(current.checklist),
        resultsPatch,
        await checklistOf(tx, current.funnelId),
        actor,
        now,
      )
      if (!mergedChecklist.ok) return { invalidItem: mergedChecklist.key }
      checklistChanges = mergedChecklist.changes
      if (checklistChanges.length > 0) {
        storedChecklist = JSON.stringify(mergedChecklist.checklist)
        // A patch that only removes results is always let through, so stale
        // results piled up past the cap can still be cleared.
        const onlyRemoves = [...resultsPatch.values()].every((entry) => entry === null)
        if (!onlyRemoves && Buffer.byteLength(storedChecklist) > MAX_CHECKLIST_BYTES) return 'invalid_checklist' as const
      }
    }

    const nextStepChange = nextStep === undefined ? undefined : nextStepUpdate(current, nextStep)

    // A patch that changes nothing is a no-op, not an error: a UI that PATCHes
    // only what changed will send one. Returning early is also what keeps it off
    // drizzle's update builder, which rejects an empty `set`.
    if (
      name === undefined &&
      email === undefined &&
      phone === undefined &&
      storedDetails === undefined &&
      storedValues === undefined &&
      storedIssues === undefined &&
      storedChecklist === undefined &&
      nextStepChange === undefined
    ) {
      return 'updated' as const
    }

    await tx.update(leads)
      .set({
        ...(name === undefined ? {} : { name }),
        ...(email === undefined ? {} : { email: nextEmail }),
        ...(phone === undefined ? {} : { phone: nextPhone, phoneKey: phoneKey(nextPhone) }),
        ...(storedDetails === undefined ? {} : { details: storedDetails }),
        ...(storedValues === undefined ? {} : { fieldValues: storedValues }),
        ...(storedIssues === undefined ? {} : { fieldIssues: storedIssues }),
        ...(storedChecklist === undefined ? {} : { checklist: storedChecklist }),
        ...(nextStepChange === undefined ? {} : nextStepChange.set),
      })
      .where(eq(leads.id, id))
    if (merged !== undefined && storedDetails !== undefined) {
      await tx.insert(leadEvents)
        .values({ leadId: id, type: 'details_changed', payload: JSON.stringify({ keys: merged.changed }), actor })
    }
    // Keys only, never values — the ADR-0008 rule that the timeline is not a
    // second copy of the data.
    if (storedValues !== undefined) {
      await tx.insert(leadEvents)
        .values({ leadId: id, type: 'fields_changed', payload: JSON.stringify({ keys: changedValues }), actor })
    }
    // One per item: its key and the result before and after. The answer stays
    // off the timeline, as field values do.
    for (const change of checklistChanges) {
      await tx.insert(leadEvents)
        .values({ leadId: id, type: 'checklist_updated', payload: JSON.stringify(change), actor, createdAt: now })
    }
    if (nextStepChange !== undefined) await recordNextStep(tx, id, nextStepChange.event, actor)
    return 'updated' as const
  })

  if (typeof outcome === 'object') {
    return 'invalidKey' in outcome
      ? errKey('invalid_field_value', outcome.invalidKey)
      : errKey('invalid_checklist_item', outcome.invalidItem)
  }
  if (outcome !== 'updated') return err(outcome)
  return await requireLead(db, id)
}


interface NextStepChange {
  set: { nextStepAt: string | null; nextStepNote: string | null }
  event: { from: string | null; to: string | null }
}

/**
 * What a next-step write changes, or undefined when it changes nothing (the
 * same date and note, or clearing a lead that has none).
 */
function nextStepUpdate(
  current: { nextStepAt: string | null; nextStepNote: string | null },
  write: NextStepWrite,
): NextStepChange | undefined {
  const at = write?.at ?? null
  const note = write?.note ?? null
  if (at === current.nextStepAt && note === current.nextStepNote) return undefined
  return { set: { nextStepAt: at, nextStepNote: note }, event: { from: current.nextStepAt, to: at } }
}

/**
 * The timeline's record of a next-step change — ADR-0017: the dates before and
 * after, never the note, which is free text held only on the lead (ADR-0008).
 * A change to the note alone is recorded with equal dates.
 */
async function recordNextStep(tx: Executor, id: number, event: NextStepChange['event'], actor: string): Promise<void> {
  await tx.insert(leadEvents).values({ leadId: id, type: 'next_step_changed', payload: JSON.stringify(event), actor })
}

/**
 * Sets or clears a lead's next step inside a caller's transaction and records
 * it — for a booking (ADR-0036), which writes the meeting time. `at` is local
 * wall-clock text as ADR-0017 stores it.
 */
export async function setNextStepInTx(
  tx: Executor,
  id: number,
  write: { at: string; note: string | null } | null,
  actor: string,
): Promise<void> {
  const [current] = await tx
    .select({ nextStepAt: leads.nextStepAt, nextStepNote: leads.nextStepNote })
    .from(leads)
    .where(eq(leads.id, id))
    .limit(1)
  if (current === undefined) return
  const change = nextStepUpdate(current, write)
  if (change === undefined) return
  await tx.update(leads).set(change.set).where(eq(leads.id, id))
  await recordNextStep(tx, id, change.event, actor)
}

export type MoveOutcome = 'moved' | 'unchanged' | 'not_found' | 'invalid_stage'

/**
 * The move itself, inside a caller's transaction, so a caller that must check
 * something first (the stage-rule runner) does the check and the move as one.
 * `extra` is merged into the `stage_changed` payload — a rule's id, say.
 */
export async function moveLeadInTx(
  tx: Executor,
  id: number,
  targetId: number,
  actor: string,
  extra: Record<string, unknown> = {},
): Promise<MoveOutcome> {
  const [lead] = await tx
    .select({ currentStageId: leads.currentStageId, fieldIssues: leads.fieldIssues })
    .from(leads)
    .where(eq(leads.id, id))
    .limit(1)
  if (lead === undefined) return 'not_found'

  const [target] = await tx
    .select({ id: stages.id, name: stages.name, pipelineId: stages.pipelineId })
    .from(stages)
    .where(eq(stages.id, targetId))
    .limit(1)
  if (target === undefined) return 'invalid_stage'
  if (lead.currentStageId === target.id) return 'unchanged'

  const [from] = await tx
    .select({ id: stages.id, name: stages.name, pipelineId: stages.pipelineId })
    .from(stages)
    .where(eq(stages.id, lead.currentStageId))
    .limit(1)

  // Into another funnel (ADR-0009, still silent): an issue about a key the new
  // funnel does not define is about nothing, so it goes — ADR-0014. Values
  // stay; a key the new funnel defines with a type the value fits simply
  // becomes that field's value.
  let fieldIssues: string | undefined
  if (from !== undefined && from.pipelineId !== target.pipelineId) {
    const defined = new Set((await fieldsOf(tx, target.pipelineId)).map((field) => field.key))
    const issues = parseFieldIssues(lead.fieldIssues)
    const kept = issues.filter((key) => defined.has(key))
    if (kept.length !== issues.length) fieldIssues = JSON.stringify(kept)
  }

  // The stage clock restarts with the move, in the same write — ADR-0014 —
  // at the same instant the event records, so the two never disagree.
  const movedAt = new Date()
  await tx.update(leads)
    .set({ currentStageId: target.id, stageEnteredAt: movedAt, ...(fieldIssues === undefined ? {} : { fieldIssues }) })
    .where(eq(leads.id, id))
  // Same transaction as the move it records — DESIGN.md (Data model).
  await tx.insert(leadEvents)
    .values({
      leadId: id,
      type: 'stage_changed',
      payload: JSON.stringify({
        from: { id: lead.currentStageId, name: from?.name ?? null },
        to: { id: target.id, name: target.name },
        ...extra,
      }),
      actor,
      createdAt: movedAt,
    })
  // The old stage's sequence stops and the new one's starts — ADR-0035.
  await enterStageInTx(tx, id, target.id, movedAt)
  return 'moved'
}

/**
 * Transitions are unrestricted — any stage to any stage, per DESIGN.md (Data
 * model). Moving a lead to the stage it is already in writes no event: the
 * timeline records changes, and a row saying nothing changed is noise a reader
 * has to filter out forever.
 */
export async function moveLeadStage(
  ctx: PhiloTenantContext,
  id: number,
  stageId: unknown,
  actor: string,
): Promise<Result<LeadDetail, LeadError>> {
  const { db } = ctx
  // Validated here rather than in the handler, so the MCP surface (#15) does not
  // have to re-implement it to get the same answer.
  if (!Number.isSafeInteger(stageId) || (stageId as number) <= 0) return err('invalid_stage')
  const outcome = await transaction(ctx, async (tx) => await moveLeadInTx(tx, id, stageId as number, actor))
  if (outcome === 'not_found' || outcome === 'invalid_stage') return err(outcome)
  return await requireLead(db, id)
}

/** A contact's time as given: an instant, or a whole calendar day. */
type ContactedAt = { at: Date; wholeDay: boolean }

const CONTACTED_AT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/

/** The widest a caller's zone can be ahead of UTC (UTC+14), for a bare date's "today". */
const MAX_ZONE_AHEAD_MS = 14 * 3_600_000
const DAY_MS = 86_400_000

/**
 * `contactedAt` as given, INVALID for anything that is not a real calendar
 * time, or undefined when absent. ISO 8601 with a time and a zone, or a bare
 * `YYYY-MM-DD`. A time with no zone is refused rather than read in the
 * server's zone, which is not the caller's. Each part is range-checked
 * because `Date` would quietly roll 30 February over into March.
 */
function contactedAtInput(raw: unknown): ContactedAt | undefined | typeof INVALID {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return INVALID
  const match = CONTACTED_AT_PATTERN.exec(raw.trim())
  if (match === null) return INVALID
  const [, year, month, day, hour, minute, second] = match.map(Number)
  const midnight = Date.UTC(year!, month! - 1, day!)
  const calendar = new Date(midnight)
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month! - 1 || calendar.getUTCDate() !== day) {
    return INVALID
  }
  if (match[4] === undefined) return { at: calendar, wholeDay: true }
  if (hour! > 23 || minute! > 59 || (match[6] !== undefined && second! > 59)) return INVALID
  const at = new Date(raw.trim())
  return Number.isNaN(at.getTime()) ? INVALID : { at, wholeDay: false }
}

/**
 * The instant a contact is recorded at, or INVALID. An instant must fall
 * between the lead's creation and now (a minute of clock skew reading as
 * now). A bare date means some time that day in the caller's own zone, which
 * the server does not know: it is accepted if any of the day can fall inside
 * that span, and recorded at its start, pulled forward to the lead's creation
 * or back to now as needed. So "today" works for a lead that came in this
 * morning, and for a caller whose today is already tomorrow in UTC.
 */
function contactInstant(requested: ContactedAt | undefined, createdAt: Date, now: Date): Date | typeof INVALID {
  if (requested === undefined) return now
  const at = requested.at.getTime()
  if (requested.wholeDay) {
    if (at > now.getTime() + MAX_ZONE_AHEAD_MS || at + DAY_MS <= createdAt.getTime()) return INVALID
    return new Date(Math.min(Math.max(at, createdAt.getTime()), now.getTime()))
  }
  if (at > now.getTime() + CONTACTED_AT_SKEW_MS || at < createdAt.getTime()) return INVALID
  return at > now.getTime() ? now : requested.at
}

/**
 * Appends a note. With a `contact` kind it is also a contact — ADR-0014: the
 * business reached the lead, by call, email, text or meeting. A contact note
 * may be backdated with `contactedAt`, so yesterday's call logged today counts
 * from yesterday; it may not be dated after now, nor before the lead existed
 * (see contactInstant for how a bare date is read).
 *
 * `lastContactAt` only moves forward: a late entry for an older call is on the
 * timeline but leaves the clock at the newer contact it already had.
 */
export async function addLeadNote(
  ctx: PhiloTenantContext,
  id: number,
  input: NoteInput,
  actor: string,
): Promise<Result<LeadDetail, LeadError>> {
  const { db } = ctx
  if (typeof input.note !== 'string') return err('invalid_note')
  const note = input.note.trim()
  if (note.length === 0 || note.length > MAX_NOTE_LENGTH) return err('invalid_note')

  const contact = input.contact ?? undefined
  if (contact !== undefined && !(CONTACT_KINDS as readonly unknown[]).includes(contact)) {
    return err('invalid_contact_kind')
  }
  const requestedAt = contactedAtInput(input.contactedAt)
  if (requestedAt === INVALID) return err('invalid_contacted_at')
  // A time without a kind would be a contact nobody said happened.
  if (requestedAt !== undefined && contact === undefined) return err('invalid_contacted_at')
  const nextStep = parseNextStep(input.nextStep, localClock(await readTimezone(db)))
  if (nextStep === 'invalid') return err('invalid_next_step')

  const outcome = await transaction(ctx, async (tx) => {
    const [lead] = await tx
      .select({
        createdAt: leads.createdAt,
        lastContactAt: leads.lastContactAt,
        nextStepAt: leads.nextStepAt,
        nextStepNote: leads.nextStepNote,
      })
      .from(leads)
      .where(eq(leads.id, id))
      .limit(1)
    if (lead === undefined) return 'not_found' as const
    const contactedAt = contact === undefined ? undefined : contactInstant(requestedAt, lead.createdAt, new Date())
    if (contactedAt === INVALID) return 'invalid_contacted_at' as const

    await tx.insert(leadEvents)
      .values({
        leadId: id,
        type: 'note_added',
        payload: JSON.stringify(
          contactedAt === undefined ? { note } : { note, contact, contactedAt: contactedAt.toISOString() },
        ),
        actor,
      })
    if (contactedAt !== undefined && (lead.lastContactAt === null || contactedAt > lead.lastContactAt)) {
      await tx.update(leads).set({ lastContactAt: contactedAt }).where(eq(leads.id, id))
    }
    // "Called, call back Thursday" as one write — ADR-0017. Only ever what the
    // caller asked for: a contact note never clears a next step by itself.
    const nextStepChange = nextStep === undefined ? undefined : nextStepUpdate(lead, nextStep)
    if (nextStepChange !== undefined) {
      await tx.update(leads).set(nextStepChange.set).where(eq(leads.id, id))
      await recordNextStep(tx, id, nextStepChange.event, actor)
    }
    return 'added' as const
  })

  if (outcome !== 'added') return err(outcome)
  return await requireLead(db, id)
}

/**
 * Erases the lead and everything held about it — DESIGN.md (Erasure). Its
 * timeline, attachments and search row go with it by cascade and trigger, and
 * nothing is written anywhere in its place: a record of the deletion that named
 * the person would be the very thing that was asked to go.
 *
 * `secure_delete` zeroes the freed pages, but the old page images stay in the
 * WAL until a checkpoint copies the zeroed ones over the file and empties it —
 * SQLite's own checkpoints never empty it. A reader holding the WAL open (an
 * online backup) can keep that from completing, so it is retried until it does.
 */
export async function deleteLead(ctx: PhiloTenantContext, id: number, actor: string): Promise<boolean> {
  const { db } = ctx
  const deleted = await transaction(ctx, async (tx) => {
    const [row] = await tx.select({ email: leads.email }).from(leads).where(eq(leads.id, id)).limit(1)
    if (row === undefined) return false
    // Erasure reaches the review queue too — ADR-0019: mail from this address that named no lead.
    await deleteUnmatchedFrom(tx, row.email)
    return (await tx.delete(leads).where(eq(leads.id, id)).returning({ id: leads.id })).length > 0
  })
  if (!deleted) return false

  console.log(`lead ${id} deleted by ${actor}`)
  // Its files, and those held on its queued mail, went with the rows — ADR-0027.
  kickBlobDeletions(ctx)
  scrubAfterErasure(db, `lead ${id}`)
  return true
}


export interface SpamPromotion {
  lead: LeadDetail
  /**
   * True only for the call that actually flipped the flag. The pipeline
   * suppressed at intake fires on that call and no other, so promoting an
   * already-clean lead cannot send its acknowledgment a second time.
   */
  promoted: boolean
  formId: number | null
}

/**
 * Promotes a quarantined lead — DESIGN.md (Intake endpoint): the spam view's
 * "not spam" action clears the flag and fires the pipeline that was held back.
 *
 * The promotion is recorded as a note rather than an event type of its own: the
 * event types in DESIGN.md (Data model) are the contract, and a system-authored
 * note puts the same fact on the timeline without changing it.
 */
export async function clearLeadSpam(ctx: PhiloTenantContext, id: number, actor: string): Promise<Result<SpamPromotion, LeadError>> {
  const { db } = ctx
  const outcome = await transaction(ctx, async (tx) => {
    const [lead] = await tx
      .select({ isSpam: leads.isSpam, formId: leads.formId })
      .from(leads)
      .where(eq(leads.id, id))
      .limit(1)
    if (lead === undefined) return undefined
    if (!lead.isSpam) return { promoted: false, formId: lead.formId }

    // The lead reaches the funnel now, as its delayed notifications do, so its
    // stage clock starts now: a rule must not move it at the next sweep for
    // days it spent in the quarantine — ADR-0014.
    const promotedAt = new Date()
    await tx.update(leads).set({ isSpam: false, stageEnteredAt: promotedAt }).where(eq(leads.id, id))
    const [entered] = await tx.select({ stageId: leads.currentStageId }).from(leads).where(eq(leads.id, id)).limit(1)
    if (entered !== undefined) await enterStageInTx(tx, id, entered.stageId, promotedAt)
    await tx.insert(leadEvents)
      .values({
        leadId: id,
        type: 'note_added',
        payload: JSON.stringify({ note: NOT_SPAM_NOTE, system: true }),
        actor,
      })
    return { promoted: true, formId: lead.formId }
  })

  if (outcome === undefined) return err('not_found')
  const detail = await getLead(db, id)
  if (detail === undefined) return err('not_found')
  return ok({ lead: detail, promoted: outcome.promoted, formId: outcome.formId })
}
