import { and, asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leadEvents, leadMessages, leadSequenceRuns, leads, stages } from '../src/db/schema.ts'
import { moveLeadStage } from '../src/leads/service.ts'
import { runDueSequences } from '../src/sequences/runner.ts'
import { nextBusinessTime, writeTimezone } from '../src/settings/zone.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  settle,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// Follow-up sequences — ADR-0035, roadmap 14.1.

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

async function setup() {
  const testApp = await createTestApp()
  const admin = await setupAdmin(testApp)
  const user = await operatorAuth(testApp, await createPerson(testApp))
  await configureEmail(testApp)
  const rows = await testApp.db.select({ id: stages.id }).from(stages).orderBy(asc(stages.position), asc(stages.id))
  return { testApp, admin, user, first: rows[0]!.id, second: rows[1]!.id, third: rows[2]!.id }
}

async function createLead(
  testApp: TestApp,
  authorization: string,
  contact: Record<string, string> = { email: 'dana@example.com' },
) {
  const res = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', ...contact }, authorization))
  expect(res.status).toBe(201)
  return ((await res.json()) as { lead: { id: number } }).lead.id
}

const TWO_STEPS = [
  { delayMinutes: 0, subject: 'Hi {{lead.name}}', body: 'Checking in, {{lead.name}}.' },
  { delayMinutes: 60, subject: 'Still there?', body: 'One more nudge.', sendMode: 'send' },
]

async function setSequence(testApp: TestApp, admin: string, stageId: number, body: unknown) {
  return testApp.app.request(`/api/v1/stages/${stageId}/sequence`, request('PATCH', body, admin))
}

async function runOf(testApp: TestApp, leadId: number) {
  const [run] = await testApp.db.select().from(leadSequenceRuns).where(eq(leadSequenceRuns.leadId, leadId))
  return run
}

async function eventTypes(testApp: TestApp, leadId: number): Promise<string[]> {
  const rows = await testApp.db
    .select({ type: leadEvents.type })
    .from(leadEvents)
    .where(eq(leadEvents.leadId, leadId))
    .orderBy(asc(leadEvents.id))
  return rows.map((row) => row.type)
}

describe('editing a sequence', () => {
  it('reads a stage without one as off, and saves and reads back steps', async () => {
    const { testApp, admin, user, second } = await setup()
    const empty = await testApp.app.request(`/api/v1/stages/${second}/sequence`, request('GET', undefined, user))
    expect(await empty.json()).toEqual({
      sequence: { stageId: second, enabled: false, businessHours: true, steps: [] },
    })

    const res = await setSequence(testApp, admin, second, { enabled: true, businessHours: false, steps: TWO_STEPS })
    expect(res.status).toBe(200)
    const read = await testApp.app.request(`/api/v1/stages/${second}/sequence`, request('GET', undefined, user))
    const { sequence } = (await read.json()) as {
      sequence: { enabled: boolean; steps: { sendMode: string; channel: string }[] }
    }
    expect(sequence.enabled).toBe(true)
    expect(sequence.steps.map((step) => [step.channel, step.sendMode])).toEqual([
      ['email', 'draft'],
      ['email', 'send'],
    ])
  })

  it('refuses a bad step, a broken template and a user who is not an admin', async () => {
    const { testApp, admin, user, second } = await setup()
    const bad = await setSequence(testApp, admin, second, {
      steps: [TWO_STEPS[0], { delayMinutes: -1, subject: 'x', body: 'y' }],
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'invalid_step', step: 1 })
    const noSubject = await setSequence(testApp, admin, second, { steps: [{ delayMinutes: 0, body: 'y' }] })
    expect(noSubject.status).toBe(400)
    const broken = await setSequence(testApp, admin, second, {
      steps: [{ delayMinutes: 0, subject: 'x', body: '{{#if}}' }],
    })
    expect(await broken.json()).toEqual({ error: 'invalid_template', step: 0 })
    const tooMany = await setSequence(testApp, admin, second, { steps: Array.from({ length: 11 }, () => TWO_STEPS[0]) })
    expect(tooMany.status).toBe(400)
    const forbidden = await setSequence(testApp, user, second, { enabled: true })
    expect(forbidden.status).toBe(403)
  })

  it('previews each step for the sample lead or a real one', async () => {
    const { testApp, admin, user, second } = await setup()
    const leadId = await createLead(testApp, user)
    const sample = await testApp.app.request(
      `/api/v1/stages/${second}/sequence/preview`,
      request('POST', { steps: TWO_STEPS }, admin),
    )
    const { steps } = (await sample.json()) as { steps: { subject: string }[] }
    expect(steps[0]!.subject).toBe('Hi Sample Applicant')
    const real = await testApp.app.request(
      `/api/v1/stages/${second}/sequence/preview`,
      request('POST', { steps: TWO_STEPS, leadId }, admin),
    )
    expect(((await real.json()) as { steps: { body: string }[] }).steps[0]!.body).toBe('Checking in, Dana.')
  })
})

