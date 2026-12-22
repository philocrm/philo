import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { parseEvents, parseFreeBusy, readCalendar } from '../src/bookings/caldav.ts'
import { cleanupTestApps, createTestApp, setupAdmin } from './support/app.ts'

// Busy times from an outside calendar — ADR-0036, roadmap 15.3.

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
  await cleanupTestApps()
})

interface Seen {
  method: string
  authorization: string | undefined
  body: string
}

async function calendarServer(
  answer: (request: IncomingMessage, body: string) => { status: number; body?: string },
): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      seen.push({ method: request.method ?? '', authorization: request.headers.authorization, body })
      const { status, body: out } = answer(request, body)
      response.writeHead(status, { 'content-type': 'text/calendar' })
      response.end(out ?? '')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  return { url: `http://cal-user:s3cret%21@127.0.0.1:${address.port}/calendars/team/`, seen }
}

const FREEBUSY = [
  'BEGIN:VCALENDAR',
  'BEGIN:VFREEBUSY',
  'FREEBUSY;FBTYPE=BUSY:20270104T140000Z/20270104T150000Z,20270105T090000Z/PT30M',
  'FREEBUSY;FBTYPE=FREE:20270106T090000Z/20270106T100000Z',
  'END:VFREEBUSY',
  'END:VCALENDAR',
].join('\r\n')

const FROM = new Date('2027-01-01T00:00:00Z')
const TO = new Date('2027-02-01T00:00:00Z')

