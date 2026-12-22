import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { funnelFields, leadEvents, leads, pipelines, siteVisits, stages } from '../src/db/schema.ts'
import { MAX_REPORT_GROUPS, type FunnelReport } from '../src/reports/service.ts'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// Funnel reports — ADR-0031.

afterEach(async () => {
  await cleanupTestApps()
})

const DAY = 86_400

/** An instant in November 2026, UTC (the default business time zone). */
function nov(day: number, hour = 12): Date {
  return new Date(Date.UTC(2026, 10, day, hour))
}

interface Setup {
  testApp: TestApp
  authorization: string
  funnelId: number
  stageIds: number[]
}

async function setup(): Promise<Setup> {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  const [funnel] = await testApp.db.select({ id: pipelines.id }).from(pipelines).orderBy(asc(pipelines.id)).limit(1)
  const stageIds = (
    await testApp.db
      .select({ id: stages.id })
      .from(stages)
      .where(eq(stages.pipelineId, funnel!.id))
      .orderBy(asc(stages.position))
  ).map((stage) => stage.id)
  return { testApp, authorization, funnelId: funnel!.id, stageIds }
}

let leadCount = 0

/** A lead filed through the API, created at `createdAt`. */
async function lead(s: Setup, createdAt: Date): Promise<number> {
  leadCount += 1
  const res = await s.testApp.app.request(
    '/api/v1/leads',
    jsonPost({ name: `Lead ${leadCount}`, email: `lead${leadCount}@example.com` }, { authorization: s.authorization }),
  )
  expect(res.status).toBe(201)
  const { lead: created } = (await res.json()) as { lead: { id: number } }
  await s.testApp.db.update(leads).set({ createdAt, stageEnteredAt: createdAt }).where(eq(leads.id, created.id))
  await s.testApp.db.update(leadEvents).set({ createdAt }).where(eq(leadEvents.leadId, created.id))
  return created.id
}

/** Moves a lead, then dates the move. */
async function move(s: Setup, id: number, stageId: number, at: Date): Promise<void> {
  const res = await s.testApp.app.request(
    `/api/v1/leads/${id}/stage`,
    jsonPost({ stageId }, { authorization: s.authorization }),
  )
  expect(res.status).toBe(200)
  const [last] = await s.testApp.db
    .select({ id: leadEvents.id })
    .from(leadEvents)
    .where(eq(leadEvents.leadId, id))
    .orderBy(asc(leadEvents.id))
    .then((rows) => rows.slice(-1))
  await s.testApp.db.update(leadEvents).set({ createdAt: at }).where(eq(leadEvents.id, last!.id))
}

async function report(s: Setup, query: string, funnelId = s.funnelId): Promise<Response> {
  return await s.testApp.app.request(`/api/v1/funnels/${funnelId}/report${query}`, {
    headers: { authorization: s.authorization },
  })
}

async function readReport(s: Setup, query: string): Promise<FunnelReport> {
  const res = await report(s, query)
  expect(res.status).toBe(200)
  return ((await res.json()) as { report: FunnelReport }).report
}

