import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads, stages } from '../src/db/schema.ts'
import { CONTACTED_AT_SKEW_MS, MAX_TIMER_HOURS } from '../src/leads/service.ts'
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

// ADR-0014's first slice: time in stage, last contact, and the timeline read.

afterEach(async () => {
  await cleanupTestApps()
})

const HOUR = 3_600_000

interface LeadResponse {
  id: number
  name: string | null
  stageId: number
  stageEnteredAt: string
  lastContactAt: string | null
  createdAt: string
  events?: { id: number; type: string; payload: Record<string, unknown>; actor: string; createdAt: string }[]
}

interface EventPage {
  events: { id: number; type: string; payload: Record<string, unknown>; actor: string; createdAt: string }[]
  total: number
  limit: number
  offset: number
}

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.status !== 201) throw new Error(`intake failed: ${res.status} ${await res.text()}`)
  const [lead] = (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).slice(-1)
  return lead!.id
}

async function getLead(testApp: TestApp, authorization: string, id: number): Promise<LeadResponse> {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { lead: LeadResponse }).lead
}

async function listNames(testApp: TestApp, authorization: string, query: string): Promise<(string | null)[]> {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { leads: LeadResponse[] }).leads.map((lead) => lead.name)
}

function note(testApp: TestApp, authorization: string, id: number, body: Record<string, unknown>) {
  return testApp.app.request(`/api/v1/leads/${id}/notes`, jsonPost(body, { authorization }))
}

async function stageIds(testApp: TestApp): Promise<number[]> {
  return (await testApp.db.select({ id: stages.id }).from(stages).orderBy(asc(stages.position))).map((s) => s.id)
}

/** Ages a lead: as if it arrived, entered its stage, or was last contacted that many hours ago. */
async function age(testApp: TestApp, id: number, set: { created?: number; entered?: number; contacted?: number | null }) {
  const at = (hours: number) => new Date(Date.now() - hours * HOUR)
  await testApp.db
    .update(leads)
    .set({
      ...(set.created === undefined ? {} : { createdAt: at(set.created) }),
      ...(set.entered === undefined ? {} : { stageEnteredAt: at(set.entered) }),
      ...(set.contacted === undefined ? {} : { lastContactAt: set.contacted === null ? null : at(set.contacted) }),
    })
    .where(eq(leads.id, id))
}

describe('stage_entered_at', () => {
  it('is the creation instant for a lead from intake, with no contact yet', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const lead = await getLead(testApp, authorization, id)
    expect(lead.stageEnteredAt).toBe(lead.createdAt)
    expect(lead.lastContactAt).toBeNull()
  })

  it('is the creation instant for a lead filed through the API', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads', jsonPost({ name: 'Pat', phone: '555-0100' }, { authorization }))
    expect(res.status).toBe(201)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead.stageEnteredAt).toBe(lead.createdAt)
    expect(lead.lastContactAt).toBeNull()
  })

  it('restarts when the lead changes stage, and not on a move to the stage it is in', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const [newStage, contacted] = await stageIds(testApp)
    await age(testApp, id, { created: 50, entered: 50 })
    const before = (await getLead(testApp, authorization, id)).stageEnteredAt

    await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: newStage }, { authorization }))
    expect((await getLead(testApp, authorization, id)).stageEnteredAt).toBe(before)

    const started = Date.now()
    const res = await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: contacted }, { authorization }))
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(Date.parse(lead.stageEnteredAt)).toBeGreaterThanOrEqual(started)
    expect(lead.stageEnteredAt).toBe(lead.events?.at(-1)?.createdAt)
  })
})