describe('running a sequence', () => {
  it('starts on entering the stage, drafts then sends each step on time, and finishes', async () => {
    const { testApp, admin, user, first, second } = await setup()
    await setSequence(testApp, admin, second, { enabled: true, businessHours: false, steps: TWO_STEPS })
    const leadId = await createLead(testApp, user)
    expect(await runOf(testApp, leadId)).toBeUndefined()
    expect(
      (await testApp.db.select({ stage: leads.currentStageId }).from(leads).where(eq(leads.id, leadId)))[0]!.stage,
    ).toBe(first)

    await moveLeadStage(testApp.tenant, leadId, second, 'user:1')
    const started = await runOf(testApp, leadId)
    expect(started).toMatchObject({ status: 'active', nextStep: 0 })

    const now = new Date(started!.nextAt!.getTime() + 1000)
    expect(await runDueSequences({ tenant: testApp.tenant, now: () => now })).toBe(1)
    const [draft] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
    expect(draft).toMatchObject({
      status: 'draft',
      subject: 'Hi Dana',
      bodyText: 'Checking in, Dana.',
      actor: `sequence:${second}`,
    })
    const after = await runOf(testApp, leadId)
    expect(after!.nextStep).toBe(1)
    expect(after!.nextAt!.getTime()).toBe(now.getTime() + 60 * 60_000)

    // Not due yet: nothing happens.
    expect(await runDueSequences({ tenant: testApp.tenant, now: () => now })).toBe(0)

    const later = new Date(now.getTime() + 61 * 60_000)
    await runDueSequences({ tenant: testApp.tenant, now: () => later })
    const messages = await testApp.db
      .select()
      .from(leadMessages)
      .where(eq(leadMessages.leadId, leadId))
      .orderBy(asc(leadMessages.id))
    expect(messages.map((message) => message.status)).toEqual(['draft', 'queued'])
    expect(await runOf(testApp, leadId)).toMatchObject({ status: 'done', nextStep: 2 })
    expect(await eventTypes(testApp, leadId)).toEqual(expect.arrayContaining(['sequence_started', 'sequence_step']))
    await settle(testApp.db)
  })

  it('sends a long message whole, with its line breaks', async () => {
    const { testApp, admin, user, second } = await setup()
    const long = 'A sentence that takes up some room. '.repeat(12).trim()
    await setSequence(testApp, admin, second, {
      enabled: true,
      businessHours: false,
      steps: [{ delayMinutes: 0, subject: 'Hi', body: `Hi {{lead.name}},\n\n${long}\n\nThanks` }],
    })
    const leadId = await createLead(testApp, user)
    await moveLeadStage(testApp.tenant, leadId, second, 'user:1')
    const due = (await runOf(testApp, leadId))!.nextAt!
    await runDueSequences({ tenant: testApp.tenant, now: () => new Date(due.getTime() + 1000) })
    const [message] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
    expect(message!.bodyText).toBe(`Hi Dana,\n\n${long}\n\nThanks`)
  })

  it('tries a step again when an error stopped it before anything was queued', async () => {
    const { testApp, admin, user, second } = await setup()
    await setSequence(testApp, admin, second, {
      enabled: true,
      businessHours: false,
      steps: [{ delayMinutes: 0, channel: 'chat', body: 'Hello' }],
    })
    const leadId = await createLead(testApp, user)
    await moveLeadStage(testApp.tenant, leadId, second, 'user:1')
    const now = new Date((await runOf(testApp, leadId))!.nextAt!.getTime() + 1000)
    const channels = {
      get() {
        throw new Error('not now')
      },
    } as unknown as ReadonlyMap<string, never>
    await runDueSequences({ tenant: testApp.tenant, channels, now: () => now })
    const run = await runOf(testApp, leadId)
    expect(run).toMatchObject({ status: 'active', nextStep: 0 })
    expect(run!.nextAt!.getTime()).toBe(now.getTime() + 5 * 60_000)
  })

  it('does not start for a sequence that is off, and turning one off stops its runs', async () => {
    const { testApp, admin, user, second } = await setup()
    await setSequence(testApp, admin, second, { enabled: false, steps: TWO_STEPS })
    const off = await createLead(testApp, user)
    await moveLeadStage(testApp.tenant, off, second, 'user:1')
    expect(await runOf(testApp, off)).toBeUndefined()

    await setSequence(testApp, admin, second, { enabled: true })
    const on = await createLead(testApp, user, { email: 'eli@example.com' })
    await moveLeadStage(testApp.tenant, on, second, 'user:1')
    expect((await runOf(testApp, on))!.status).toBe('active')
    await setSequence(testApp, admin, second, { enabled: false })
    expect(await runOf(testApp, on)).toMatchObject({ status: 'stopped', stopReason: 'sequence_off' })
  })

  it('stops when the lead moves on, replies, or cannot be reached', async () => {
    const { testApp, admin, user, second, third } = await setup()
    await setSequence(testApp, admin, second, { enabled: true, businessHours: false, steps: TWO_STEPS })

    const moved = await createLead(testApp, user)
    await moveLeadStage(testApp.tenant, moved, second, 'user:1')
    await moveLeadStage(testApp.tenant, moved, third, 'user:1')
    expect(await runOf(testApp, moved)).toMatchObject({ status: 'stopped', stopReason: 'stage_changed' })
    expect(await eventTypes(testApp, moved)).toContain('sequence_stopped')

    const replied = await createLead(testApp, user, { email: 'eli@example.com' })
    await moveLeadStage(testApp.tenant, replied, second, 'user:1')
    const run = await runOf(testApp, replied)
    await testApp.db.insert(leadMessages).values({
      leadId: replied,
      direction: 'in',
      status: 'received',
      kind: 'reply',
      fromAddr: 'eli@example.com',
      toAddr: 'jobs@example.com',
      subject: 'Re: hello',
      bodyText: 'Yes, interested.',
      messageId: '<reply-1@example.com>',
      actor: 'lead',
      createdAt: new Date(run!.startedAt.getTime() + 1000),
    })
    const now = new Date(run!.nextAt!.getTime() + 60_000)
    await runDueSequences({ tenant: testApp.tenant, now: () => now })
    expect(await runOf(testApp, replied)).toMatchObject({ status: 'stopped', stopReason: 'replied' })

    const noEmail = await createLead(testApp, user, { phone: '555-0101' })
    await moveLeadStage(testApp.tenant, noEmail, second, 'user:1')
    await runDueSequences({ tenant: testApp.tenant, now: () => now })
    expect(await runOf(testApp, noEmail)).toMatchObject({ status: 'stopped', stopReason: 'unreachable' })
    const sent = await testApp.db
      .select()
      .from(leadMessages)
      .where(and(eq(leadMessages.direction, 'out')))
    expect(sent).toEqual([])
  })

  it('waits for business hours in the business time zone', async () => {
    const { testApp, admin, user, second } = await setup()
    await writeTimezone(testApp.db, 'America/New_York')
    await setSequence(testApp, admin, second, { enabled: true, steps: TWO_STEPS })
    const leadId = await createLead(testApp, user)
    await moveLeadStage(testApp.tenant, leadId, second, 'user:1')
    // Saturday 2026-12-26, noon in New York.
    const saturday = new Date('2026-12-26T17:00:00Z')
    await testApp.db.update(leadSequenceRuns).set({ nextAt: saturday }).where(eq(leadSequenceRuns.leadId, leadId))
    await runDueSequences({ tenant: testApp.tenant, now: () => saturday })
    expect((await runOf(testApp, leadId))!.nextAt!.toISOString()).toBe('2026-12-28T14:00:00.000Z')
    expect(await testApp.db.select().from(leadMessages)).toEqual([])
  })

  it('lets a person see and stop the run from the lead', async () => {
    const { testApp, admin, user, second } = await setup()
    await setSequence(testApp, admin, second, { enabled: true, steps: TWO_STEPS })
    const leadId = await createLead(testApp, user)
    const none = await testApp.app.request(`/api/v1/leads/${leadId}/sequence`, request('GET', undefined, user))
    expect(await none.json()).toEqual({ run: null })
    await moveLeadStage(testApp.tenant, leadId, second, 'user:1')
    const active = await testApp.app.request(`/api/v1/leads/${leadId}/sequence`, request('GET', undefined, user))
    expect(((await active.json()) as { run: { status: string; steps: number } }).run).toMatchObject({
      status: 'active',
      steps: 2,
      stepsTaken: 0,
    })
    const stopped = await testApp.app.request(`/api/v1/leads/${leadId}/sequence/stop`, request('POST', {}, user))
    expect(stopped.status).toBe(200)
    expect(((await stopped.json()) as { run: { status: string; stopReason: string } }).run).toMatchObject({
      status: 'stopped',
      stopReason: 'stopped_by_person',
    })
    await settle(testApp.db)
  })
})

describe('nextBusinessTime', () => {
  it('keeps a time inside hours and moves others to the next opening', () => {
    // Tuesday 2026-12-22.
    expect(nextBusinessTime('UTC', new Date('2026-12-22T10:30:00Z')).toISOString()).toBe('2026-12-22T10:30:00.000Z')
    expect(nextBusinessTime('UTC', new Date('2026-12-22T07:00:00Z')).toISOString()).toBe('2026-12-22T09:00:00.000Z')
    expect(nextBusinessTime('UTC', new Date('2026-12-22T17:00:00Z')).toISOString()).toBe('2026-12-23T09:00:00.000Z')
    // Friday evening goes to Monday.
    expect(nextBusinessTime('UTC', new Date('2026-12-25T18:00:00Z')).toISOString()).toBe('2026-12-28T09:00:00.000Z')
    // Across a month end, in a zone behind UTC.
    expect(nextBusinessTime('America/Los_Angeles', new Date('2027-01-01T02:00:00Z')).toISOString()).toBe(
      '2027-01-01T17:00:00.000Z',
    )
  })
})
