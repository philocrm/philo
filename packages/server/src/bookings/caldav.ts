import { fetchGuarded, type DeliveryTuning } from '../webhooks/deliver.ts'
import { isTimezone, localClock, wallTime } from '../settings/zone.ts'
import type { Busy } from './availability.ts'
import { WINDOWS_ZONES } from './windows-zones.ts'
import type { ExternalBusy } from './service.ts'

/**
 * Busy times from a calendar outside Philo — ADR-0036, roadmap 15.3. A meeting
 * type may name one URL: a CalDAV calendar collection, asked with a
 * free-busy-query REPORT (RFC 4791 §7.10, where the server expands
 * recurrences), or an iCalendar feed (a calendar app's "secret address"),
 * read with GET when the REPORT is not answered with free/busy. Credentials
 * travel in the URL's user info and go out as Basic auth. Read-only: Philo
 * never writes to the calendar.
 *
 * A calendar that cannot be read does not stop bookings: its busy times are
 * left out, and the error is logged. Answers and failures are kept a minute,
 * so a booking page's two requests (the day list, then the booking) ask once
 * and a calendar that is down does not hold up every visitor.
 */

const MAX_BYTES = 2 * 1024 * 1024
const CACHE_MS = 60_000
const TIMEOUT_MS = 5_000
const DAY_MS = 86_400_000
/** A rule is followed at most this many days from its start: longer than any calendar that is kept. */
const MAX_RULE_DAYS = 60 * 366

export interface CalendarTuning extends DeliveryTuning {
  cacheMs?: number | undefined
  log?: ((message: string) => void) | undefined
}

/** The ExternalBusy every booking page uses unless a test supplies its own. */
export function calendarBusy(tuning: CalendarTuning = {}): ExternalBusy {
  const cache = new Map<string, { at: number; busy: Busy[] }>()
  const cacheMs = tuning.cacheMs ?? CACHE_MS
  const log = tuning.log ?? ((message: string) => console.warn(message))
  return async (type, from, to) => {
    const url = type.caldavUrl
    if (url === null || url === '') return []
    const key = `${type.id}\n${url}\n${from.toISOString().slice(0, 13)}`
    const hit = cache.get(key)
    if (hit !== undefined && Date.now() - hit.at < cacheMs) return hit.busy
    const keep = (busy: Busy[]) => {
      if (cache.size > 500) cache.clear()
      cache.set(key, { at: Date.now(), busy })
      return busy
    }
    try {
      return keep(await readCalendar(url, from, to, { timeoutMs: TIMEOUT_MS, ...tuning }))
    } catch (error) {
      // The URL may carry a password, so only the host is named.
      log(`booking type ${type.id}: calendar at ${safeHost(url)} could not be read (${(error as Error).message})`)
      return keep([])
    }
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'an invalid URL'
  }
}

