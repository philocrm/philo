import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { openSlots } from '../src/bookings/availability.ts'
import { icsEvent } from '../src/bookings/ics.ts'
import { bookings, leadEvents, leads, stages } from '../src/db/schema.ts'
import { signFormToken, tokenSecret } from '../src/forms/token.ts'
import { ensureReplyToken } from '../src/inbound/tokens.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  settle,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// Booking links — ADR-0036, roadmap 15.1.

afterEach(async () => {
  await cleanupTestApps()
})

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

const ALL_DAY = Object.fromEntries(['0', '1', '2', '3', '4', '5', '6'].map((day) => [day, ['00:00-24:00']]))

async function setup() {
  const sender = recordingSender()
  const testApp = await createTestApp({ createEmailSender: sender.factory })
  const admin = await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email: 'host@example.com', name: 'Hana Host' })
  const user = await operatorAuth(testApp, userId)
  await configureEmail(testApp)
  const rows = await testApp.db
    .select({ id: stages.id, funnelId: stages.pipelineId })
    .from(stages)
    .orderBy(asc(stages.position), asc(stages.id))
  return { testApp, sender, admin, user, userId, funnelId: rows[0]!.funnelId, second: rows[1]!.id }
}

async function createType(testApp: TestApp, admin: string, body: Record<string, unknown>) {
  return testApp.app.request('/api/v1/booking-types', request('POST', body, admin))
}

async function firstSlot(testApp: TestApp, path: string): Promise<string> {
  const days = await (await testApp.app.request(path)).text()
  const day = /href="[^"]*day=(\d{4}-\d{2}-\d{2})/.exec(days)?.[1]
  if (day === undefined) throw new Error('no open day')
  const join = path.includes('?') ? '&' : '?'
  const page = await (await testApp.app.request(`${path}${join}day=${day}`)).text()
  const slot = /name="start" value="([^"]+)"/.exec(page)?.[1]
  if (slot === undefined) throw new Error('no open slot')
  return slot
}

async function formToken(testApp: TestApp, slug: string): Promise<string> {
  // Signed ten seconds ago, as a visitor who took their time.
  return signFormToken(await tokenSecret(testApp.db), `booking:${slug}`, new Date(Date.now() - 10_000))
}

function post(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  }
}

describe('openSlots', () => {
  const rules = {
    availability: { '1': ['09:00-11:00'] },
    durationMinutes: 60,
    bufferMinutes: 0,
    minNoticeMinutes: 0,
    horizonDays: 7,
  }
  // Sunday 2026-12-20, noon UTC.
  const now = new Date('2026-12-20T12:00:00Z')

  it('cuts windows into meetings on the business clock', () => {
    expect(openSlots(rules, 'UTC', now, []).map((slot) => slot.toISOString())).toEqual([
      '2026-12-21T09:00:00.000Z',
      '2026-12-21T10:00:00.000Z',
    ])
    expect(openSlots(rules, 'America/New_York', now, [])[0]!.toISOString()).toBe('2026-12-21T14:00:00.000Z')
  })

  it('leaves out what is too soon, booked, or inside a buffer', () => {
    const soon = { ...rules, minNoticeMinutes: 22 * 60 }
    expect(openSlots(soon, 'UTC', now, []).map((slot) => slot.toISOString())).toEqual(['2026-12-21T10:00:00.000Z'])
    const busy = [{ start: new Date('2026-12-21T08:00:00Z'), end: new Date('2026-12-21T08:45:00Z') }]
    expect(openSlots(rules, 'UTC', now, busy)).toHaveLength(2)
    expect(openSlots({ ...rules, bufferMinutes: 30 }, 'UTC', now, busy).map((slot) => slot.toISOString())).toEqual([
      '2026-12-21T10:00:00.000Z',
    ])
  })
})

describe('icsEvent', () => {
  it('escapes text and folds long lines', () => {
    const ics = icsEvent({
      method: 'REQUEST',
      uid: 'u1@philo',
      sequence: 0,
      start: new Date('2026-12-21T09:00:00Z'),
      end: new Date('2026-12-21T10:00:00Z'),
      summary: 'Intro call; with Example, Co',
      location: 'x'.repeat(100),
      description: '',
      organizer: { name: 'Example "Co"', email: 'no-reply@example.com' },
      attendees: [{ name: 'Dana', email: 'dana@example.com' }],
      now: new Date('2026-12-20T00:00:00Z'),
    })
    expect(ics).toContain('SUMMARY:Intro call\\; with Example\\, Co\r\n')
    expect(ics).toContain('DTSTART:20261221T090000Z\r\n')
    expect(ics).toContain('ORGANIZER;CN="Example Co":mailto:no-reply@example.com')
    expect(ics.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true)
  })
})

