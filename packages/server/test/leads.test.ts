import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leadEvents, leads, stages } from '../src/db/schema.ts'
import { HONEYPOT_FIELD } from '../src/intake/payload.ts'
import { writeTimezone } from '../src/settings/zone.ts'
import { MAX_NOTE_LENGTH, MAX_PAGE_SIZE, MAX_SEARCH_LENGTH, NOT_SPAM_NOTE } from '../src/leads/service.ts'
import type { CreatedLead } from '../src/notify.ts'
import {
  cleanupTestApps,
  createTestApp,
  defaultFormKey,
  jsonPost,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

interface LeadResponse {
  id: number
  name: string | null
  email: string | null
  phone: string | null
  source: string | null
  formId: number | null
  stageId: number
  stageName: string
  isSpam: boolean
  fields: Record<string, unknown>
  createdAt: string
  updatedAt: string
  events?: { id: number; type: string; payload: Record<string, unknown>; actor: string }[]
}

interface LeadPageResponse {
  leads: LeadResponse[]
  total: number
  limit: number
  offset: number
}

function jsonRequest(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

/** Through the real intake endpoint, so `fields`, the FTS index, and the `created` event are all real. */
async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<void> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.status !== 201) throw new Error(`intake failed: ${res.status} ${await res.text()}`)
}

async function list(testApp: TestApp, authorization: string, query = ''): Promise<LeadPageResponse> {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return (await res.json()) as LeadPageResponse
}

async function detail(testApp: TestApp, authorization: string, id: number): Promise<LeadResponse> {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { lead: LeadResponse }
  return body.lead
}

/** The seeded funnel, in funnel order — `New`, `Contacted`, `Qualified`, `Closed`. */
async function stageIds(testApp: TestApp): Promise<number[]> {
  return (await testApp.db
    .select({ id: stages.id })
    .from(stages)
    .orderBy(asc(stages.position)))
    .map((stage) => stage.id)
}

async function onlyLeadId(testApp: TestApp): Promise<number> {
  const [lead] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
  if (lead === undefined) throw new Error('no lead was created')
  return lead.id
}

