import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads } from '../src/db/schema.ts'
import { isOverdue, parseNextStep, toNextStep } from '../src/leads/next-step.ts'
import { localClock } from '../src/settings/zone.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// ADR-0017: one next step per lead, a local date with an optional time.

afterEach(async () => {
  await cleanupTestApps()
})

interface NextStep {
  at: string
  note: string | null
  overdue: boolean
  due: boolean
}

interface LeadResponse {
  id: number
  name: string | null
  nextStep: NextStep | null
  events?: { type: string; payload: Record<string, unknown>; actor: string }[]
}

const DAY_MS = 86_400_000

/** A local date `days` from today on the given zone's clock. */
function day(days: number, timezone = 'UTC'): string {
  return localClock(timezone, new Date(Date.now() + days * DAY_MS)).today
}

async function submit(testApp: TestApp, name: string): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, email: `${name.toLowerCase()}@example.com` }),
  })
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const [lead] = (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).slice(-1)
  return lead!.id
}

function patch(testApp: TestApp, authorization: string, id: number, body: Record<string, unknown>) {
  return testApp.app.request(`/api/v1/leads/${id}`, {
    method: 'PATCH',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function patched(testApp: TestApp, authorization: string, id: number, body: Record<string, unknown>) {
  const res = await patch(testApp, authorization, id, body)
  expect(res.status).toBe(200)
  return ((await res.json()) as { lead: LeadResponse }).lead
}

async function names(testApp: TestApp, authorization: string, query: string): Promise<(string | null)[]> {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { leads: LeadResponse[] }).leads.map((lead) => lead.name)
}

async function setTimezone(testApp: TestApp, authorization: string, timezone: string) {
  const res = await testApp.app.request('/api/v1/settings/schedule', {
    method: 'PATCH',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ timezone }),
  })
  expect(res.status).toBe(200)
}

describe('parseNextStep', () => {
  const clock = { today: '2026-12-06', now: '2026-12-06T10:30', hour: 10 }

  it('accepts a day or a time that day, and trims a blank note to null', () => {
    expect(parseNextStep({ at: '2026-12-08' }, clock)).toEqual({ at: '2026-12-08', note: null })
    expect(parseNextStep({ at: '2026-12-08T14:00', note: '  ' }, clock)).toEqual({ at: '2026-12-08T14:00', note: null })
    expect(parseNextStep({ at: '2026-12-08', note: ' Call back ' }, clock)).toEqual({ at: '2026-12-08', note: 'Call back' })
    expect(parseNextStep(null, clock)).toBeNull()
    expect(parseNextStep(undefined, clock)).toBeUndefined()
  })

  it('refuses what is not a real local wall-clock reading', () => {
    for (const at of ['2026-02-30', '2026-12-08T24:00', '2026-12-08T10:60', '2026-12-08T10:00:00', '2026-12-08T10:00Z', 'Tuesday', '']) {
      expect(parseNextStep({ at }, clock)).toBe('invalid')
    }
    expect(parseNextStep({ note: 'no date' }, clock)).toBe('invalid')
    expect(parseNextStep({ at: '2026-12-08', note: 'x'.repeat(201) }, clock)).toBe('invalid')
    expect(parseNextStep({ at: '2026-12-08', extra: 1 }, clock)).toBe('invalid')
    expect(parseNextStep('2026-12-08', clock)).toBe('invalid')
  })

  it('keeps within ten years of today either way', () => {
    expect(parseNextStep({ at: '2036-12-06' }, clock)).toEqual({ at: '2036-12-06', note: null })
    expect(parseNextStep({ at: '2036-12-07' }, clock)).toBe('invalid')
    expect(parseNextStep({ at: '2016-12-06' }, clock)).toEqual({ at: '2016-12-06', note: null })
    expect(parseNextStep({ at: '2016-12-05' }, clock)).toBe('invalid')
  })
})

describe('due and overdue', () => {
  const clock = { today: '2026-12-06', now: '2026-12-06T10:30', hour: 10 }

  it('a day-only step is due on its day and overdue only after it', () => {
    expect(toNextStep('2026-12-06', null, clock)).toMatchObject({ overdue: false, due: true })
    expect(toNextStep('2026-12-05', null, clock)).toMatchObject({ overdue: true, due: true })
    expect(toNextStep('2026-12-07', null, clock)).toMatchObject({ overdue: false, due: false })
  })

  it('a timed step is overdue once its minute has passed', () => {
    expect(isOverdue('2026-12-06T10:29', clock)).toBe(true)
    expect(isOverdue('2026-12-06T10:30', clock)).toBe(false)
    expect(toNextStep('2026-12-06T18:00', null, clock)).toMatchObject({ overdue: false, due: true })
  })
})