describe('meeting types', () => {
  it('lets an admin create and edit a type, and refuses bad input', async () => {
    const { testApp, admin, user, funnelId, second } = await setup()
    const res = await createType(testApp, admin, { funnelId, slug: 'intro', name: 'Intro call', durationMinutes: 30 })
    expect(res.status).toBe(201)
    const { type } = (await res.json()) as { type: { id: number; url: string; availability: Record<string, string[]> } }
    expect(type.url).toBe('http://localhost:3000/b/intro')
    expect(type.availability['1']).toEqual(['09:00-17:00'])

    expect(
      (await createType(testApp, admin, { funnelId, slug: 'intro', name: 'Again', durationMinutes: 30 })).status,
    ).toBe(409)
    expect(
      (await createType(testApp, admin, { funnelId, slug: 'Bad Slug', name: 'x', durationMinutes: 30 })).status,
    ).toBe(400)
    const overlapping = await testApp.app.request(
      `/api/v1/booking-types/${type.id}`,
      request('PATCH', { availability: { '1': ['09:00-12:00', '11:00-13:00'] } }, admin),
    )
    expect(await overlapping.json()).toEqual({ error: 'invalid_availability' })
    const patched = await testApp.app.request(
      `/api/v1/booking-types/${type.id}`,
      request('PATCH', { stageId: second, caldavUrl: 'https://user:secret@cal.example.com/free' }, admin),
    )
    const body = (await patched.json()) as { type: Record<string, unknown> }
    expect(body.type).toMatchObject({ stageId: second, caldavSet: true })
    expect(JSON.stringify(body)).not.toContain('secret')

    const list = await testApp.app.request('/api/v1/booking-types', request('GET', undefined, user))
    expect(((await list.json()) as { types: unknown[] }).types).toHaveLength(1)
    expect((await createType(testApp, user, { funnelId, slug: 'mine', name: 'x', durationMinutes: 30 })).status).toBe(
      403,
    )
  })
})

