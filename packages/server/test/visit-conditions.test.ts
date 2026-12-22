import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leadMessages, leadSequenceRuns, leads, stages } from '../src/db/schema.ts'
import { moveLeadStage } from '../src/leads/service.ts'
import { runDueSequences, VISIT_RECHECK_MS } from '../src/sequences/runner.ts'
import { sweepRules } from '../src/rules/service.ts'
import { joinVisitor, recordPageView, VISIT_GAP_MS } from '../src/tracking/service.ts'
import {
  cleanupTestApps,
  configureEmail,
  createTestApp,
  defaultFormKey,
  jsonPost,
  settle,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// Visit conditions on stage rules and follow-up steps — ADR-0037, roadmap 16.3.

afterEach(async () => {
  await cleanupTestApps()
})

const VISITOR = 'AbCdEfGhIjKlMnOpQrStUv'

async function stagesOf(testApp: TestApp): Promise<{ funnelId: number; stageIds: number[] }> {
  const rows = await testApp.db
    .select({ id: stages.id, funnelId: stages.pipelineId })
    .from(stages)
    .orderBy(asc(stages.pipelineId), asc(stages.position))
  const funnelId = rows[0]!.funnelId
  return { funnelId, stageIds: rows.filter((row) => row.funnelId === funnelId).map((row) => row.id) }
}

async function createRule(testApp: TestApp, admin: string, body: Record<string, unknown>) {
  const { funnelId } = await stagesOf(testApp)
  const response = await testApp.app.request(
    `/api/v1/funnels/${funnelId}/rules`,
    jsonPost(body, { authorization: admin }),
  )
  return {
    status: response.status,
    body: (await response.json()) as { rule?: { id: number; visitPath: string | null }; error?: string },
  }
}

async function enable(testApp: TestApp, admin: string, ruleId: number) {
  const { funnelId } = await stagesOf(testApp)
  const preview = await testApp.app.request(
    `/api/v1/funnels/${funnelId}/rules/${ruleId}/preview`,
    jsonPost({}, { authorization: admin }),
  )
  const { total } = (await preview.json()) as { total: number }
  const enabled = await testApp.app.request(
    `/api/v1/funnels/${funnelId}/rules/${ruleId}/enable`,
    jsonPost({ expectedCount: total }, { authorization: admin }),
  )
  expect(enabled.status).toBe(200)
  return total
}

function view(path: string) {
  return { visitorId: VISITOR, path, referrerHost: undefined, attribution: {}, token: undefined }
}

describe('a stage rule on website visits', () => {
  it('moves a lead who viewed a page under the path after entering the stage', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const [from, to] = (await stagesOf(testApp)).stageIds
    const start = Date.now()
    // Before the lead exists: joined later, but before the stage entry, so it does not count.
    await recordPageView(testApp.tenant, view('/pricing/plans'), new Date(start - 3_600_000))
    const posted = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com', _vid: VISITOR }),
    )
    expect(posted.status).toBe(201)

    const created = await createRule(testApp, admin, { fromStageId: from, toStageId: to, visitPath: '/pricing' })
    expect(created.status).toBe(201)
    expect(created.body.rule?.visitPath).toBe('/pricing')
    expect(await enable(testApp, admin, created.body.rule!.id)).toBe(0)

    // A new path could put other leads in a live rule's way, so it needs the count too.
    const { funnelId } = await stagesOf(testApp)
    const patched = await testApp.app.request(`/api/v1/funnels/${funnelId}/rules/${created.body.rule!.id}`, {
      ...jsonPost({ visitPath: '/' }, { authorization: admin }),
      method: 'PATCH',
    })
    expect(await patched.json()).toMatchObject({ error: 'expected_count_required' })

    // A page outside the path does nothing.
    await recordPageView(testApp.tenant, view('/careers'), new Date(start + 60_000))
    expect((await sweepRules(testApp.tenant, new Date(start + 120_000))).moved).toEqual([])
    // A later visit to a page under the path moves the lead.
    await recordPageView(testApp.tenant, view('/pricing'), new Date(start + VISIT_GAP_MS + 120_000))
    const [lead] = await testApp.db.select({ id: leads.id }).from(leads)
    expect((await sweepRules(testApp.tenant, new Date(start + VISIT_GAP_MS + 180_000))).moved).toEqual([
      { leadId: lead!.id, ruleId: created.body.rule!.id },
    ])
    const [moved] = await testApp.db.select({ stage: leads.currentStageId }).from(leads).where(eq(leads.id, lead!.id))
    expect(moved!.stage).toBe(to)
  })

  it('takes "/" as any page, refuses a path that is not one, and needs some condition', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const [from, to] = (await stagesOf(testApp)).stageIds
    expect((await createRule(testApp, admin, { fromStageId: from, toStageId: to, visitPath: '/' })).status).toBe(201)
    for (const visitPath of ['pricing', '/a?b=1', '/a b', 5, '/' + 'x'.repeat(200)]) {
      expect((await createRule(testApp, admin, { fromStageId: from, toStageId: to, visitPath })).body.error).toBe(
        'invalid_visit_path',
      )
    }
    expect((await createRule(testApp, admin, { fromStageId: from, toStageId: to, visitPath: null })).body.error).toBe(
      'no_conditions',
    )
  })
})

describe('a follow-up step that waits for a visit', () => {
  it('holds the step until the lead starts a new visit after the run began', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await configureEmail(testApp)
    const [, second] = (await stagesOf(testApp)).stageIds
    const saved = await testApp.app.request(`/api/v1/stages/${second}/sequence`, {
      method: 'PATCH',
      headers: { authorization: admin, 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        businessHours: false,
        steps: [{ delayMinutes: 0, subject: 'Saw you were back', body: 'Any questions?', waitForVisit: true }],
      }),
    })
    expect(saved.status).toBe(200)
    expect(
      ((await saved.json()) as { sequence: { steps: { waitForVisit: boolean }[] } }).sequence.steps[0]!.waitForVisit,
    ).toBe(true)
    const created = await testApp.app.request(
      '/api/v1/leads',
      jsonPost({ name: 'Dana', email: 'dana@example.com' }, { authorization: admin }),
    )
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    await joinVisitor(testApp.tenant, VISITOR, leadId)
    // A visit before the run starts does not count.
    await recordPageView(testApp.tenant, view('/pricing'), new Date(Date.now() - 3_600_000))
    await moveLeadStage(testApp.tenant, leadId, second!, 'user:1')
    const [run] = await testApp.db.select().from(leadSequenceRuns).where(eq(leadSequenceRuns.leadId, leadId))

    const due = new Date(run!.nextAt!.getTime() + 1000)
    await runDueSequences({ tenant: testApp.tenant, now: () => due })
    expect(await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))).toEqual([])
    const [held] = await testApp.db.select().from(leadSequenceRuns).where(eq(leadSequenceRuns.id, run!.id))
    expect(held).toMatchObject({ status: 'active', nextStep: 0 })
    expect(held!.nextAt!.getTime()).toBe(due.getTime() + VISIT_RECHECK_MS)

    const back = new Date(due.getTime() + 60_000)
    await recordPageView(testApp.tenant, view('/faq'), back)
    const recheck = new Date(held!.nextAt!.getTime() + 1000)
    await runDueSequences({ tenant: testApp.tenant, now: () => recheck })
    const messages = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
    expect(messages.map((message) => message.subject)).toEqual(['Saw you were back'])
    await settle(testApp.db)
  })
})