describe('setting and clearing a next step', () => {
  it('any user sets it with a note, and the timeline records the dates but not the note', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const authorization = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    const id = await submit(testApp, 'Dana')
    const at = day(2)

    const lead = await patched(testApp, authorization, id, { nextStep: { at, note: 'Call back about start date' } })
    expect(lead.nextStep).toEqual({ at, note: 'Call back about start date', overdue: false, due: false })
    const event = lead.events?.at(-1)
    expect(event?.type).toBe('next_step_changed')
    expect(event?.payload).toEqual({ from: null, to: at })
    expect(JSON.stringify(event)).not.toContain('start date')
  })

  it('moving it records both dates; a note-only change records equal dates', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    const first = day(1)
    const later = `${day(3)}T14:00`
    await patched(testApp, authorization, id, { nextStep: { at: first } })

    let lead = await patched(testApp, authorization, id, { nextStep: { at: later, note: 'Moved' } })
    expect(lead.events?.at(-1)?.payload).toEqual({ from: first, to: later })
    lead = await patched(testApp, authorization, id, { nextStep: { at: later, note: 'Moved again' } })
    expect(lead.events?.at(-1)?.payload).toEqual({ from: later, to: later })
    expect(lead.nextStep?.note).toBe('Moved again')
  })

  it('null clears it and its note; an unchanged write records nothing', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    const at = day(1)
    await patched(testApp, authorization, id, { nextStep: { at, note: 'x' } })
    const count = (await patched(testApp, authorization, id, { nextStep: { at, note: 'x' } })).events?.length

    const repeat = await patched(testApp, authorization, id, { nextStep: { at, note: 'x' } })
    expect(repeat.events?.length).toBe(count)

    const cleared = await patched(testApp, authorization, id, { nextStep: null })
    expect(cleared.nextStep).toBeNull()
    expect(cleared.events?.at(-1)?.payload).toEqual({ from: at, to: null })
    const again = await patched(testApp, authorization, id, { nextStep: null })
    expect(again.events?.length).toBe(cleared.events?.length)
    const row = await testApp.db.select({ note: leads.nextStepNote }).from(leads)
    expect(row[0]?.note).toBeNull()
  })

  it('refuses a malformed one with invalid_next_step', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    const res = await patch(testApp, authorization, id, { nextStep: { at: 'next Tuesday' } })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_next_step' })
  })

  it('a contact note can clear it or set the next one in the same write', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    const at = day(0)
    await patched(testApp, authorization, id, { nextStep: { at } })

    const next = day(4)
    let res = await testApp.app.request(
      `/api/v1/leads/${id}/notes`,
      jsonPost({ note: 'Called, call back Thursday', contact: 'call', nextStep: { at: next } }, { authorization }),
    )
    expect(res.status).toBe(200)
    let lead = ((await res.json()) as { lead: LeadResponse }).lead
    expect(lead.nextStep?.at).toBe(next)
    expect(lead.events?.slice(-2).map((e) => e.type)).toEqual(['note_added', 'next_step_changed'])

    res = await testApp.app.request(
      `/api/v1/leads/${id}/notes`,
      jsonPost({ note: 'All set', contact: 'call', nextStep: null }, { authorization }),
    )
    lead = ((await res.json()) as { lead: LeadResponse }).lead
    expect(lead.nextStep).toBeNull()
  })

  it('a contact note without nextStep leaves it alone, and a bad one adds no note', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    const at = day(1)
    await patched(testApp, authorization, id, { nextStep: { at } })

    let res = await testApp.app.request(`/api/v1/leads/${id}/notes`, jsonPost({ note: 'Called', contact: 'call' }, { authorization }))
    const lead = ((await res.json()) as { lead: LeadResponse }).lead
    expect(lead.nextStep?.at).toBe(at)

    res = await testApp.app.request(`/api/v1/leads/${id}/notes`, jsonPost({ note: 'Bad', nextStep: { at: 'soon' } }, { authorization }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_next_step' })
    const after = await patched(testApp, authorization, id, {})
    expect(after.events?.length).toBe(lead.events?.length)
  })
})