describe('contact notes', () => {
  it('a note without a contact kind is not a contact', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await note(testApp, authorization, id, { note: 'Looks promising.' })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead.lastContactAt).toBeNull()
    expect(lead.events?.at(-1)?.payload).toEqual({ note: 'Looks promising.' })
  })

  it('a contact note sets last contact to now and records its kind', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const started = Date.now()
    const res = await note(testApp, authorization, id, { note: 'Called, left a voicemail.', contact: 'call' })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(Date.parse(lead.lastContactAt!)).toBeGreaterThanOrEqual(started)
    expect(lead.events?.at(-1)).toMatchObject({
      type: 'note_added',
      payload: { note: 'Called, left a voicemail.', contact: 'call', contactedAt: lead.lastContactAt },
    })
  })

  it('a backdated contact counts from when it happened', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    await age(testApp, id, { created: 72 })
    const yesterday = new Date(Date.now() - 24 * HOUR).toISOString()

    const res = await note(testApp, authorization, id, { note: 'Spoke yesterday.', contact: 'meeting', contactedAt: yesterday })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead.lastContactAt).toBe(yesterday)
    expect(lead.events?.at(-1)?.payload).toMatchObject({ contact: 'meeting', contactedAt: yesterday })
  })

  it('a late entry for an older contact never moves the clock backwards', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    await age(testApp, id, { created: 72 })
    const recent = new Date(Date.now() - 2 * HOUR).toISOString()
    const older = new Date(Date.now() - 48 * HOUR).toISOString()

    await note(testApp, authorization, id, { note: 'Texted.', contact: 'text', contactedAt: recent })
    const res = await note(testApp, authorization, id, { note: 'Forgot to log the first email.', contact: 'email', contactedAt: older })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead.lastContactAt).toBe(recent)
    expect(lead.events?.at(-1)?.payload).toMatchObject({ contactedAt: older })
  })

  it('accepts a bare date, as midnight UTC', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const day = new Date(Date.now() - 5 * 24 * HOUR).toISOString().slice(0, 10)
    await age(testApp, id, { created: 24 * 10 })

    const res = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt: day })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead.lastContactAt).toBe(`${day}T00:00:00.000Z`)
  })

  it('treats a time a little ahead of the server as now', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const ahead = new Date(Date.now() + CONTACTED_AT_SKEW_MS / 2).toISOString()

    const res = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt: ahead })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(Date.parse(lead.lastContactAt!)).toBeLessThanOrEqual(Date.now())
  })

  it.each([
    ['an unknown contact kind', { note: 'Hi', contact: 'carrier_pigeon' }, 'invalid_contact_kind'],
    ['a non-string contact kind', { note: 'Hi', contact: 1 }, 'invalid_contact_kind'],
    ['a time without a contact kind', { note: 'Hi', contactedAt: new Date().toISOString() }, 'invalid_contacted_at'],
    ['a time with no zone', { note: 'Hi', contact: 'call', contactedAt: '2026-12-01T10:00' }, 'invalid_contacted_at'],
    ['something that is not a time', { note: 'Hi', contact: 'call', contactedAt: 'yesterday' }, 'invalid_contacted_at'],
    ['a non-string time', { note: 'Hi', contact: 'call', contactedAt: 1_700_000_000_000 }, 'invalid_contacted_at'],

    ['a time in the future', { note: 'Hi', contact: 'call', contactedAt: new Date(Date.now() + 2 * HOUR).toISOString() }, 'invalid_contacted_at'],
  ])('400s %s and writes nothing', async (_label, body, error) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await note(testApp, authorization, id, body)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error })
    const lead = await getLead(testApp, authorization, id)
    expect(lead.events?.map((event) => event.type)).toEqual(['created'])
    expect(lead.lastContactAt).toBeNull()
  })

  it.each(['2025-02-30T10:00:00Z', '2025-02-30', '2025-13-01', '2025-06-10T24:00:00Z', '2025-06-10T10:60:00Z'])(
    'refuses %s, which is not a real time, even for a lead old enough to have one',
    async (contactedAt) => {
      const testApp = await createTestApp()
      const authorization = await setupAdmin(testApp)
      const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
      await age(testApp, id, { created: 24 * 365 * 3 })

      const res = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt })
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'invalid_contacted_at' })
    },
  )

  it("takes today's date for a lead that came in today, recorded no earlier than the lead", async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const today = new Date().toISOString().slice(0, 10)

    const res = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt: today })
    expect(res.status).toBe(200)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(Date.parse(lead.lastContactAt!)).toBeGreaterThanOrEqual(Date.parse(lead.createdAt))
    expect(Date.parse(lead.lastContactAt!)).toBeLessThanOrEqual(Date.now())
  })

  it("takes tomorrow's UTC date as today for a caller ahead of UTC, but not a day past that", async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    const later = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const midnightTomorrow = Date.parse(tomorrow)

    const ahead = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt: tomorrow })
    // Only some time of day can tomorrow (UTC) still be today somewhere.
    expect(ahead.status).toBe(midnightTomorrow - Date.now() <= 14 * HOUR ? 200 : 400)
    const past = await note(testApp, authorization, id, { note: 'Called.', contact: 'call', contactedAt: later })
    expect(past.status).toBe(400)
  })

  it('refuses a contact dated before the lead existed', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    await age(testApp, id, { created: 10 })

    const res = await note(testApp, authorization, id, {
      note: 'Called.',
      contact: 'call',
      contactedAt: new Date(Date.now() - 11 * HOUR).toISOString(),
    })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_contacted_at' })
    expect((await getLead(testApp, authorization, id)).events).toHaveLength(1)
  })
})