describe('GET /api/v1/leads', () => {
  it('lists non-spam leads newest first, with the stage resolved', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', years_experience: 7 })
    await submit(testApp, { name: 'Alex Kim', phone: '555-0100' })

    const page = await list(testApp, authorization)
    expect(page).toMatchObject({ total: 2, limit: 50, offset: 0 })
    expect(page.leads.map((lead) => lead.name)).toEqual(['Alex Kim', 'Dana Rivers'])
    expect(page.leads[1]).toMatchObject({
      email: 'dana@example.com',
      stageName: 'New',
      isSpam: false,
      fields: { years_experience: 7 },
    })
  })

  it('hides quarantined leads until asked for them', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Real Person', email: 'real@example.com' })
    await submit(testApp, { name: 'Bot', email: 'bot@example.com', [HONEYPOT_FIELD]: 'filled' })

    expect((await list(testApp, authorization)).leads.map((lead) => lead.name)).toEqual(['Real Person'])
    const spam = await list(testApp, authorization, '?spam=true')
    expect(spam.leads.map((lead) => lead.name)).toEqual(['Bot'])
    expect(spam.leads[0]?.isSpam).toBe(true)
  })

  it('filters by stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    await submit(testApp, { name: 'Alex Kim', email: 'alex@example.com' })
    const [, contacted] = await stageIds(testApp)
    const moved = (await list(testApp, authorization)).leads[0]

    await testApp.app.request(
      `/api/v1/leads/${moved?.id}/stage`,
      jsonPost({ stageId: contacted }, { authorization }),
    )

    const page = await list(testApp, authorization, `?stage=${contacted}`)
    expect(page.total).toBe(1)
    expect(page.leads[0]?.id).toBe(moved?.id)
  })

  it('filters by form', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const formId = (await list(testApp, authorization)).leads[0]?.formId ?? 0

    expect((await list(testApp, authorization, `?form=${formId}`)).total).toBe(1)
    expect((await list(testApp, authorization, `?form=${formId + 1}`)).total).toBe(0)
  })

  it('filters by created date range, inclusive at both ends', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [stage] = await stageIds(testApp)
    const old = new Date('2026-01-01T00:00:00.000Z')
    const recent = new Date('2026-06-01T00:00:00.000Z')
    await testApp.db
      .insert(leads)
      .values([
        { name: 'Old', email: 'old@example.com', currentStageId: stage ?? 0, createdAt: old },
        { name: 'Recent', email: 'recent@example.com', currentStageId: stage ?? 0, createdAt: recent },
      ])

    expect((await list(testApp, authorization, '?createdAfter=2026-03-01T00:00:00.000Z')).leads.map((l) => l.name)).toEqual(['Recent'])
    expect((await list(testApp, authorization, '?createdBefore=2026-03-01T00:00:00.000Z')).leads.map((l) => l.name)).toEqual(['Old'])
    expect((await list(testApp, authorization, `?createdAfter=${old.toISOString()}&createdBefore=${recent.toISOString()}`)).total).toBe(2)
  })

  it('reads a date-only bound as that whole day on the business clock', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [stage] = await stageIds(testApp)
    const at = (name: string, iso: string) => ({
      name,
      email: `${name.toLowerCase()}@example.com`,
      currentStageId: stage ?? 0,
      createdAt: new Date(iso),
    })
    await testApp.db
      .insert(leads)
      .values([
        at('Before', '2026-11-30T23:59:59.000Z'),
        at('Morning', '2026-12-01T00:00:00.000Z'),
        at('Night', '2026-12-01T23:59:59.999Z'),
        at('After', '2026-12-02T00:00:00.000Z'),
      ])
    const names = async (query: string) => (await list(testApp, authorization, query)).leads.map((l) => l.name).toSorted()

    // UTC by default: Dec 1 to Dec 1 is all of Dec 1, not nothing.
    expect(await names('?createdAfter=2026-12-01&createdBefore=2026-12-01')).toEqual(['Morning', 'Night'])
    expect(await names('?createdBefore=2026-12-01')).toEqual(['Before', 'Morning', 'Night'])
    expect(await names('?createdAfter=2026-12-02')).toEqual(['After'])
    // A full timestamp is still the instant it names.
    expect(await names('?createdBefore=2026-12-01T00:00:00.000Z')).toEqual(['Before', 'Morning'])

    // In New York (UTC-5 in December) Dec 1 runs 05:00Z Dec 1 to 04:59:59.999Z Dec 2.
    await writeTimezone(testApp.db, 'America/New_York')
    expect(await names('?createdAfter=2026-12-01&createdBefore=2026-12-01')).toEqual(['After', 'Night'])
    expect(await names('?createdAfter=2026-11-30&createdBefore=2026-11-30')).toEqual(['Before', 'Morning'])
  })

  it('finds a whole local day across a daylight-saving change', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [stage] = await stageIds(testApp)
    await writeTimezone(testApp.db, 'America/New_York')
    // 2026-03-08 is 23 hours long there: 05:00Z to 03:59:59.999Z next day.
    await testApp.db
      .insert(leads)
      .values([
        { name: 'Early', email: 'early@example.com', currentStageId: stage ?? 0, createdAt: new Date('2026-03-08T05:00:00.000Z') },
        { name: 'Late', email: 'late@example.com', currentStageId: stage ?? 0, createdAt: new Date('2026-03-09T03:59:59.000Z') },
        { name: 'Next', email: 'next@example.com', currentStageId: stage ?? 0, createdAt: new Date('2026-03-09T04:00:00.000Z') },
      ])
    const page = await list(testApp, authorization, '?createdAfter=2026-03-08&createdBefore=2026-03-08')
    expect(page.leads.map((l) => l.name).toSorted()).toEqual(['Early', 'Late'])
  })

  it('paginates with a stable total', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    for (let index = 0; index < 5; index += 1) {
      await submit(testApp, { name: `Person ${index}`, email: `person${index}@example.com` })
    }

    const first = await list(testApp, authorization, '?limit=2')
    expect(first).toMatchObject({ total: 5, limit: 2, offset: 0 })
    expect(first.leads).toHaveLength(2)

    const second = await list(testApp, authorization, '?limit=2&offset=2')
    expect(second.total).toBe(5)
    expect(second.leads.map((lead) => lead.id)).not.toEqual(first.leads.map((lead) => lead.id))
  })

  it.each([
    ['a non-numeric stage', '?stage=new'],
    ['a bad boolean', '?spam=maybe'],
    ['an unparseable date', '?createdAfter=yesterday'],
    ['a date-only bound that is not a real day', '?createdBefore=2026-02-30'],
    ['a zero limit', '?limit=0'],
    ['a limit past the ceiling', `?limit=${MAX_PAGE_SIZE + 1}`],
    ['a negative offset', '?offset=-1'],
  ])('400s %s rather than ignoring it', async (_label, query) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_request' })
  })

  it('requires a session', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request('/api/v1/leads')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/v1/leads (FTS5 search)', () => {
  it('matches on name, email, and values inside the fields JSON', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, {
      name: 'Dana Rivers',
      email: 'dana@example.com',
      endorsements: 'hazmat tanker',
    })
    await submit(testApp, { name: 'Alex Kim', email: 'alex@example.com', endorsements: 'doubles' })

    expect((await list(testApp, authorization, '?search=Dana')).leads.map((l) => l.name)).toEqual(['Dana Rivers'])
    expect((await list(testApp, authorization, '?search=alex@example.com')).leads.map((l) => l.name)).toEqual(['Alex Kim'])
    expect((await list(testApp, authorization, '?search=hazmat')).leads.map((l) => l.name)).toEqual(['Dana Rivers'])
  })

  it('matches on a prefix, the way a search box is typed', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    expect((await list(testApp, authorization, '?search=riv')).total).toBe(1)
  })

  it('requires every token, so two names do not widen the result', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    await submit(testApp, { name: 'Alex Kim', email: 'alex@example.com' })

    expect((await list(testApp, authorization, '?search=Dana%20Rivers')).total).toBe(1)
    expect((await list(testApp, authorization, '?search=Dana%20Kim')).total).toBe(0)
  })

  it.each([
    ['an FTS operator', '?search=dana%20OR%20alex'],
    ['an unbalanced quote', '?search=%22dana'],
    ['a column filter', '?search=name%3Adana'],
    ['a NEAR call', '?search=NEAR(dana%20alex)'],
  ])('survives %s instead of erroring', async (_label, query) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
    expect(res.status).toBe(200)
  })

  it.each([
    ['an empty search', '?search='],
    ['a whitespace-only search', '?search=%20%20'],
  ])('treats %s as no search rather than a search that matched nothing', async (_label, query) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    expect((await list(testApp, authorization, query)).total).toBe(1)
  })

  it('matches nothing when the search has no tokens at all', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const page = await list(testApp, authorization, '?search=%2A%2A%2A')
    expect(page).toMatchObject({ total: 0 })
    expect(page.leads).toEqual([])
  })

  it('matches nothing past the length ceiling, rather than truncating and widening', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const padded = `Dana${' nomatch'.repeat(MAX_SEARCH_LENGTH)}`
    expect(padded.length).toBeGreaterThan(MAX_SEARCH_LENGTH)
    expect((await list(testApp, authorization, `?search=${encodeURIComponent(padded)}`)).total).toBe(0)
  })

  it('keeps every token of a long-but-accepted search', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    // Twenty tokens, well past any per-token cap, all of which must be required.
    const search = ['Dana', ...Array.from({ length: 19 }, (_unused, i) => `nomatch${i}`)].join(' ')
    expect(search.length).toBeLessThanOrEqual(MAX_SEARCH_LENGTH)
    expect((await list(testApp, authorization, `?search=${encodeURIComponent(search)}`)).total).toBe(0)
  })

  it('respects the spam filter while searching', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', [HONEYPOT_FIELD]: 'x' })

    expect((await list(testApp, authorization, '?search=Dana')).total).toBe(0)
    expect((await list(testApp, authorization, '?search=Dana&spam=true')).total).toBe(1)
  })
})

