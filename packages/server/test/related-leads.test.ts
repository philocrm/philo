import { readFileSync } from 'node:fs'
import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads } from '../src/db/schema.ts'
import { phoneKey } from '../src/leads/phone-key.ts'
import {
  cleanupTestApps,
  createTestApp,
  defaultFormKey,
  jsonPost,
  rawRows,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// The repeat-applicant hint — DESIGN.md (Repeat applicants).

afterEach(async () => {
  await cleanupTestApps()
})

interface Related {
  id: number
  name: string | null
  funnelName: string
  stageName: string
  matchedOn: string[]
}

async function setup() {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  return { testApp, authorization }
}

async function createLead(testApp: TestApp, authorization: string, body: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request('/api/v1/leads', jsonPost(body, { authorization }))
  expect(res.status).toBe(201)
  return ((await res.json()) as { lead: { id: number } }).lead.id
}

async function relatedOf(testApp: TestApp, authorization: string, id: number): Promise<Related[]> {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { lead: { related: Related[] } }).lead.related
}

describe('phoneKey', () => {
  it('keeps the last ten digits, so a country code and separators do not matter', () => {
    expect(phoneKey('(555) 201-4410')).toBe('5552014410')
    expect(phoneKey('+1 555.201.4410')).toBe('5552014410')
    expect(phoneKey('555 0100')).toBe('5550100')
  })

  it('has no key for a number too short to match on', () => {
    expect(phoneKey('12345')).toBeNull()
    expect(phoneKey('ask for Sam')).toBeNull()
    expect(phoneKey(null)).toBeNull()
  })
})

describe('related leads', () => {
  it('names other leads with the same email or phone, newest first, and never the lead itself', async () => {
    const { testApp, authorization } = await setup()
    const first = await createLead(testApp, authorization, {
      name: 'Dana',
      email: 'dana@example.com',
      phone: '(555) 201-4410',
    })
    const byEmail = await createLead(testApp, authorization, {
      name: 'Dana O.',
      email: 'DANA@example.com',
      phone: '555-999-0000',
    })
    const byPhone = await createLead(testApp, authorization, { name: 'D. Okafor', phone: '+1 555 201 4410' })
    await createLead(testApp, authorization, { name: 'Sam', email: 'sam@example.com', phone: '555-301-7777' })

    const related = await relatedOf(testApp, authorization, first)
    expect(related.map((lead) => [lead.id, lead.matchedOn])).toEqual([
      [byPhone, ['phone']],
      [byEmail, ['email']],
    ])
    expect(related[0]!.stageName).toBeTruthy()
    expect(related[0]!.funnelName).toBeTruthy()

    // Both ways round: the later lead names the earlier one.
    expect((await relatedOf(testApp, authorization, byPhone)).map((lead) => lead.id)).toEqual([first])
  })

  it('says when both details match', async () => {
    const { testApp, authorization } = await setup()
    const first = await createLead(testApp, authorization, { email: 'dana@example.com', phone: '5552014410' })
    const again = await createLead(testApp, authorization, { email: 'dana@example.com', phone: '555 201 4410' })
    expect(await relatedOf(testApp, authorization, again)).toMatchObject([{ id: first, matchedOn: ['email', 'phone'] }])
  })

  it('leaves out quarantined leads, and names none for a lead with nothing to match', async () => {
    const { testApp, authorization } = await setup()
    const first = await createLead(testApp, authorization, { email: 'dana@example.com' })
    const spam = await createLead(testApp, authorization, { email: 'dana@example.com' })
    await testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, spam))
    expect(await relatedOf(testApp, authorization, first)).toEqual([])

    const short = await createLead(testApp, authorization, { name: 'No number', phone: '1234' })
    await createLead(testApp, authorization, { name: 'Same digits', phone: '1234' })
    expect(await relatedOf(testApp, authorization, short)).toEqual([])
  })

  it('matches a form submission, and follows an edited phone number', async () => {
    const { testApp, authorization } = await setup()
    const entered = await createLead(testApp, authorization, { name: 'Dana', phone: '555-201-4410' })
    const res = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Dana', phone: '(555) 201 4410' }),
    )
    expect(res.status).toBeLessThan(400)
    expect(await relatedOf(testApp, authorization, entered)).toHaveLength(1)

    const patch = await testApp.app.request(`/api/v1/leads/${entered}`, {
      method: 'PATCH',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '555-777-0000' }),
    })
    expect(patch.status).toBe(200)
    expect(await relatedOf(testApp, authorization, entered)).toEqual([])
  })

  it('backfills the key for leads filed before it existed', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, { phone: '+1 (555) 201-4410' })
    await testApp.db.update(leads).set({ phoneKey: null }).where(eq(leads.id, id))
    const postgres = process.env['PHILO_DB'] === 'postgres'
    const file = postgres ? 'drizzle-pg/0005_lead_phone_key.sql' : 'drizzle/0034_lead_phone_key.sql'
    const statements = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').split('--> statement-breakpoint')
    const backfill = sql.raw(statements.at(-1)!)
    if (postgres) await rawRows(testApp.db, backfill)
    else testApp.db.run(backfill)
    const [row] = await testApp.db.select({ phoneKey: leads.phoneKey }).from(leads).where(eq(leads.id, id))
    expect(row!.phoneKey).toBe('5552014410')
  })
})