describe('GET /api/v1/leads timer filters and sorts', () => {
  async function three(testApp: TestApp) {
    const fresh = await submit(testApp, { name: 'Fresh', email: 'fresh@example.com' })
    const stale = await submit(testApp, { name: 'Stale', email: 'stale@example.com' })
    const old = await submit(testApp, { name: 'Old', email: 'old@example.com' })
    await age(testApp, fresh, { created: 1, entered: 1, contacted: null })
    await age(testApp, stale, { created: 100, entered: 30, contacted: 60 })
    await age(testApp, old, { created: 200, entered: 200, contacted: 5 })
  }

  it('filters by hours in stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await three(testApp)
    expect(await listNames(testApp, authorization, '?inStageOver=24')).toEqual(['Stale', 'Old'])
    expect(await listNames(testApp, authorization, '?inStageOver=48')).toEqual(['Old'])
  })

  it('filters by hours without contact, counting a never-contacted lead as over', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await three(testApp)
    expect(await listNames(testApp, authorization, '?noContactOver=48')).toEqual(['Fresh', 'Stale'])
    expect(await listNames(testApp, authorization, '?noContactOver=2')).toEqual(['Fresh', 'Stale', 'Old'])
  })

  it('sorts by time entered, either way', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await three(testApp)
    expect(await listNames(testApp, authorization, '?sort=stageEntered&order=asc')).toEqual(['Old', 'Stale', 'Fresh'])
    expect(await listNames(testApp, authorization, '?sort=stageEntered')).toEqual(['Fresh', 'Stale', 'Old'])
  })

  it('sorts by last contact with never-contacted leads last, either way', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await three(testApp)
    expect(await listNames(testApp, authorization, '?sort=lastContact&order=desc')).toEqual(['Old', 'Stale', 'Fresh'])
    expect(await listNames(testApp, authorization, '?sort=lastContact&order=asc')).toEqual(['Stale', 'Old', 'Fresh'])
  })

  it('keeps creation order newest first by default', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await three(testApp)
    expect(await listNames(testApp, authorization, '')).toEqual(['Fresh', 'Stale', 'Old'])
    expect(await listNames(testApp, authorization, '?order=asc')).toEqual(['Old', 'Stale', 'Fresh'])
  })

  it.each([
    '?inStageOver=0',
    '?inStageOver=-1',
    '?inStageOver=1.5',
    `?inStageOver=${MAX_TIMER_HOURS + 1}`,
    '?noContactOver=abc',
    '?sort=relevance',
    '?order=sideways',
  ])('400s %s', async (query) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
    expect(res.status).toBe(400)
  })
})

describe('GET /api/v1/leads/:id/events', () => {
  async function busyLead(testApp: TestApp, authorization: string): Promise<number> {
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const [, contacted] = await stageIds(testApp)
    await note(testApp, authorization, id, { note: 'First.' })
    await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: contacted }, { authorization }))
    await note(testApp, authorization, id, { note: 'Called.', contact: 'call' })
    return id
  }

  async function events(testApp: TestApp, authorization: string, id: number, query = '') {
    const res = await testApp.app.request(`/api/v1/leads/${id}/events${query}`, { headers: { authorization } })
    return { status: res.status, body: (await res.json()) as EventPage }
  }

  it('pages the timeline newest first', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await busyLead(testApp, authorization)

    const all = await events(testApp, authorization, id)
    expect(all.status).toBe(200)
    expect(all.body).toMatchObject({ total: 4, limit: 50, offset: 0 })
    expect(all.body.events.map((event) => event.type)).toEqual(['note_added', 'stage_changed', 'note_added', 'created'])

    const second = await events(testApp, authorization, id, '?limit=2&offset=2')
    expect(second.body).toMatchObject({ total: 4, limit: 2, offset: 2 })
    expect(second.body.events.map((event) => event.type)).toEqual(['note_added', 'created'])
    expect(second.body.events[0]?.payload).toEqual({ note: 'First.' })
  })

  it('narrows to the types asked for', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await busyLead(testApp, authorization)

    const notes = await events(testApp, authorization, id, '?types=note_added')
    expect(notes.body.total).toBe(2)
    expect(notes.body.events.map((event) => event.payload['note'])).toEqual(['Called.', 'First.'])

    const two = await events(testApp, authorization, id, '?types=created,stage_changed')
    expect(two.body.events.map((event) => event.type)).toEqual(['stage_changed', 'created'])
  })

  it('400s an unknown type or a bad page, and 404s an unknown lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    expect((await events(testApp, authorization, id, '?types=note_added,nope')).status).toBe(400)
    expect((await events(testApp, authorization, id, '?limit=0')).status).toBe(400)
    expect((await events(testApp, authorization, id, '?limit=201')).status).toBe(400)
    expect((await events(testApp, authorization, 9999)).status).toBe(404)
    const bad = await testApp.app.request('/api/v1/leads/abc/events', { headers: { authorization } })
    expect(bad.status).toBe(400)
  })

  it('is open to a user as well as an admin — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const id = await busyLead(testApp, admin)
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    const page = await events(testApp, user, id)
    expect(page.status).toBe(200)
    expect(page.body.total).toBe(4)
  })

  it('requires a credential', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const id = await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const res = await testApp.app.request(`/api/v1/leads/${id}/events`)
    expect(res.status).toBe(401)
  })
})