describe('POST /api/v1/leads', () => {
  it('files a lead by hand, under the first stage, and records who filed it', async () => {
    const created: CreatedLead[] = []
    const testApp = await createTestApp({ onLeadCreated: (lead) => created.push(lead) })
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(
      '/api/v1/leads',
      jsonRequest('POST', { name: 'Pat Applicant', phone: '555-0100', source: 'Phone screen', fields: { cdl: 'A' } }, authorization),
    )
    expect(res.status).toBe(201)
    const { lead } = (await res.json()) as { lead: LeadResponse }
    expect(lead).toMatchObject({ name: 'Pat Applicant', phone: '555-0100', source: 'Phone screen', stageId: (await stageIds(testApp))[0] })
    expect(lead.events?.map((event) => event.actor)).toEqual(['user:1'])
    // DESIGN.md (Email): a lead entered by hand is not a submission, so the
    // pipeline that acknowledges one is not fired.
    expect(created).toEqual([])
  })

  it('refuses a lead nobody could answer', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads', jsonRequest('POST', { name: 'No Contact' }, authorization))
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'email_or_phone_required' })
  })
})

describe('GET /api/v1/leads/:id', () => {
  it('returns the record with its timeline', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', cdl_class: 'A' })

    const lead = await detail(testApp, authorization, await onlyLeadId(testApp))
    expect(lead).toMatchObject({ name: 'Dana Rivers', stageName: 'New', fields: { cdl_class: 'A' } })
    expect(lead.events).toMatchObject([{ type: 'created', payload: { via: 'intake' } }])
  })

  it('404s an unknown lead, and 400s a malformed id', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const missing = await testApp.app.request('/api/v1/leads/9999', { headers: { authorization } })
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({ error: 'not_found' })

    const malformed = await testApp.app.request('/api/v1/leads/abc', { headers: { authorization } })
    expect(malformed.status).toBe(400)
  })
})

