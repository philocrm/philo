import { eq, sql, type SQL } from 'drizzle-orm'
import { leads } from '../db/schema.ts'
import type { LocalClock } from '../settings/zone.ts'

/**
 * A lead's next step — ADR-0017: one per lead, a local date with an optional
 * time, and a short note. Stored as the wall-clock text a person chose, in the
 * instance's time zone, so "Tuesday" stays Tuesday whatever the zone setting
 * later becomes.
 */
export const MAX_NEXT_STEP_NOTE_LENGTH = 200
/** How far from today a next step may be, either way. */
export const MAX_NEXT_STEP_YEARS = 10

/** The `nextStep=` filter values — ADR-0017. */
export const NEXT_STEP_FILTERS = ['overdue', 'due', 'set', 'none'] as const
export type NextStepFilter = (typeof NEXT_STEP_FILTERS)[number]

export interface NextStep {
  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, local to the instance. */
  at: string
  note: string | null
  /** A day-only step before today, or a timed step before now. */
  overdue: boolean
  /** Overdue, or on today. */
  due: boolean
}

/** What a write asks for: set both columns, or clear both. */
export type NextStepWrite = { at: string; note: string | null } | null

const AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/

function isRealDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function shiftYears(today: string, years: number): string {
  const year = Number(today.slice(0, 4)) + years
  return `${String(year).padStart(4, '0')}${today.slice(4)}`
}

/**
 * The `nextStep` of a write: undefined when absent, null to clear, the parsed
 * value, or 'invalid'. `at` must be a real calendar date (and time), within
 * MAX_NEXT_STEP_YEARS of today; a note needs a date, and is trimmed, with a
 * blank one stored as null. Seconds and offsets are refused: the value is a
 * wall-clock reading in the business's zone, not an instant.
 */
export function parseNextStep(raw: unknown, clock: LocalClock): NextStepWrite | undefined | 'invalid' {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid'
  const input = raw as Record<string, unknown>
  for (const key of Object.keys(input)) if (key !== 'at' && key !== 'note') return 'invalid'
  if (typeof input['at'] !== 'string') return 'invalid'
  const at = input['at'].trim()
  const match = AT_PATTERN.exec(at)
  if (match === null) return 'invalid'
  const [, year, month, day, hour, minute] = match
  if (!isRealDate(Number(year), Number(month), Number(day))) return 'invalid'
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59)) return 'invalid'
  const date = at.slice(0, 10)
  if (date < shiftYears(clock.today, -MAX_NEXT_STEP_YEARS) || date > shiftYears(clock.today, MAX_NEXT_STEP_YEARS)) {
    return 'invalid'
  }

  const rawNote = input['note']
  let note: string | null = null
  if (rawNote !== undefined && rawNote !== null) {
    if (typeof rawNote !== 'string') return 'invalid'
    const trimmed = rawNote.trim()
    if (trimmed.length > MAX_NEXT_STEP_NOTE_LENGTH) return 'invalid'
    note = trimmed.length > 0 ? trimmed : null
  }
  return { at, note }
}

/** Whether a stored value is past due — the JS twin of `overdueSql`. */
export function isOverdue(at: string, clock: LocalClock): boolean {
  return at.length === 10 ? at < clock.today : at < clock.now
}

/**
 * The lead resource's `nextStep`. A spam lead may carry one, but nothing is
 * owed to a quarantined submission, so it is never due — ADR-0017.
 */
export function toNextStep(at: string | null, note: string | null, clock: LocalClock, isSpam = false): NextStep | null {
  if (at === null) return null
  if (isSpam) return { at, note, overdue: false, due: false }
  const overdue = isOverdue(at, clock)
  return { at, note, overdue, due: overdue || at.slice(0, 10) === clock.today }
}

/**
 * Overdue in SQL. A day-only value and a timed one compare differently: as
 * text, `2026-12-06` sorts before `2026-12-06T09:00`, so comparing a day-only
 * step against `now` would make it overdue on its own day.
 */
function overdueSql(clock: LocalClock): SQL {
  return sql`(length(${leads.nextStepAt}) = 10 AND ${leads.nextStepAt} < ${clock.today}) OR (length(${leads.nextStepAt}) = 16 AND ${leads.nextStepAt} < ${clock.now})`
}

/** Due: overdue, or on today — so anything whose day is today or earlier. */
function dueSql(clock: LocalClock): SQL {
  return sql`substr(${leads.nextStepAt}, 1, 10) <= ${clock.today}`
}

/** `nextStep=`. Spam is never due or overdue, as on the resource. */
export function nextStepCondition(filter: NextStepFilter, clock: LocalClock): SQL {
  switch (filter) {
    case 'overdue':
      return sql`(${eq(leads.isSpam, false)} AND ${leads.nextStepAt} IS NOT NULL AND (${overdueSql(clock)}))`
    case 'due':
      return sql`(${eq(leads.isSpam, false)} AND ${leads.nextStepAt} IS NOT NULL AND ${dueSql(clock)})`
    case 'set':
      return sql`${leads.nextStepAt} IS NOT NULL`
    case 'none':
      return sql`${leads.nextStepAt} IS NULL`
  }
}