describe('the lead list', () => {
  it('filters by overdue, due, set and none, and sorts soonest first with empties last', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const late = await submit(testApp, 'Late')
    const today = await submit(testApp, 'Today')
    const later = await submit(testApp, 'Later')
    await submit(testApp, 'None')
    await patched(testApp, authorization, late, { nextStep: { at: day(-2) } })
    await patched(testApp, authorization, today, { nextStep: { at: day(0) } })
    await patched(testApp, authorization, later, { nextStep: { at: day(5) } })

    expect(await names(testApp, authorization, '?nextStep=overdue')).toEqual(['Late'])
    expect(await names(testApp, authorization, '?nextStep=due&sort=nextStep')).toEqual(['Late', 'Today'])
    expect(await names(testApp, authorization, '?nextStep=set&sort=nextStep')).toEqual(['Late', 'Today', 'Later'])
    expect(await names(testApp, authorization, '?nextStep=none')).toEqual(['None'])
    expect(await names(testApp, authorization, '?sort=nextStep')).toEqual(['Late', 'Today', 'Later', 'None'])
    expect(await names(testApp, authorization, '?sort=nextStep&order=desc')).toEqual(['Later', 'Today', 'Late', 'None'])
  })

  it('a day-only step sorts before timed ones on its day, and a past time today is overdue', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const timed = await submit(testApp, 'Timed')
    const allDay = await submit(testApp, 'AllDay')
    const clock = localClock('UTC')
    // Midnight today: overdue, unless the test runs in the minute after midnight.
    const earlier = `${clock.today}T00:00`
    await patched(testApp, authorization, timed, { nextStep: { at: earlier } })
    await patched(testApp, authorization, allDay, { nextStep: { at: clock.today } })

    expect(await names(testApp, authorization, '?sort=nextStep&nextStep=set')).toEqual(['AllDay', 'Timed'])
    if (!clock.now.endsWith('T00:00')) {
      expect(await names(testApp, authorization, '?nextStep=overdue')).toEqual(['Timed'])
    }
  })

  it('a spam lead is never due, in the filter or on the resource', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Spam')
    await patched(testApp, authorization, id, { nextStep: { at: day(-1) } })
    await testApp.db.update(leads).set({ isSpam: true })

    expect(await names(testApp, authorization, '?spam=true&nextStep=due')).toEqual([])
    expect(await names(testApp, authorization, '?spam=true&nextStep=set')).toEqual(['Spam'])
    const lead = await patched(testApp, authorization, id, {})
    expect(lead.nextStep).toMatchObject({ overdue: false, due: false })
  })

  it('refuses an unknown nextStep filter', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads?nextStep=soon', { headers: { authorization } })
    expect(res.status).toBe(400)
  })
})

describe('the time zone setting', () => {
  it('decides what is due without changing what is stored', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, 'Dana')
    // UTC+14 and UTC-11 are always on different dates: their local "today"s differ by a day.
    const ahead = 'Pacific/Kiritimati'
    const behind = 'Pacific/Pago_Pago'
    const aheadToday = day(0, ahead)
    await patched(testApp, authorization, id, { nextStep: { at: aheadToday } })

    await setTimezone(testApp, authorization, ahead)
    expect(await names(testApp, authorization, '?nextStep=due')).toEqual(['Dana'])
    await setTimezone(testApp, authorization, behind)
    expect(await names(testApp, authorization, '?nextStep=due')).toEqual([])
    const lead = await patched(testApp, authorization, id, {})
    expect(lead.nextStep).toMatchObject({ at: aheadToday, due: false, overdue: false })
  })

  it('defaults to UTC, refuses an unknown zone, and is admin-only', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    let res = await testApp.app.request('/api/v1/settings/schedule', { headers: { authorization: admin } })
    expect(await res.json()).toEqual({ settings: { timezone: 'UTC', digestHour: 8 } })

    res = await testApp.app.request('/api/v1/settings/schedule', {
      method: 'PATCH',
      headers: { authorization: admin, 'content-type': 'application/json' },
      body: JSON.stringify({ timezone: 'Mars/Olympus_Mons' }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_timezone' })

    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    res = await testApp.app.request('/api/v1/settings/schedule', { headers: { authorization: user } })
    expect(res.status).toBe(403)
  })
})