describe('funnel report', () => {
  it('counts the cohort, the stages reached, time in stage and who moved leads', async () => {
    const s = await setup()
    const [newStage, contacted, qualified] = s.stageIds
    const moved = await lead(s, nov(2))
    await move(s, moved, contacted!, nov(4))
    await move(s, moved, qualified!, nov(7))
    const waiting = await lead(s, nov(3))
    const spam = await lead(s, nov(3))
    await s.testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, spam))
    await lead(s, nov(20)) // after the range

    const r = await readReport(s, '?from=2026-11-01&to=2026-11-15')
    expect(r.leads).toBe(2)
    expect(r.from).toBe('2026-11-01')
    expect(r.to).toBe('2026-11-15')
    expect(r.timezone).toBe('UTC')

    const byId = new Map(r.stages.map((stage) => [stage.id, stage]))
    expect(byId.get(newStage!)).toMatchObject({ reached: 2, reachedShare: 1, current: 1 })
    expect(byId.get(newStage!)!.timeInStage).toMatchObject({ finished: 1, medianSeconds: 2 * DAY, open: 1 })
    expect(byId.get(contacted!)).toMatchObject({ reached: 1, reachedShare: 0.5, current: 0 })
    expect(byId.get(contacted!)!.timeInStage).toMatchObject({
      finished: 1,
      medianSeconds: 3 * DAY,
      p90Seconds: 3 * DAY,
    })
    expect(byId.get(qualified!)).toMatchObject({ reached: 1, current: 1 })
    expect(byId.get(qualified!)!.timeInStage).toMatchObject({ finished: 0, medianSeconds: null, open: 1 })
    expect(r.moves).toEqual({ person: 2, rule: 0, agent: 0, system: 0 })
    expect(waiting).toBeGreaterThan(0)
  })

  it('lists new leads by ISO week, marking weeks the range clips', async () => {
    const s = await setup()
    await lead(s, nov(4)) // Wednesday of the week starting 2 November
    await lead(s, nov(10))
    await lead(s, nov(12))

    const r = await readReport(s, '?from=2026-11-04&to=2026-11-17')
    expect(r.weeks).toEqual([
      { start: '2026-11-02', leads: 1, partial: true },
      { start: '2026-11-09', leads: 2, partial: false },
      { start: '2026-11-16', leads: 0, partial: true },
    ])
  })

  it('reads days in the business time zone', async () => {
    const s = await setup()
    const set = await s.testApp.app.request('/api/v1/settings/schedule', {
      ...jsonPost({ timezone: 'America/New_York' }, { authorization: s.authorization }),
      method: 'PATCH',
    })
    expect(set.status).toBe(200)
    // 03:00 UTC on 2 November is still 1 November in New York.
    await lead(s, nov(2, 3))
    const r = await readReport(s, '?from=2026-11-02&to=2026-11-02')
    expect(r.timezone).toBe('America/New_York')
    expect(r.leads).toBe(0)
    expect((await readReport(s, '?from=2026-11-01&to=2026-11-01')).leads).toBe(1)
  })

  it('breaks the cohort down with conversion to a target stage', async () => {
    const s = await setup()
    const [, contacted] = s.stageIds
    const ads = await lead(s, nov(2))
    const ads2 = await lead(s, nov(2))
    const plain = await lead(s, nov(2))
    await s.testApp.db
      .update(leads)
      .set({ attribution: JSON.stringify({ utmSource: 'ads', gclid: 'x' }) })
      .where(eq(leads.id, ads))
    await s.testApp.db
      .update(leads)
      .set({ attribution: JSON.stringify({ utmSource: 'ads' }) })
      .where(eq(leads.id, ads2))
    await move(s, ads, contacted!, nov(3))
    expect(plain).toBeGreaterThan(0)

    const r = await readReport(s, `?from=2026-11-01&to=2026-11-15&by=utm_source&target=${contacted}`)
    expect(r.breakdown.by).toBe('utm_source')
    expect(r.breakdown.target).toMatchObject({ id: contacted })
    expect(r.breakdown.groups).toEqual([
      { value: 'ads', leads: 2, reachedTarget: 1, share: 0.5 },
      { value: '(none)', leads: 1, reachedTarget: 0, share: 0 },
    ])

    const platform = await readReport(s, '?from=2026-11-01&to=2026-11-15&by=platform')
    expect(platform.breakdown.groups).toEqual([
      { value: 'none', leads: 2, reachedTarget: null, share: null },
      { value: 'Google', leads: 1, reachedTarget: null, share: null },
    ])
  })

  it('groups by form, with "no form" for leads made through the API', async () => {
    const s = await setup()
    await lead(s, nov(2))
    const res = await s.testApp.app.request(`/api/intake/${defaultFormKey(s.testApp)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dana', email: 'dana@example.com' }),
    })
    expect(res.status).toBe(201)
    const [newest] = await s.testApp.db
      .select({ id: leads.id })
      .from(leads)
      .orderBy(asc(leads.id))
      .then((rows) => rows.slice(-1))
    await s.testApp.db
      .update(leads)
      .set({ createdAt: nov(3) })
      .where(eq(leads.id, newest!.id))

    const r = await readReport(s, '?from=2026-11-01&to=2026-11-15')
    expect(r.breakdown.by).toBe('form')
    const values = r.breakdown.groups.map((group) => group.value)
    expect(values).toContain('no form')
    expect(values).toHaveLength(2)
  })

  it(`folds groups past the largest ${MAX_REPORT_GROUPS} into (other)`, async () => {
    const s = await setup()
    for (let i = 0; i < MAX_REPORT_GROUPS + 2; i += 1) {
      const id = await lead(s, nov(2))
      await s.testApp.db
        .update(leads)
        .set({ attribution: JSON.stringify({ utmCampaign: `c${String(i).padStart(2, '0')}` }) })
        .where(eq(leads.id, id))
    }
    const r = await readReport(s, '?from=2026-11-01&to=2026-11-15&by=utm_campaign')
    expect(r.breakdown.groups).toHaveLength(MAX_REPORT_GROUPS + 1)
    expect(r.breakdown.groups.at(-1)).toEqual({ value: '(other)', leads: 2, reachedTarget: null, share: null })
  })

  it('counts close reasons on terminal stages that ask for a field', async () => {
    const s = await setup()
    const closed = s.stageIds.at(-1)!
    const [field] = await s.testApp.db
      .insert(funnelFields)
      .values({
        pipelineId: s.funnelId,
        key: 'reason',
        label: 'Reason',
        type: 'select',
        options: JSON.stringify([
          { value: 'price', label: 'Price' },
          { value: 'timing', label: 'Timing' },
        ]),
        position: 0,
      })
      .returning({ id: funnelFields.id })
    await s.testApp.db.update(stages).set({ askFieldId: field!.id }).where(eq(stages.id, closed))
    for (const reason of ['price', 'price', 'timing', undefined]) {
      const id = await lead(s, nov(2))
      await move(s, id, closed, nov(3))
      if (reason !== undefined) {
        await s.testApp.db
          .update(leads)
          .set({ fieldValues: JSON.stringify({ reason }) })
          .where(eq(leads.id, id))
      }
    }

    const r = await readReport(s, '?from=2026-11-01&to=2026-11-15')
    expect(r.closeReasons).toEqual([
      {
        stageId: closed,
        stageName: 'Closed',
        fieldId: field!.id,
        fieldKey: 'reason',
        fieldLabel: 'Reason',
        counts: [
          { value: 'Price', leads: 2 },
          { value: '(no answer)', leads: 1 },
          { value: 'Timing', leads: 1 },
        ],
      },
    ])
  })

  it('keeps a lead in the funnel it entered after it moves to another', async () => {
    const s = await setup()
    const created = await s.testApp.app.request(
      '/api/v1/funnels',
      jsonPost({ name: 'Second' }, { authorization: s.authorization }),
    )
    expect(created.status).toBe(201)
    const { funnel } = (await created.json()) as { funnel: { id: number } }
    const [otherStage] = await s.testApp.db
      .select({ id: stages.id })
      .from(stages)
      .where(eq(stages.pipelineId, funnel.id))
      .orderBy(asc(stages.position))
    const id = await lead(s, nov(2))
    await move(s, id, otherStage!.id, nov(5))

    const first = await readReport(s, '?from=2026-11-01&to=2026-11-15')
    expect(first.leads).toBe(1)
    expect(first.stages[0]).toMatchObject({ reached: 1, current: 0 })
    expect(first.stages[0]!.timeInStage).toMatchObject({ finished: 1, medianSeconds: 3 * DAY })
    const res = await report(s, '?from=2026-11-01&to=2026-11-15', funnel.id)
    expect(((await res.json()) as { report: FunnelReport }).report.leads).toBe(0)
  })

  it('defaults to the last 90 days, ending today', async () => {
    const s = await setup()
    const r = await readReport(s, '')
    const days = (Date.parse(r.to) - Date.parse(r.from)) / (DAY * 1000) + 1
    expect(days).toBe(90)
    expect(r.breakdown).toMatchObject({ by: 'form', target: null })
  })

  it('splits credit across the visits before a lead was created — ADR-0037', async () => {
    const s = await setup()
    const [, contacted] = s.stageIds
    const toured = await lead(s, nov(5))
    const direct = await lead(s, nov(5))
    await s.testApp.db
      .update(leads)
      .set({ attribution: JSON.stringify({ utmSource: 'form' }) })
      .where(eq(leads.id, toured))
    const visit = (day: number, source: string | undefined, leadId = toured) => ({
      visitorId: `visitor-${leadId}`,
      leadId,
      startedAt: nov(day),
      lastAt: nov(day),
      landingPath: '/',
      attribution: JSON.stringify(source === undefined ? {} : { utmSource: source }),
    })
    await s.testApp.db.insert(siteVisits).values([
      visit(1, 'news'),
      visit(3, undefined),
      visit(4, 'ads'),
      // After the lead was made: not a touch that led to it.
      visit(6, 'later'),
    ])
    await move(s, toured, contacted!, nov(7))
    const groups = async (model: string) =>
      (await readReport(s, `?from=2026-11-01&to=2026-11-15&by=utm_source&model=${model}&target=${contacted}`))
        .breakdown
    expect((await groups('lead')).groups).toEqual([
      { value: '(none)', leads: 1, reachedTarget: 0, share: 0 },
      { value: 'form', leads: 1, reachedTarget: 1, share: 1 },
    ])
    expect((await groups('first_touch')).groups).toEqual([
      { value: '(none)', leads: 1, reachedTarget: 0, share: 0 },
      { value: 'news', leads: 1, reachedTarget: 1, share: 1 },
    ])
    expect((await groups('last_touch')).groups.map((group) => group.value)).toEqual(['(none)', 'ads'])
    const linear = await groups('linear')
    expect(linear.model).toBe('linear')
    expect(linear.groups).toEqual([
      { value: '(none)', leads: 1.33, reachedTarget: 0.33, share: 0.25 },
      { value: 'ads', leads: 0.33, reachedTarget: 0.33, share: 1 },
      { value: 'news', leads: 0.33, reachedTarget: 0.33, share: 1 },
    ])
    expect(direct).toBeGreaterThan(0)
  })

  it('refuses a bad range, breakdown or target, and an unknown funnel', async () => {
    const s = await setup()
    const cases: [string, number, string][] = [
      ['?from=2026-11-10&to=2026-11-01', 400, 'invalid_range'],
      ['?from=2025-01-01&to=2026-11-01', 400, 'invalid_range'],
      ['?from=2026-02-30&to=2026-03-01', 400, 'invalid_range'],
      ['?to=yesterday', 400, 'invalid_range'],
      ['?by=country', 400, 'invalid_by'],
      ['?model=u_shaped', 400, 'invalid_model'],
      ['?target=999999', 400, 'invalid_target'],
      ['?target=abc', 400, 'invalid_target'],
    ]
    for (const [query, status, error] of cases) {
      const res = await report(s, query)
      expect(res.status, query).toBe(status)
      expect(await res.json(), query).toEqual({ error })
    }
    const missing = await report(s, '', 999_999)
    expect(missing.status).toBe(404)
    // A stage of another funnel is not a target here.
    const created = await s.testApp.app.request(
      '/api/v1/funnels',
      jsonPost({ name: 'Other' }, { authorization: s.authorization }),
    )
    const { funnel } = (await created.json()) as { funnel: { id: number } }
    const [foreign] = await s.testApp.db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, funnel.id))
    expect((await report(s, `?target=${foreign!.id}`)).status).toBe(400)
  })

  it('needs a signed-in user', async () => {
    const s = await setup()
    const res = await s.testApp.app.request(`/api/v1/funnels/${s.funnelId}/report`)
    expect(res.status).toBe(401)
  })
})
