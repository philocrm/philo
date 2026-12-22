import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm'
import { intakeForms, leadEvents, leads, siteVisits } from '../db/schema.ts'
import { listFields, type FieldDefinition } from '../fields/service.ts'
import { parseAttribution, type Attribution } from '../intake/attribution.ts'
import { err, ok, type Result } from '../result.ts'
import { localClock, localDayBounds, readTimezone } from '../settings/zone.ts'
import { listStages, type StageRecord } from '../stages/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

// Funnel reports — ADR-0031. Computed on read from lead rows and their
// `stage_changed` events, so the numbers always agree with the timeline and
// the board. Medians and percentiles are worked out here, not in SQL, so the
// report reads the same on SQLite and Postgres.

export type ReportError = 'not_found' | 'invalid_range' | 'invalid_target' | 'invalid_by' | 'invalid_model'

export const REPORT_BREAKDOWNS = ['form', 'utm_source', 'utm_medium', 'utm_campaign', 'platform'] as const
export type ReportBreakdown = (typeof REPORT_BREAKDOWNS)[number]

/**
 * How a lead's credit is split among its touches — ADR-0037. `lead` reads the
 * attribution the lead arrived with; the others read the lead's visits to
 * the operator's site before it became a lead, falling back to `lead` for one
 * with none. `form` has no touches, so it always reads the lead.
 */
export const REPORT_MODELS = ['lead', 'first_touch', 'last_touch', 'linear'] as const
export type ReportModel = (typeof REPORT_MODELS)[number]

/** The longest range one report covers, in days. */
export const MAX_REPORT_DAYS = 366
/** The range a report covers when none is given, ending today. */
export const DEFAULT_REPORT_DAYS = 90
/** Groups listed by name; the rest fold into `(other)`. */
export const MAX_REPORT_GROUPS = 25

export const NONE_GROUP = '(none)'
export const OTHER_GROUP = '(other)'
export const NO_FORM_GROUP = 'no form'
export const NO_ANSWER = '(no answer)'

export interface ReportQuery {
  from?: string | undefined
  to?: string | undefined
  target?: string | undefined
  by?: string | undefined
  model?: string | undefined
}

export interface StayStats {
  /** Stays that ended with a move out. */
  finished: number
  medianSeconds: number | null
  p90Seconds: number | null
  /** Stays still running: the lead is in the stage now. */
  open: number
  openMedianSeconds: number | null
}

export interface StageReport {
  id: number
  name: string
  isTerminal: boolean
  /** Cohort leads that have ever been in the stage. */
  reached: number
  /** `reached` over the cohort, 0 to 1. */
  reachedShare: number
  /** Cohort leads in the stage now. */
  current: number
  timeInStage: StayStats
}

export interface ReportGroup {
  value: string
  /** Whole leads, or with `linear`, credit shared among each lead's touches (two decimals). */
  leads: number
  /** Null without a `target`. */
  reachedTarget: number | null
  share: number | null
}

export interface CloseReasonReport {
  stageId: number
  stageName: string
  fieldId: number
  fieldKey: string
  fieldLabel: string
  counts: { value: string; leads: number }[]
}

export interface FunnelReport {
  funnelId: number
  from: string
  to: string
  timezone: string
  generatedAt: string
  leads: number
  weeks: { start: string; leads: number; partial: boolean }[]
  stages: StageReport[]
  moves: { person: number; rule: number; agent: number; system: number }
  breakdown: {
    by: ReportBreakdown
    model: ReportModel
    target: { id: number; name: string } | null
    groups: ReportGroup[]
  }
  closeReasons: CloseReasonReport[]
}

const DAY_MS = 86_400_000

/** `YYYY-MM-DD` as a day number, counted in whole UTC days; calendar arithmetic only. */
function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS)
}

function dayText(dayNum: number): string {
  return new Date(dayNum * DAY_MS).toISOString().slice(0, 10)
}

/** The Monday that starts `dayNum`'s ISO week. */
function weekStart(dayNum: number): number {
  // Day 0 (1970-01-01) was a Thursday: Monday is 3 days before it.
  const weekday = (((dayNum + 3) % 7) + 7) % 7
  return dayNum - weekday
}