describe('PATCH /api/v1/leads/:id', () => {
  it('updates contact fields and returns the post-mutation record', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(
      `/api/v1/leads/${id}`,
      jsonRequest('PATCH', { name: '  Dana R. Rivers  ', email: 'Dana.Rivers@Example.com' }, authorization),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: LeadResponse }
    expect(body.lead).toMatchObject({ name: 'Dana R. Rivers', email: 'dana.rivers@example.com' })
    expect(body.lead.events).toHaveLength(1)
  })

  it('leaves the intake payload alone', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', cdl_class: 'A' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(
      `/api/v1/leads/${id}`,
      jsonRequest('PATCH', { fields: { cdl_class: 'tampered' } }, authorization),
    )
    expect(res.status).toBe(200)
    expect((await detail(testApp, authorization, id)).fields).toEqual({ cdl_class: 'A' })
  })

  it('treats a patch that names no contact field as a no-op', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(`/api/v1/leads/${id}`, jsonRequest('PATCH', {}, authorization))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      lead: { name: 'Dana Rivers', email: 'dana@example.com' },
    })
  })

  it('clears a field with null', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', phone: '555-0100' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(`/api/v1/leads/${id}`, jsonRequest('PATCH', { email: null }, authorization))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ lead: { email: null, phone: '555-0100' } })
  })

  it('refuses an edit that would leave the lead uncontactable', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(`/api/v1/leads/${id}`, jsonRequest('PATCH', { email: null }, authorization))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'email_or_phone_required' })
    expect((await detail(testApp, authorization, id)).email).toBe('dana@example.com')
  })

  it('accepts swapping the only contact route in one patch', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(
      `/api/v1/leads/${id}`,
      jsonRequest('PATCH', { email: null, phone: '555-0100' }, authorization),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ lead: { email: null, phone: '555-0100' } })
  })

  it('rejects a non-string contact value', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await testApp.app.request(
      `/api/v1/leads/${await onlyLeadId(testApp)}`,
      jsonRequest('PATCH', { phone: { number: '555-0100' } }, authorization),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_contact' })
  })

  it('404s an unknown lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads/9999', jsonRequest('PATCH', { name: 'Nope' }, authorization))
    expect(res.status).toBe(404)
  })
})

describe('POST /api/v1/leads/:id/stage', () => {
  it('moves the lead and writes the event in the same transaction', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)
    const [newStage, contacted] = await stageIds(testApp)

    const res = await testApp.app.request(
      `/api/v1/leads/${id}/stage`,
      jsonPost({ stageId: contacted }, { authorization }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: LeadResponse }
    expect(body.lead).toMatchObject({ stageId: contacted, stageName: 'Contacted' })
    expect(body.lead.events?.at(-1)).toMatchObject({
      type: 'stage_changed',
      actor: 'user:1',
      payload: { from: { id: newStage, name: 'New' }, to: { id: contacted, name: 'Contacted' } },
    })

    const stored = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, id))
    expect(stored.map((event) => event.type)).toEqual(['created', 'stage_changed'])
  })

  it('writes no event for a move to the stage the lead is already in', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)
    const [newStage] = await stageIds(testApp)

    const res = await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: newStage }, { authorization }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: LeadResponse }
    expect(body.lead.stageId).toBe(newStage)
    expect(body.lead.events).toHaveLength(1)
  })

  it('422s an unknown stage and leaves the lead where it was', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)
    const [newStage] = await stageIds(testApp)

    const res = await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: 9999 }, { authorization }))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_stage' })
    expect((await detail(testApp, authorization, id)).stageId).toBe(newStage)
  })

  it.each([
    ['a missing stageId', {}],
    ['a string stageId', { stageId: 'contacted' }],
    ['a fractional stageId', { stageId: 1.5 }],
    ['a zero stageId', { stageId: 0 }],
  ])('422s %s', async (_label, body) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await testApp.app.request(`/api/v1/leads/${await onlyLeadId(testApp)}/stage`, jsonPost(body, { authorization }))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_stage' })
  })

  it('404s an unknown lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [stage] = await stageIds(testApp)
    const res = await testApp.app.request('/api/v1/leads/9999/stage', jsonPost({ stageId: stage }, { authorization }))
    expect(res.status).toBe(404)
  })
})

