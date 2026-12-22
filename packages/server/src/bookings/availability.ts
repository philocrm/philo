import { wallDate, wallTime } from '../settings/zone.ts'

/**
 * Weekly hours and the slots they make — ADR-0036. Windows are on the
 * business's clock; slots are instants.
 */

/** Weekday (0 Sunday to 6 Saturday) to windows like `09:00-12:00`. */
export type Availability = Record<string, string[]>

const WINDOW = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-4]):([0-5]\d)$/
const MAX_WINDOWS_PER_DAY = 6

export interface Window {
  start: number
  end: number
}

/** Minutes after midnight, or undefined for a malformed or empty window. */
export function parseWindow(raw: string): Window | undefined {
  const match = WINDOW.exec(raw)
  if (match === null) return undefined
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  if (end > 24 * 60 || end <= start) return undefined
  return { start, end }
}

/** A checked copy, or undefined when anything in it is wrong. */
export function readAvailability(input: unknown): Availability | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const result: Availability = {}
  for (const [day, windows] of Object.entries(input)) {
    if (!/^[0-6]$/.test(day)) return undefined
    if (!Array.isArray(windows) || windows.length > MAX_WINDOWS_PER_DAY) return undefined
    const parsed = windows.map((window) => (typeof window === 'string' ? parseWindow(window) : undefined))
    if (parsed.some((window) => window === undefined)) return undefined
    const sorted = (parsed as Window[]).toSorted((a, b) => a.start - b.start)
    if (sorted.some((window, index) => index > 0 && window.start < sorted[index - 1]!.end)) return undefined
    if (windows.length > 0) result[day] = windows as string[]
  }
  return result
}

/** Monday to Friday, nine to five. */
export const DEFAULT_AVAILABILITY: Availability = {
  '1': ['09:00-17:00'],
  '2': ['09:00-17:00'],
  '3': ['09:00-17:00'],
  '4': ['09:00-17:00'],
  '5': ['09:00-17:00'],
}

export interface Busy {
  start: Date
  end: Date
}

export interface SlotRules {
  availability: Availability
  durationMinutes: number
  bufferMinutes: number
  minNoticeMinutes: number
  horizonDays: number
}

function overlaps(start: number, end: number, busy: readonly Busy[], buffer: number): boolean {
  return busy.some((block) => start < block.end.getTime() + buffer && end > block.start.getTime() - buffer)
}

/** Every open start from now to the horizon, in order. */
export function openSlots(rules: SlotRules, timezone: string, now: Date, busy: readonly Busy[]): Date[] {
  const duration = rules.durationMinutes * 60_000
  const buffer = rules.bufferMinutes * 60_000
  const earliest = now.getTime() + rules.minNoticeMinutes * 60_000
  const today = wallDate(timezone, now)
  const slots: Date[] = []
  for (let offset = 0; offset <= rules.horizonDays; offset++) {
    const date = wallDate(timezone, wallTime(timezone, today.year, today.month, today.day + offset, 12, 0))
    for (const raw of rules.availability[String(date.weekday)] ?? []) {
      const window = parseWindow(raw)
      if (window === undefined) continue
      for (let minute = window.start; minute + rules.durationMinutes <= window.end; minute += rules.durationMinutes) {
        const start = wallTime(timezone, date.year, date.month, date.day, Math.floor(minute / 60), minute % 60)
        const at = start.getTime()
        if (at < earliest) continue
        if (overlaps(at, at + duration, busy, buffer)) continue
        slots.push(start)
      }
    }
  }
  return slots
}