/** Nearest-rank percentile of an ascending list; `p` from 0 to 1. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
}

function share(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 10_000) / 10_000
}

function actorKind(actor: string): keyof FunnelReport['moves'] {
  if (actor.startsWith('user:')) return 'person'
  if (actor.startsWith('rule:')) return 'rule'
  if (actor.startsWith('api_key:') || actor.startsWith('oauth:') || actor.startsWith('ai:')) return 'agent'
  return 'system'
}

function platformOf(attribution: Attribution): string {
  if (attribution.fbclid !== undefined) return 'Meta'
  if (attribution.gclid !== undefined || attribution.gbraid !== undefined || attribution.wbraid !== undefined) {
    return 'Google'
  }
  if (attribution.ttclid !== undefined) return 'TikTok'
  if (attribution.liFatId !== undefined) return 'LinkedIn'
  return 'none'
}

function stageIdOf(raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const id = (raw as Record<string, unknown>).id
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : undefined
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim().length === 0)
}

/** A field value as the close-reason counts read it: one label per choice. */
function answersOf(field: FieldDefinition, value: unknown): string[] {
  if (blank(value)) return []
  const labelOf = (choice: string) => field.options.find((option) => option.value === choice)?.label ?? choice
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0).map(labelOf)
  }
  if (typeof value === 'string') return [field.type === 'select' ? labelOf(value) : value]
  return [String(value)]
}

interface Range {
  from: string
  to: string
  start: Date
  end: Date
}

function readRange(query: ReportQuery, timezone: string, now: Date): Range | undefined {
  const today = localClock(timezone, now).today
  const to = query.to ?? today
  const last = localDayBounds(to, timezone)
  if (last === undefined) return undefined
  const toNum = dayNumber(to)
  const from = query.from ?? dayText(toNum - (DEFAULT_REPORT_DAYS - 1))
  const first = localDayBounds(from, timezone)
  if (first === undefined) return undefined
  const days = toNum - dayNumber(from) + 1
  if (days < 1 || days > MAX_REPORT_DAYS) return undefined
  return { from, to, start: first.start, end: last.end }
}

function readModel(raw: string | undefined): ReportModel | undefined {
  if (raw === undefined) return 'lead'
  return (REPORT_MODELS as readonly string[]).includes(raw) ? (raw as ReportModel) : undefined
}

/** A lead's credit by touch: each attribution with its share of the one lead. */
function creditsOf(lead: CohortLead, model: ReportModel, by: ReportBreakdown): [Attribution, number][] {
  const touches = lead.touches
  if (model === 'lead' || by === 'form' || touches.length === 0) return [[lead.attribution, 1]]
  if (model === 'first_touch') return [[touches[0]!, 1]]
  if (model === 'last_touch') return [[touches.at(-1)!, 1]]
  return touches.map((touch) => [touch, 1 / touches.length])
}

function twoPlaces(value: number): number {
  return Math.round(value * 100) / 100
}

function readBreakdown(raw: string | undefined): ReportBreakdown | undefined {
  if (raw === undefined) return 'form'
  return (REPORT_BREAKDOWNS as readonly string[]).includes(raw) ? (raw as ReportBreakdown) : undefined
}

interface CohortLead {
  id: number
  formId: number | null
  currentStageId: number
  createdAt: Date
  attribution: Attribution
  /** The attribution of each visit before the lead was created, oldest first. */
  touches: Attribution[]
  fieldValues: Record<string, unknown>
  /** Moves in order. */
  moves: { from: number | undefined; to: number | undefined; actor: string; at: Date }[]
}

/** The stays of one lead, in order: which stage, from when, until when (undefined while open). */
function staysOf(lead: CohortLead): { stageId: number; start: Date; end: Date | undefined }[] {
  const stays: { stageId: number; start: Date; end: Date | undefined }[] = []
  let stageId: number | undefined = lead.moves[0]?.from ?? lead.currentStageId
  let start = lead.createdAt
  for (const move of lead.moves) {
    if (stageId !== undefined) stays.push({ stageId, start, end: move.at })
    stageId = move.to
    start = move.at
  }
  if (stageId !== undefined) stays.push({ stageId, start, end: undefined })
  return stays
}

/**
 * One funnel's report over a range of days — ADR-0031. The cohort is the
 * funnel's leads created in the range, spam left out; a lead belongs to the
 * funnel it entered, even if it was moved to another later.
 */
