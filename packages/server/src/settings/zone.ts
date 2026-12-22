import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { settings } from '../db/schema.ts'
import { perTenant } from '../db/dialect.ts'

/**
 * The business's time zone — ADR-0017. It decides which next steps are due and
 * overdue, and when the daily digest goes out. It changes what is due, never
 * what is stored: a next step is kept as the local wall-clock text a person
 * chose.
 */
export const DEFAULT_TIMEZONE = 'UTC'

const TIMEZONE_KEY = 'schedule.timezone'
const DIGEST_HOUR_KEY = 'schedule.digest_hour'
/** The local date the digest last went out — so a restart does not send it twice. */
const DIGEST_SENT_KEY = 'schedule.digest_last_sent'

/** When the daily follow-up digest goes out, as a local hour — ADR-0017. */
export const DEFAULT_DIGEST_HOUR = 8

/** True for a zone name this runtime's Intl knows (IANA names, plus `UTC`). */
export function isTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) return false
  try {
    clockFormat(value)
    return true
  } catch {
    return false
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()

/**
 * The formatter that reads `timezone`'s wall clock. Building one is far slower
 * than using it, and a booking page reads the clock thousands of times, so each
 * zone's is kept. Throws for a zone this runtime does not know.
 */
function clockFormat(timezone: string): Intl.DateTimeFormat {
  let format = formats.get(timezone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    // Visitors name their own zone, in any letter case, so the map needs a bound.
    if (formats.size >= 500) formats.clear()
    formats.set(timezone, format)
  }
  return format
}

/**
 * The stored zone, or UTC. A stored name this runtime no longer knows (a zone
 * retired from a later tz database) reads as UTC rather than failing every
 * lead read.
 */
export async function readTimezone(db: Db): Promise<string> {
  const value = await readSetting(db, TIMEZONE_KEY)
  return value !== undefined && isTimezone(value) ? value : DEFAULT_TIMEZONE
}

async function readSetting(db: Db, key: string): Promise<string | undefined> {
  return (await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).limit(1))[0]?.value
}

async function writeSetting(db: Db, key: string, value: string): Promise<void> {
  await db.insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
}

export async function writeTimezone(db: Db, timezone: string): Promise<void> {
  await writeSetting(db, TIMEZONE_KEY, timezone)
}

export function isDigestHour(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23
}

export async function readDigestHour(db: Db): Promise<number> {
  const stored = await readSetting(db, DIGEST_HOUR_KEY)
  const hour = Number(stored)
  return stored !== undefined && isDigestHour(hour) ? hour : DEFAULT_DIGEST_HOUR
}

export async function writeDigestHour(db: Db, hour: number): Promise<void> {
  await writeSetting(db, DIGEST_HOUR_KEY, String(hour))
}

export async function readDigestLastSent(db: Db): Promise<string | undefined> {
  return await readSetting(db, DIGEST_SENT_KEY)
}

export async function writeDigestLastSent(db: Db, today: string): Promise<void> {
  await writeSetting(db, DIGEST_SENT_KEY, today)
}

/** What `/settings/schedule` reads and writes. */
export interface Schedule {
  timezone: string
  digestHour: number
}

export async function readSchedule(db: Db): Promise<Schedule> {
  return { timezone: await readTimezone(db), digestHour: await readDigestHour(db) }
}

/** "Now" as the business's wall clock reads it. */
export interface LocalClock {
  /** `YYYY-MM-DD`. */
  today: string
  /** `YYYY-MM-DDTHH:MM`. */
  now: string
  /** The local hour, 0 to 23. */
  hour: number
}

export function localClock(timezone: string, at: Date = new Date()): LocalClock {
  const parts = clockFormat(timezone).formatToParts(at)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '00'
  const today = `${part('year')}-${part('month')}-${part('day')}`
  const hour = part('hour')
  return { today, now: `${today}T${hour}:${part('minute')}`, hour: Number(hour) }
}

/** How far `timezone`'s wall clock is ahead of UTC at `at`, in milliseconds. */
function zoneOffset(timezone: string, at: number): number {
  const parts = clockFormat(timezone).formatToParts(new Date(at))
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'))
  return wall - Math.floor(at / 1000) * 1000
}

/**
 * A `YYYY-MM-DD` day on the business's clock as the instants it spans: its
 * first millisecond and its last. A date-only bound means the whole day, there
 * — the way the lead list's search box reads `after:` and `before:`. Undefined
 * for text that is not a real calendar day.
 */
export function localDayBounds(day: string, timezone: string): { start: Date; end: Date } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (match === null) return undefined
  const [year, month, date] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])]
  const check = new Date(Date.UTC(year, month, date))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== date) return undefined
  const start = wallTime(timezone, year, month, date, 0, 0)
  const next = wallTime(timezone, year, month, date + 1, 0, 0)
  return { start, end: new Date(next.getTime() - 1) }
}

/** Monday to Friday, 9:00 to 17:00 on the business's clock — ADR-0035. */
export const BUSINESS_HOURS = { start: 9, end: 17 } as const

/** `at` itself when it falls in business hours, otherwise the next opening. */
export function nextBusinessTime(timezone: string, at: Date): Date {
  let t = at.getTime()
  // A Friday evening reaches Monday in three steps; eight is room to spare.
  for (let step = 0; step < 8; step++) {
    const wall = new Date(t + zoneOffset(timezone, t))
    const weekday = wall.getUTCDay()
    const hour = wall.getUTCHours()
    const workday = weekday >= 1 && weekday <= 5
    if (workday && hour >= BUSINESS_HOURS.start && hour < BUSINESS_HOURS.end) return new Date(t)
    const sameDay = workday && hour < BUSINESS_HOURS.start
    const day = wall.getUTCDate() + (sameDay ? 0 : 1)
    t = wallTime(timezone, wall.getUTCFullYear(), wall.getUTCMonth(), day, BUSINESS_HOURS.start, 0).getTime()
  }
  return new Date(t)
}

/** The instant the business's wall clock reads `year-month-day hour:minute`. Day and month may overflow. */
export function wallTime(timezone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  const wall = Date.UTC(year, month, day, hour, minute)
  // Twice, so a time on the far side of a DST change lands on its own offset.
  let at = wall - zoneOffset(timezone, wall)
  at = wall - zoneOffset(timezone, at)
  return new Date(at)
}

/** The business's calendar date and weekday (0 Sunday) at `at`. */
export function wallDate(timezone: string, at: Date): { year: number; month: number; day: number; weekday: number } {
  const wall = new Date(at.getTime() + zoneOffset(timezone, at.getTime()))
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth(), day: wall.getUTCDate(), weekday: wall.getUTCDay() }
}