export async function readCalendar(raw: string, from: Date, to: Date, tuning: DeliveryTuning): Promise<Busy[]> {
  const url = new URL(raw)
  const headers: Record<string, string> = { 'User-Agent': 'Philo calendar reader' }
  if (url.username !== '' || url.password !== '') {
    const user = decodeURIComponent(url.username)
    const pass = decodeURIComponent(url.password)
    headers['Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    url.username = ''
    url.password = ''
  }
  const report = await fetchGuarded(
    url,
    {
      method: 'REPORT',
      headers: { ...headers, 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' },
      body: freeBusyQuery(from, to),
      maxBytes: MAX_BYTES,
    },
    tuning,
  )
  if (report.status >= 200 && report.status < 300 && report.body.includes('VFREEBUSY')) {
    return clip(parseFreeBusy(report.body), from, to)
  }
  if (report.status === 401 || report.status === 403) throw new Error(`refused (${report.status})`)
  const feed = await fetchGuarded(url, { method: 'GET', headers, maxBytes: MAX_BYTES }, tuning)
  if (feed.status < 200 || feed.status >= 300) throw new Error(`status ${feed.status}`)
  if (!feed.body.includes('BEGIN:VCALENDAR')) throw new Error('not a calendar')
  return clip(feed.body.includes('VFREEBUSY') ? parseFreeBusy(feed.body) : parseEvents(feed.body, from, to), from, to)
}

function utcStamp(at: Date): string {
  return at
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

function freeBusyQuery(from: Date, to: Date): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav">
  <C:time-range start="${utcStamp(from)}" end="${utcStamp(to)}"/>
</C:free-busy-query>`
}

function clip(busy: Busy[], from: Date, to: Date): Busy[] {
  return busy.filter((range) => range.end > from && range.start < to && range.end > range.start)
}

/** Content lines with folded continuations joined — RFC 5545 §3.1. */
export function unfold(text: string): string[] {
  return text.replaceAll(/\r?\n[ \t]/g, '').split(/\r?\n/)
}

interface Property {
  name: string
  params: Record<string, string>
  value: string
}

function property(line: string): Property | undefined {
  const colon = line.indexOf(':')
  if (colon === -1) return undefined
  const [name, ...rest] = line.slice(0, colon).split(';')
  const params: Record<string, string> = {}
  for (const part of rest) {
    const equals = part.indexOf('=')
    if (equals !== -1) params[part.slice(0, equals).toUpperCase()] = part.slice(equals + 1).replaceAll('"', '')
  }
  return { name: name!.toUpperCase(), params, value: line.slice(colon + 1).trim() }
}

const STAMP = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/

/** The IANA zone a TZID names, Outlook's own names included. */
function zoneOf(tzid: string | undefined): string | undefined {
  if (tzid === undefined) return undefined
  const name = WINDOWS_ZONES[tzid] ?? tzid
  return isTimezone(name) ? name : undefined
}

/** A DATE or DATE-TIME; a floating time is read on `fallbackZone`. */
function instant(value: string, tzid: string | undefined, fallbackZone: string): Date | undefined {
  const match = STAMP.exec(value)
  if (match === null) return undefined
  const [, y, m, d, hh, mm, ss, z] = match
  if (hh === undefined) return undefined
  if (z === 'Z') return new Date(Date.UTC(+y!, +m! - 1, +d!, +hh, +mm!, +ss!))
  const zone = zoneOf(tzid) ?? fallbackZone
  return new Date(wallTime(zone, +y!, +m! - 1, +d!, +hh, +mm!).getTime() + +ss! * 1000)
}

/** ISO 8601 durations as iCalendar writes them: P1D, PT1H30M, P1W. */
function durationMs(value: string): number | undefined {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value)
  if (match === null) return undefined
  const [, sign, w, d, h, m, s] = match
  const ms = ((+(w ?? 0) * 7 + +(d ?? 0)) * 86_400 + +(h ?? 0) * 3600 + +(m ?? 0) * 60 + +(s ?? 0)) * 1000
  return sign === '-' ? -ms : ms
}

/** `FREEBUSY` periods that are not FREE — RFC 5545 §3.8.2.6. */
export function parseFreeBusy(text: string): Busy[] {
  const busy: Busy[] = []
  for (const line of unfold(text)) {
    const prop = property(line)
    if (prop?.name !== 'FREEBUSY') continue
    if ((prop.params['FBTYPE'] ?? 'BUSY').toUpperCase() === 'FREE') continue
    for (const period of prop.value.split(',')) {
      const [startText, endText] = period.split('/')
      const start = instant(startText ?? '', undefined, 'UTC')
      if (start === undefined || endText === undefined) continue
      const length = endText.startsWith('P') ? durationMs(endText) : undefined
      const end = length !== undefined ? new Date(start.getTime() + length) : instant(endText, undefined, 'UTC')
      if (end !== undefined) busy.push({ start, end })
    }
  }
  return busy
}

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/**
 * VEVENTs of a feed as busy ranges between `from` and `to`. Timed events
 * count unless marked TRANSPARENT or CANCELLED; all-day events count only when
 * marked OPAQUE, as calendar apps show them free by default. Recurrence covers
 * what feeds mostly hold: DAILY and WEEKLY with INTERVAL, COUNT, UNTIL, BYDAY,
 * and EXDATE. Moved occurrences (RECURRENCE-ID) replace the one they move.
 */
export function parseEvents(text: string, from: Date, to: Date): Busy[] {
  const events: Property[][] = []
  let current: Property[] | undefined
  for (const line of unfold(text)) {
    if (line === 'BEGIN:VEVENT') current = []
    else if (line === 'END:VEVENT') {
      if (current !== undefined) events.push(current)
      current = undefined
    } else if (current !== undefined) {
      const prop = property(line)
      if (prop !== undefined) current.push(prop)
    }
  }
  const moved = new Set<string>()
  for (const event of events) {
    const uid = event.find((prop) => prop.name === 'UID')?.value
    const recurrenceId = event.find((prop) => prop.name === 'RECURRENCE-ID')
    if (uid !== undefined && recurrenceId !== undefined) {
      const at = instant(recurrenceId.value, recurrenceId.params['TZID'], 'UTC')
      if (at !== undefined) moved.add(`${uid}\n${at.getTime()}`)
    }
  }
  const busy: Busy[] = []
  for (const event of events) {
    const get = (name: string) => event.find((prop) => prop.name === name)
    const status = get('STATUS')?.value.toUpperCase()
    const transp = get('TRANSP')?.value.toUpperCase()
    if (status === 'CANCELLED' || transp === 'TRANSPARENT') continue
    const startProp = get('DTSTART')
    if (startProp === undefined) continue
    const zone = zoneOf(startProp.params['TZID']) ?? 'UTC'
    const allDay = startProp.params['VALUE'] === 'DATE' || /^\d{8}$/.test(startProp.value)
    if (allDay && transp !== 'OPAQUE') continue
    const start = allDay
      ? instant(`${startProp.value}T000000`, zone, 'UTC')
      : instant(startProp.value, startProp.params['TZID'], 'UTC')
    if (start === undefined) continue
    const endProp = get('DTEND')
    const duration = get('DURATION')
    let length: number | undefined
    if (endProp !== undefined) {
      const end = allDay
        ? instant(`${endProp.value}T000000`, zone, 'UTC')
        : instant(endProp.value, endProp.params['TZID'], 'UTC')
      if (end !== undefined) length = end.getTime() - start.getTime()
    } else if (duration !== undefined) length = durationMs(duration.value)
    else length = allDay ? 86_400_000 : 0
    if (length === undefined || length <= 0) continue
    const rrule = get('RRULE')
    if (rrule === undefined || get('RECURRENCE-ID') !== undefined) {
      busy.push({ start, end: new Date(start.getTime() + length) })
      continue
    }
    const excluded = new Set<number>()
    for (const prop of event.filter((one) => one.name === 'EXDATE')) {
      for (const value of prop.value.split(',')) {
        const at = instant(value, prop.params['TZID'], 'UTC')
        if (at !== undefined) excluded.add(at.getTime())
      }
    }
    const uid = get('UID')?.value ?? ''
    for (const at of occurrences(rrule.value, start, zone, new Date(from.getTime() - length), to)) {
      if (excluded.has(at.getTime()) || moved.has(`${uid}\n${at.getTime()}`)) continue
      if (at.getTime() + length <= from.getTime()) continue
      busy.push({ start: at, end: new Date(at.getTime() + length) })
    }
  }
  return busy
}

/**
 * Starts of a DAILY or WEEKLY rule between `from` and `to`, on the event's own
 * clock so DST keeps the hour. Days outside that span are only counted, never
 * turned into instants, so a meeting that began years ago costs little.
 */
function occurrences(rule: string, start: Date, zone: string, from: Date, to: Date): Date[] {
  const parts = Object.fromEntries(
    rule.split(';').map((part) => {
      const [key, value] = part.split('=')
      return [key!.toUpperCase(), value ?? '']
    }),
  )
  const freq = parts['FREQ']
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return [start]
  const interval = Math.max(1, Math.floor(Number(parts['INTERVAL'] ?? 1)) || 1)
  const count = parts['COUNT'] === undefined ? Infinity : Number(parts['COUNT'])
  const until = parts['UNTIL'] === undefined ? undefined : untilOf(parts['UNTIL'], zone)
  // The start on the event's own clock, down to the minute.
  const [date, time] = localClock(zone, start).now.split('T')
  const [year, month, day] = date!.split('-').map(Number) as [number, number, number]
  const [hour, minute] = time!.split(':').map(Number) as [number, number]
  const seconds = start.getUTCSeconds()
  const firstDay = Date.UTC(year, month - 1, day)
  const startWeekday = new Date(firstDay).getUTCDay()
  const named = (parts['BYDAY'] ?? '')
    .split(',')
    .map((code) => DAY_CODES.indexOf(code.slice(-2).toUpperCase()))
    .filter((index) => index !== -1)
  // Codes this does not know count as none given: the start's own weekday.
  const days = new Set(freq === 'DAILY' ? [0, 1, 2, 3, 4, 5, 6] : [startWeekday])
  if (named.length > 0) {
    days.clear()
    for (const index of named) days.add(index)
  }
  // Which weeks INTERVAL skips depends on the day a week starts: Monday unless the rule says otherwise.
  const weekStart = Math.max(0, DAY_CODES.indexOf((parts['WKST'] ?? 'MO').toUpperCase()))
  const intoWeek = (startWeekday - weekStart + 7) % 7
  const found: Date[] = []
  let taken = 0
  for (let offset = 0; offset < MAX_RULE_DAYS && taken < count; offset++) {
    const at = firstDay + offset * DAY_MS
    // A day's slack each way: these are wall-clock days, `from` and `to` are instants.
    if (at > to.getTime() + DAY_MS) break
    const period = freq === 'DAILY' ? offset : Math.floor((offset + intoWeek) / 7)
    if (period % interval !== 0 || !days.has((startWeekday + offset) % 7)) continue
    taken++
    if (at < from.getTime() - 2 * DAY_MS) continue
    const starts = new Date(wallTime(zone, year, month - 1, day + offset, hour, minute).getTime() + seconds * 1000)
    if ((until !== undefined && starts > until) || starts > to) break
    found.push(starts)
  }
  return found
}

/** UNTIL as the last instant it allows: a date alone includes that whole day. */
function untilOf(value: string, zone: string): Date | undefined {
  return instant(/^\d{8}$/.test(value) ? `${value}T235959` : value, undefined, zone)
}