describe('booking page', () => {
  it('books a visitor as a new lead, sets the next step, and sends an invite', async () => {
    const { testApp, sender, admin, userId, funnelId } = await setup()
    await createType(testApp, admin, {
      funnelId,
      slug: 'intro',
      name: 'Intro call',
      durationMinutes: 30,
      minNoticeMinutes: 0,
      availability: ALL_DAY,
      hostUserId: userId,
      location: 'Phone',
    })
    const page = await testApp.app.request('/b/intro')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    const start = await firstSlot(testApp, '/b/intro')
    const changes: string[] = []
    testApp.tenant.feed.listen((event) => changes.push(event.type))

    const res = await testApp.app.request(
      `/b/intro?day=x`,
      post({ start, name: 'Dana Reed', email: 'dana@example.com', _t: await formToken(testApp, 'intro') }),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('booked')
    expect(changes).toEqual(['lead.created', 'lead.updated'])

    const [lead] = await testApp.db.select().from(leads)
    expect(lead).toMatchObject({ name: 'Dana Reed', email: 'dana@example.com', nextStepNote: 'Intro call' })
    expect(lead!.nextStepAt).toBe(start.slice(0, 16))
    const [row] = await testApp.db.select().from(bookings)
    expect(row).toMatchObject({ status: 'booked', leadId: lead!.id })
    const events = await testApp.db
      .select({ type: leadEvents.type })
      .from(leadEvents)
      .where(eq(leadEvents.leadId, lead!.id))
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['created', 'booking_created', 'next_step_changed']),
    )

    const invites = sender.sent.filter((email) => email.icalEvent !== undefined)
    expect(invites.map((email) => email.to[0])).toEqual(['dana@example.com', 'host@example.com'])
    expect(invites[0]!.icalEvent!.content).toContain('METHOD:REQUEST')
    expect(invites[0]!.text).toContain('/b/cancel/')

    // The same slot again is gone.
    const again = await testApp.app.request(
      `/b/intro?day=x`,
      post({ start, name: 'Eli', email: 'eli@example.com', _t: await formToken(testApp, 'intro') }),
    )
    expect(again.status).toBe(409)
    await settle(testApp.db)
  })

  it('books a known lead from their link, moving them to the type’s stage', async () => {
    const { testApp, admin, user, funnelId, second } = await setup()
    await createType(testApp, admin, {
      funnelId,
      slug: 'visit',
      name: 'Site visit',
      durationMinutes: 60,
      minNoticeMinutes: 0,
      availability: ALL_DAY,
      stageId: second,
    })
    const created = await testApp.app.request(
      '/api/v1/leads',
      request('POST', { name: 'Kim', email: 'kim@example.com' }, user),
    )
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    const links = await testApp.app.request(`/api/v1/leads/${leadId}/booking-links`, request('GET', undefined, user))
    const {
      links: [link],
    } = (await links.json()) as { links: { url: string }[] }
    const token = (await ensureReplyToken(testApp.db, leadId))!
    expect(link!.url).toBe(`http://localhost:3000/b/visit?t=${token}`)

    const start = await firstSlot(testApp, `/b/visit?t=${token}`)
    const res = await testApp.app.request('/b/visit', post({ start, t: token, _t: await formToken(testApp, 'visit') }))
    expect(res.status).toBe(200)
    const [lead] = await testApp.db.select().from(leads).where(eq(leads.id, leadId))
    expect(lead!.currentStageId).toBe(second)
    expect(await testApp.db.select().from(leads)).toHaveLength(1)

    const listed = await testApp.app.request(`/api/v1/leads/${leadId}/bookings`, request('GET', undefined, user))
    const {
      bookings: [booking],
    } = (await listed.json()) as { bookings: { id: number; typeName: string }[] }
    expect(booking!.typeName).toBe('Site visit')
    const cancelled = await testApp.app.request(`/api/v1/bookings/${booking!.id}/cancel`, request('POST', {}, user))
    expect(((await cancelled.json()) as { booking: { status: string } }).booking.status).toBe('cancelled')
    const [after] = await testApp.db.select().from(leads).where(eq(leads.id, leadId))
    expect(after!.nextStepAt).toBeNull()
    expect(
      (await testApp.app.request(`/api/v1/bookings/${booking!.id}/cancel`, request('POST', {}, user))).status,
    ).toBe(409)
    await settle(testApp.db)
  })

  it('lets the lead cancel from the emailed link', async () => {
    const { testApp, sender, admin, funnelId } = await setup()
    await createType(testApp, admin, {
      funnelId,
      slug: 'intro',
      name: 'Intro call',
      durationMinutes: 30,
      minNoticeMinutes: 0,
      availability: ALL_DAY,
    })
    const start = await firstSlot(testApp, '/b/intro')
    await testApp.app.request(
      '/b/intro',
      post({ start, name: 'Dana', email: 'dana@example.com', _t: await formToken(testApp, 'intro') }),
    )
    const [row] = await testApp.db.select().from(bookings)
    const confirm = await testApp.app.request(`/b/cancel/${row!.cancelToken}`)
    expect(await confirm.text()).toContain('Cancel this booking')
    const done = await testApp.app.request(`/b/cancel/${row!.cancelToken}`, { method: 'POST' })
    expect(await done.text()).toContain('Cancelled')
    expect((await testApp.db.select().from(bookings))[0]!.status).toBe('cancelled')
    expect(sender.sent.at(-1)!.icalEvent!.content).toContain('METHOD:CANCEL')
    expect((await testApp.app.request('/b/cancel/nope')).status).toBe(404)
    await settle(testApp.db)
  })

  it('books nothing for a bot, an expired page or a missing type', async () => {
    const { testApp, admin, funnelId } = await setup()
    await createType(testApp, admin, {
      funnelId,
      slug: 'intro',
      name: 'Intro call',
      durationMinutes: 30,
      minNoticeMinutes: 0,
      availability: ALL_DAY,
    })
    const start = await firstSlot(testApp, '/b/intro')
    const trap = await testApp.app.request(
      '/b/intro',
      post({ start, name: 'Bot', email: 'bot@example.com', _hp: 'x', _t: await formToken(testApp, 'intro') }),
    )
    expect(trap.status).toBe(200)
    const expired = await testApp.app.request(
      '/b/intro',
      post({ start, name: 'Dana', email: 'dana@example.com', _t: 'garbage' }),
    )
    expect(expired.status).toBe(422)
    expect(await testApp.db.select().from(bookings)).toEqual([])
    expect(await testApp.db.select().from(leads)).toEqual([])
    expect((await testApp.app.request('/b/missing')).status).toBe(404)
  })
})

describe('booking_link placeholder', () => {
  it('gives each lead their own link, and the sample lead the plain page', async () => {
    const { testApp, admin, user, funnelId, second } = await setup()
    await createType(testApp, admin, { funnelId, slug: 'intro', name: 'Intro call', durationMinutes: 30 })
    const created = await testApp.app.request(
      '/api/v1/leads',
      request('POST', { name: 'Kim', email: 'kim@example.com' }, user),
    )
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    const steps = [{ delayMinutes: 0, subject: 'Pick a time', body: 'Book here: {{booking_link.intro}}' }]
    const sample = await testApp.app.request(
      `/api/v1/stages/${second}/sequence/preview`,
      request('POST', { steps }, admin),
    )
    expect(((await sample.json()) as { steps: { body: string }[] }).steps[0]!.body).toBe(
      'Book here: http://localhost:3000/b/intro',
    )
    const real = await testApp.app.request(
      `/api/v1/stages/${second}/sequence/preview`,
      request('POST', { steps, leadId }, admin),
    )
    const token = (await testApp.db.select({ token: leads.replyToken }).from(leads).where(eq(leads.id, leadId)))[0]!
      .token
    expect(((await real.json()) as { steps: { body: string }[] }).steps[0]!.body).toBe(
      `Book here: http://localhost:3000/b/intro?t=${token}`,
    )
  })
})