const recurring = (start: string, rule: string, tzid = 'America/New_York') =>
  [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:one',
    `DTSTART;TZID=${tzid}:${start}T090000`,
    'DURATION:PT30M',
    `RRULE:${rule}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
const days = (feed: string, from: string, to: string) =>
  parseEvents(feed, new Date(from), new Date(to)).map((busy) => busy.start.toISOString().slice(0, 13))

describe('parseFreeBusy', () => {
  it('reads busy periods, by end or by length, and skips free ones', () => {
    expect(parseFreeBusy(FREEBUSY)).toEqual([
      { start: new Date('2027-01-04T14:00:00Z'), end: new Date('2027-01-04T15:00:00Z') },
      { start: new Date('2027-01-05T09:00:00Z'), end: new Date('2027-01-05T09:30:00Z') },
    ])
  })
})

describe('parseEvents', () => {
  it('reads timed events on their own clock and skips free, cancelled and all-day ones', () => {
    const feed = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:a',
      'DTSTART;TZID=America/New_York:20270104T090000',
      'DTEND;TZID=America/New_York:20270104T100000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:b',
      'DTSTART:20270105T120000Z',
      'DURATION:PT45M',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:c',
      'DTSTART:20270106T120000Z',
      'DTEND:20270106T130000Z',
      'TRANSP:TRANSPARENT',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:d',
      'DTSTART:20270107T120000Z',
      'DTEND:20270107T130000Z',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:e',
      'DTSTART;VALUE=DATE:20270108',
      'DTEND;VALUE=DATE:20270109',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    expect(parseEvents(feed, FROM, TO)).toEqual([
      { start: new Date('2027-01-04T14:00:00Z'), end: new Date('2027-01-04T15:00:00Z') },
      { start: new Date('2027-01-05T12:00:00Z'), end: new Date('2027-01-05T12:45:00Z') },
    ])
  })

  it('expands a weekly meeting across a DST change, minus exceptions and moved ones', () => {
    const feed = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:standup',
      'DTSTART;TZID=America/New_York:20270301T090000',
      'DTEND;TZID=America/New_York:20270301T093000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6',
      'EXDATE;TZID=America/New_York:20270303T090000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:standup',
      'RECURRENCE-ID;TZID=America/New_York:20270308T090000',
      'DTSTART;TZID=America/New_York:20270308T110000',
      'DTEND;TZID=America/New_York:20270308T113000',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    const starts = parseEvents(feed, new Date('2027-03-01T00:00:00Z'), new Date('2027-04-01T00:00:00Z'))
      .map((busy) => busy.start.toISOString())
      .toSorted()
    expect(starts).toEqual([
      '2027-03-01T14:00:00.000Z', // EST
      '2027-03-08T16:00:00.000Z', // moved to 11:00
      '2027-03-10T14:00:00.000Z', // still EST: clocks change on March 14 in 2027
      '2027-03-15T13:00:00.000Z', // EDT: still 9:00 on the wall
      '2027-03-17T13:00:00.000Z',
    ])
  })

  it('still finds a daily meeting that began many years ago', () => {
    expect(days(recurring('20150105', 'FREQ=DAILY'), '2027-01-04T00:00:00Z', '2027-01-06T00:00:00Z')).toEqual([
      '2027-01-04T14',
      '2027-01-05T14',
    ])
    expect(
      days(recurring('20150105', 'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR'), '2027-01-02T00:00:00Z', '2027-01-05T00:00:00Z'),
    ).toEqual(['2027-01-04T14'])
  })

  it('ends on a rule it cannot follow instead of looping', () => {
    expect(days(recurring('20270104', 'FREQ=WEEKLY;BYDAY=XX'), '2027-01-01T00:00:00Z', '2027-01-12T00:00:00Z')).toEqual([
      '2027-01-04T14',
      '2027-01-11T14',
    ])
    expect(
      days(recurring('20270104', 'FREQ=DAILY;INTERVAL=999999999'), '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'),
    ).toEqual(['2027-01-04T14'])
  })

  it('counts weeks from Monday, as every second week does, and stops after an UNTIL date', () => {
    // Tuesday the 5th, then the Sunday that ends that same week, then two weeks on.
    expect(
      days(recurring('20270105', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU'), '2027-01-01T00:00:00Z', '2027-01-26T00:00:00Z'),
    ).toEqual(['2027-01-05T14', '2027-01-10T14', '2027-01-19T14', '2027-01-24T14'])
    expect(
      days(recurring('20270104', 'FREQ=DAILY;UNTIL=20270106'), '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'),
    ).toEqual(['2027-01-04T14', '2027-01-05T14', '2027-01-06T14'])
  })

  it('reads the time zone names Outlook writes', () => {
    expect(
      days(recurring('20270104', 'FREQ=DAILY;COUNT=1', 'Eastern Standard Time'), '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'),
    ).toEqual(['2027-01-04T14'])
  })
})

describe('readCalendar', () => {
  it('asks a CalDAV server for free/busy with Basic auth', async () => {
    const calendar = await calendarServer((request) =>
      request.method === 'REPORT' ? { status: 200, body: FREEBUSY } : { status: 405 },
    )
    const busy = await readCalendar(calendar.url, FROM, TO, {})
    expect(busy).toHaveLength(2)
    expect(calendar.seen).toHaveLength(1)
    expect(calendar.seen[0]!.authorization).toBe(`Basic ${Buffer.from('cal-user:s3cret!').toString('base64')}`)
    expect(calendar.seen[0]!.body).toContain('<C:time-range start="20270101T000000Z" end="20270201T000000Z"/>')
  })

  it('falls back to reading an iCalendar feed', async () => {
    const feed = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'DTSTART:20270104T140000Z',
      'DTEND:20270104T150000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
    const calendar = await calendarServer((request) =>
      request.method === 'GET' ? { status: 200, body: feed } : { status: 405 },
    )
    expect(await readCalendar(calendar.url, FROM, TO, {})).toEqual([
      { start: new Date('2027-01-04T14:00:00Z'), end: new Date('2027-01-04T15:00:00Z') },
    ])
    expect(calendar.seen.map((one) => one.method)).toEqual(['REPORT', 'GET'])
  })

  it('refuses a link-local address, where cloud metadata answers', async () => {
    await expect(readCalendar('http://169.254.169.254/latest/', FROM, TO, {})).rejects.toThrow('address not allowed')
  })
})

describe('booking page with a calendar', () => {
  it('leaves out times the calendar is busy, and books on when it cannot be read', async () => {
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const stamp = day.replaceAll('-', '')
    let up = true
    const calendar = await calendarServer((request) =>
      !up
        ? { status: 500 }
        : request.method === 'REPORT'
          ? {
              status: 200,
              body: `BEGIN:VCALENDAR\r\nBEGIN:VFREEBUSY\r\nFREEBUSY:${stamp}T100000Z/${stamp}T120000Z\r\nEND:VFREEBUSY\r\nEND:VCALENDAR`,
            }
          : { status: 405 },
    )
    const logged: string[] = []
    const testApp = await createTestApp({ calendarTuning: { cacheMs: 0, log: (line) => logged.push(line) } })
    const admin = await setupAdmin(testApp)
    const funnel = (await (
      await testApp.app.request('/api/v1/funnels', { headers: { authorization: admin } })
    ).json()) as {
      funnels: { id: number }[]
    }
    const everyDay = Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map((one) => [one, ['09:00-13:00']]))
    const created = await testApp.app.request('/api/v1/booking-types', {
      method: 'POST',
      headers: { authorization: admin, 'content-type': 'application/json' },
      body: JSON.stringify({
        funnelId: funnel.funnels[0]!.id,
        slug: 'intro',
        name: 'Intro',
        durationMinutes: 60,
        availability: everyDay,
        caldavUrl: calendar.url,
      }),
    })
    expect(created.status).toBe(201)
    expect(JSON.stringify(await created.json())).not.toContain('s3cret')

    const times = async () =>
      [
        ...(await (await testApp.app.request(`/b/intro?day=${day}&tz=UTC`)).text()).matchAll(
          /name="start" value="([^"]+)"/g,
        ),
      ].map((match) => match[1]!.slice(11, 16))
    expect(await times()).toEqual(['09:00', '12:00'])
    up = false
    expect(await times()).toEqual(['09:00', '10:00', '11:00', '12:00'])
    expect(logged[0]).toMatch(/^booking type \d+: calendar at 127\.0\.0\.1:\d+ could not be read/)
    expect(logged[0]).not.toContain('s3cret')
  })
})