export async function funnelReport(
  ctx: PhiloTenantContext,
  funnelId: number,
  query: ReportQuery,
  now: Date = new Date(),
): Promise<Result<FunnelReport, ReportError>> {
  const { db } = ctx
  const stageResult = await listStages(ctx, funnelId)
  if (!stageResult.ok) return err('not_found')
  const stageList: StageRecord[] = stageResult.value
  const fieldResult = await listFields(ctx, funnelId)
  if (!fieldResult.ok) return err('not_found')
  const fields = fieldResult.value

  const timezone = await readTimezone(db)
  const range = readRange(query, timezone, now)
  if (range === undefined) return err('invalid_range')
  const by = readBreakdown(query.by)
  if (by === undefined) return err('invalid_by')
  const model = readModel(query.model)
  if (model === undefined) return err('invalid_model')
  let target: StageRecord | undefined
  if (query.target !== undefined) {
    const targetId = /^\d{1,15}$/.test(query.target) ? Number(query.target) : NaN
    target = stageList.find((stage) => stage.id === targetId)
    if (target === undefined) return err('invalid_target')
  }

  const inRange = and(gte(leads.createdAt, range.start), lte(leads.createdAt, range.end), eq(leads.isSpam, false))
  const leadRows = await db
    .select({
      id: leads.id,
      formId: leads.formId,
      currentStageId: leads.currentStageId,
      createdAt: leads.createdAt,
      attribution: leads.attribution,
      fieldValues: leads.fieldValues,
    })
    .from(leads)
    .where(inRange)
  const moveRows = await db
    .select({
      leadId: leadEvents.leadId,
      payload: leadEvents.payload,
      actor: leadEvents.actor,
      at: leadEvents.createdAt,
    })
    .from(leadEvents)
    .innerJoin(leads, eq(leads.id, leadEvents.leadId))
    .where(and(inRange, eq(leadEvents.type, 'stage_changed')))
    .orderBy(asc(leadEvents.leadId), asc(leadEvents.createdAt), asc(leadEvents.id))

  const movesByLead = new Map<number, CohortLead['moves']>()
  for (const row of moveRows) {
    const payload = parseObject(row.payload)
    const list = movesByLead.get(row.leadId) ?? []
    list.push({ from: stageIdOf(payload.from), to: stageIdOf(payload.to), actor: row.actor, at: row.at })
    movesByLead.set(row.leadId, list)
  }

  // Visits before each lead was created: the touches the models read.
  const touchesByLead = new Map<number, Attribution[]>()
  if (model !== 'lead' && by !== 'form' && leadRows.length > 0) {
    const createdAt = new Map(leadRows.map((row) => [row.id, row.createdAt.getTime()]))
    const ids = leadRows.map((row) => row.id)
    for (let at = 0; at < ids.length; at += 500) {
      const visits = await db
        .select({ leadId: siteVisits.leadId, startedAt: siteVisits.startedAt, attribution: siteVisits.attribution })
        .from(siteVisits)
        .where(inArray(siteVisits.leadId, ids.slice(at, at + 500)))
        .orderBy(asc(siteVisits.startedAt), asc(siteVisits.id))
      for (const visit of visits) {
        if (visit.leadId === null || visit.startedAt.getTime() > (createdAt.get(visit.leadId) ?? 0)) continue
        const list = touchesByLead.get(visit.leadId) ?? []
        list.push(parseAttribution(visit.attribution))
        touchesByLead.set(visit.leadId, list)
      }
    }
  }

  const stageIds = new Set(stageList.map((stage) => stage.id))
  const cohort: CohortLead[] = []
  for (const row of leadRows) {
    const moves = movesByLead.get(row.id) ?? []
    const entered = moves[0]?.from ?? row.currentStageId
    if (!stageIds.has(entered)) continue
    cohort.push({
      id: row.id,
      formId: row.formId,
      currentStageId: row.currentStageId,
      createdAt: row.createdAt,
      attribution: parseAttribution(row.attribution),
      touches: touchesByLead.get(row.id) ?? [],
      fieldValues: parseObject(row.fieldValues),
      moves,
    })
  }

  // New leads by ISO week, in the business's time zone.
  const fromNum = dayNumber(range.from)
  const toNum = dayNumber(range.to)
  const weekCounts = new Map<number, number>()
  for (let week = weekStart(fromNum); week <= toNum; week += 7) weekCounts.set(week, 0)
  for (const lead of cohort) {
    const week = weekStart(dayNumber(localClock(timezone, lead.createdAt).today))
    weekCounts.set(week, (weekCounts.get(week) ?? 0) + 1)
  }
  const weeks = [...weekCounts.entries()].map(([week, count]) => ({
    start: dayText(week),
    leads: count,
    partial: week < fromNum || week + 6 > toNum,
  }))

  // Stages: reached, in now, and time in stage.
  const reached = new Map<number, Set<number>>()
  const finished = new Map<number, number[]>()
  const open = new Map<number, number[]>()
  const moves = { person: 0, rule: 0, agent: 0, system: 0 }
  for (const lead of cohort) {
    for (const stay of staysOf(lead)) {
      if (!stageIds.has(stay.stageId)) continue
      const leadsIn = reached.get(stay.stageId) ?? new Set<number>()
      leadsIn.add(lead.id)
      reached.set(stay.stageId, leadsIn)
      const bucket = stay.end === undefined ? open : finished
      const seconds = Math.max(0, Math.round(((stay.end ?? now).getTime() - stay.start.getTime()) / 1000))
      const list = bucket.get(stay.stageId) ?? []
      list.push(seconds)
      bucket.set(stay.stageId, list)
    }
    for (const move of lead.moves) moves[actorKind(move.actor)] += 1
  }
  const stagesOut: StageReport[] = stageList.map((stage) => {
    const done = (finished.get(stage.id) ?? []).toSorted((a, b) => a - b)
    const running = (open.get(stage.id) ?? []).toSorted((a, b) => a - b)
    const count = reached.get(stage.id)?.size ?? 0
    return {
      id: stage.id,
      name: stage.name,
      isTerminal: stage.isTerminal,
      reached: count,
      reachedShare: share(count, cohort.length),
      current: cohort.filter((lead) => lead.currentStageId === stage.id).length,
      timeInStage: {
        finished: done.length,
        medianSeconds: percentile(done, 0.5),
        p90Seconds: percentile(done, 0.9),
        open: running.length,
        openMedianSeconds: percentile(running, 0.5),
      },
    }
  })

  // Breakdown, with conversion to the target stage.
  const formIds = [...new Set(cohort.map((lead) => lead.formId).filter((id): id is number => id !== null))]
  const formNames = new Map<number, string>()
  if (formIds.length > 0) {
    for (const form of await db.select({ id: intakeForms.id, name: intakeForms.name }).from(intakeForms)) {
      formNames.set(form.id, form.name)
    }
  }
  const groupOf = (lead: CohortLead, attribution: Attribution): string => {
    switch (by) {
      case 'form':
        return lead.formId === null ? NO_FORM_GROUP : (formNames.get(lead.formId) ?? `form ${lead.formId}`)
      case 'platform':
        return platformOf(attribution)
      case 'utm_source':
        return attribution.utmSource ?? NONE_GROUP
      case 'utm_medium':
        return attribution.utmMedium ?? NONE_GROUP
      case 'utm_campaign':
        return attribution.utmCampaign ?? NONE_GROUP
    }
  }
  const tally = new Map<string, { leads: number; reached: number }>()
  const reachedTarget = target === undefined ? undefined : (reached.get(target.id) ?? new Set<number>())
  for (const lead of cohort) {
    for (const [attribution, credit] of creditsOf(lead, model, by)) {
      const key = groupOf(lead, attribution)
      const entry = tally.get(key) ?? { leads: 0, reached: 0 }
      entry.leads += credit
      if (reachedTarget?.has(lead.id) === true) entry.reached += credit
      tally.set(key, entry)
    }
  }
  const ranked = [...tally.entries()].toSorted((a, b) => b[1].leads - a[1].leads || a[0].localeCompare(b[0]))
  const kept = ranked.slice(0, MAX_REPORT_GROUPS)
  const rest = ranked.slice(MAX_REPORT_GROUPS)
  if (rest.length > 0) {
    kept.push([
      OTHER_GROUP,
      rest.reduce((sum, [, entry]) => ({ leads: sum.leads + entry.leads, reached: sum.reached + entry.reached }), {
        leads: 0,
        reached: 0,
      }),
    ])
  }
  const groups: ReportGroup[] = kept.map(([value, entry]) => ({
    value,
    leads: twoPlaces(entry.leads),
    reachedTarget: target === undefined ? null : twoPlaces(entry.reached),
    share: target === undefined ? null : share(entry.reached, entry.leads),
  }))

  // Close reasons: terminal stages that ask for a field — ADR-0024.
  const closeReasons: CloseReasonReport[] = []
  for (const stage of stageList) {
    if (!stage.isTerminal || stage.askFieldId === null) continue
    const field = fields.find((candidate) => candidate.id === stage.askFieldId)
    if (field === undefined) continue
    const counts = new Map<string, number>()
    for (const lead of cohort) {
      if (lead.currentStageId !== stage.id) continue
      const answers = answersOf(field, lead.fieldValues[field.key])
      for (const answer of answers.length === 0 ? [NO_ANSWER] : answers) {
        counts.set(answer, (counts.get(answer) ?? 0) + 1)
      }
    }
    closeReasons.push({
      stageId: stage.id,
      stageName: stage.name,
      fieldId: field.id,
      fieldKey: field.key,
      fieldLabel: field.label,
      counts: [...counts.entries()]
        .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({ value, leads: count })),
    })
  }

  return ok({
    funnelId,
    from: range.from,
    to: range.to,
    timezone,
    generatedAt: now.toISOString(),
    leads: cohort.length,
    weeks,
    stages: stagesOut,
    moves,
    breakdown: { by, model, target: target === undefined ? null : { id: target.id, name: target.name }, groups },
    closeReasons,
  })
}