describe('POST /api/v1/leads/:id/notes', () => {
  it('appends a note to the timeline and returns the post-mutation state', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    const id = await onlyLeadId(testApp)

    const res = await testApp.app.request(
      `/api/v1/leads/${id}/notes`,
      jsonPost({ note: '  Left a voicemail.  ' }, { authorization }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: LeadResponse }
    expect(body.lead.events?.at(-1)).toMatchObject({
      type: 'note_added',
      actor: 'user:1',
      payload: { note: 'Left a voicemail.' },
    })
  })

  it.each([
    ['a blank note', { note: '   ' }],
    ['a missing note', {}],
    ['a non-string note', { note: 42 }],
    ['an over-long note', { note: 'x'.repeat(MAX_NOTE_LENGTH + 1) }],
  ])('400s %s', async (_label, body) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })

    const res = await testApp.app.request(`/api/v1/leads/${await onlyLeadId(testApp)}/notes`, jsonPost(body, { authorization }))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_note' })
  })

  it('404s an unknown lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads/9999/notes', jsonPost({ note: 'hi' }, { authorization }))
    expect(res.status).toBe(404)
  })
})

describe('POST /api/v1/leads/:id/not-spam', () => {
  it('promotes the lead, records it, and fires the suppressed pipeline', async () => {
    const onLeadCreated = vi.fn<(lead: CreatedLead) => void>()
    const testApp = await createTestApp({ onLeadCreated })
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', [HONEYPOT_FIELD]: 'x' })
    expect(onLeadCreated).not.toHaveBeenCalled()

    const id = await onlyLeadId(testApp)
    const res = await testApp.app.request(`/api/v1/leads/${id}/not-spam`, jsonPost({}, { authorization }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: LeadResponse }
    expect(body.lead.isSpam).toBe(false)
    expect(body.lead.events?.at(-1)).toMatchObject({
      type: 'note_added',
      actor: 'user:1',
      payload: { note: NOT_SPAM_NOTE, system: true },
    })
    expect(onLeadCreated).toHaveBeenCalledTimes(1)
    expect(onLeadCreated.mock.calls[0]?.[0]).toMatchObject({ id, isSpam: false })
  })

  it('fires nothing on a second call, so a double click cannot double-send', async () => {
    const onLeadCreated = vi.fn<(lead: CreatedLead) => void>()
    const testApp = await createTestApp({ onLeadCreated })
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', [HONEYPOT_FIELD]: 'x' })
    const id = await onlyLeadId(testApp)

    await testApp.app.request(`/api/v1/leads/${id}/not-spam`, jsonPost({}, { authorization }))
    const second = await testApp.app.request(`/api/v1/leads/${id}/not-spam`, jsonPost({}, { authorization }))

    expect(second.status).toBe(200)
    expect(onLeadCreated).toHaveBeenCalledTimes(1)
    const events = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, id))
    expect(events.filter((event) => event.type === 'note_added')).toHaveLength(1)
  })

  it('survives a hook that throws — the lead is already promoted', async () => {
    const onLeadCreated = vi.fn(() => {
      throw new Error('smtp is down')
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const testApp = await createTestApp({ onLeadCreated })
    const authorization = await setupAdmin(testApp)
    await submit(testApp, { name: 'Dana Rivers', email: 'dana@example.com', [HONEYPOT_FIELD]: 'x' })

    const res = await testApp.app.request(
      `/api/v1/leads/${await onlyLeadId(testApp)}/not-spam`,
      jsonPost({}, { authorization }),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ lead: { isSpam: false } })
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('404s an unknown lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads/9999/not-spam', jsonPost({}, { authorization }))
    expect(res.status).toBe(404)
  })
})
