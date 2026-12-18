import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { emailTemplates, leadEvents, leadMessages, leads, pipelines, stageRules, stages } from '../src/db/schema.ts'
import { sweepMessages } from '../src/messages/service.ts'
import { createRule, sweepRules } from '../src/rules/service.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  setupAdmin,
  type RecordingSender,
  type TestApp,
} from './support/app.ts'

const TEMPLATES = '/api/v1/settings/email/templates'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  cleanupTestApps()
  vi.restoreAllMocks()
})

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

function stageIds(testApp: TestApp): number[] {
  return testApp.db.select({ id: stages.id }).from(stages).orderBy(asc(stages.position)).all().map((row) => row.id)
}

async function createLead(testApp: TestApp, authorization: string, email: string | null = 'dana@example.com') {
  const res = await testApp.app.request(
    '/api/v1/leads',
    request('POST', { name: 'Dana', ...(email === null ? { phone: '555-0100' } : { email }) }, authorization),
  )
  expect(res.status).toBe(201)
  return ((await res.json()) as { lead: { id: number } }).lead.id
}

async function saveStageTemplate(testApp: TestApp, authorization: string, stageId: number, patch: unknown) {
  return testApp.app.request(`${TEMPLATES}/stage_changed:${stageId}`, request('PATCH', patch, authorization))
}

/** Lets a fire-and-forget send settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

interface Setup {
  testApp: TestApp
  sender: RecordingSender
  admin: string
  user: string
  stage: number
  leadId: number
}

async function setup(options: { failOn?: () => boolean; retries?: number } = {}): Promise<Setup> {
  const sender = recordingSender(options.failOn === undefined ? {} : { failOn: options.failOn })
  const testApp = createTestApp({
    createEmailSender: sender.factory,
    emailRetry: { maxAttempts: options.retries ?? 3 },
  })
  const admin = await setupAdmin(testApp)
  const user = await operatorAuth(testApp, createPerson(testApp))
  await configureEmail(testApp)
  const stage = stageIds(testApp)[1]!
  const saved = await saveStageTemplate(testApp, admin, stage, {
    subject: 'About your application, {{lead.name}}',
    body: '<p>Hi {{lead.name}}</p>',
  })
  expect(saved.status).toBe(200)
  const leadId = await createLead(testApp, user)
  return { testApp, sender, admin, user, stage, leadId }
}

describe('stage email templates', () => {
  it('creates one by saving it, lists it after the pair, and deletes it', async () => {
    const { testApp, admin, stage } = await setup()
    const list = await testApp.app.request(TEMPLATES, { headers: { authorization: admin } })
    const { templates } = (await list.json()) as { templates: { trigger: string }[] }
    expect(templates.map((t) => t.trigger)).toEqual(['new_lead_notify', 'new_lead_ack', `stage_changed:${stage}`])

    // As the SDK sends it, with the colon percent-encoded.
    const encoded = await testApp.app.request(`${TEMPLATES}/stage_changed%3A${stage}`, { headers: { authorization: admin } })
    expect(encoded.status).toBe(200)

    const removed = await testApp.app.request(`${TEMPLATES}/stage_changed:${stage}`, request('DELETE', undefined, admin))
    expect(removed.status).toBe(204)
    const again = await testApp.app.request(`${TEMPLATES}/stage_changed:${stage}`, request('DELETE', undefined, admin))
    expect(again.status).toBe(404)
  })

  it('needs both halves to create one, and a stage of this funnel', async () => {
    const testApp = createTestApp()
    const admin = await setupAdmin(testApp)
    const stage = stageIds(testApp)[1]!
    expect((await saveStageTemplate(testApp, admin, stage, { subject: 'Only a subject' })).status).toBe(400)
    expect((await saveStageTemplate(testApp, admin, 9999, { subject: 'S', body: 'B' })).status).toBe(404)
    const bad = await testApp.app.request(`${TEMPLATES}/stage_changed:abc`, request('PATCH', { subject: 'S', body: 'B' }, admin))
    expect(bad.status).toBe(404)
  })

  it('refuses to delete the arrival emails', async () => {
    const testApp = createTestApp()
    const admin = await setupAdmin(testApp)
    const res = await testApp.app.request(`${TEMPLATES}/new_lead_ack`, request('DELETE', undefined, admin))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'not_deletable' })
  })

  it('is deleted with its stage', async () => {
    const testApp = createTestApp()
    const admin = await setupAdmin(testApp)
    const stage = stageIds(testApp)[1]!
    expect((await saveStageTemplate(testApp, admin, stage, { subject: 'S', body: 'B' })).status).toBe(200)
    const res = await testApp.app.request(`/api/v1/stages/${stage}`, request('DELETE', undefined, admin))
    expect(res.status).toBe(200)
    const left = testApp.db.select().from(emailTemplates).where(eq(emailTemplates.trigger, `stage_changed:${stage}`)).all()
    expect(left).toEqual([])
  })

  it('is admin-only to edit, like every template', async () => {
    const { testApp, user, stage } = await setup()
    expect((await saveStageTemplate(testApp, user, stage, { subject: 'S', body: 'B' })).status).toBe(403)
  })
})

describe('GET /api/v1/leads/:id/stage-email/:stageId', () => {
  it('shows a user what moving would offer to send', async () => {
    const { testApp, user, stage, leadId } = await setup()
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/stage-email/${stage}`, { headers: { authorization: user } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      email: {
        to: 'dana@example.com',
        subject: 'About your application, Dana',
        body: '<p>Hi Dana</p>',
        text: 'Hi Dana',
        hash: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
      reason: null,
    })
  })

  it('says why there is nothing to send', async () => {
    const { testApp, user, stage } = await setup()
    const phoneOnly = await createLead(testApp, user, null)
    const noEmail = await testApp.app.request(`/api/v1/leads/${phoneOnly}/stage-email/${stage}`, {
      headers: { authorization: user },
    })
    expect(await noEmail.json()).toEqual({ email: null, reason: 'no_email' })
    const other = stageIds(testApp)[2]!
    const leadId = await createLead(testApp, user, 'sam@example.com')
    const none = await testApp.app.request(`/api/v1/leads/${leadId}/stage-email/${other}`, { headers: { authorization: user } })
    expect(await none.json()).toEqual({ email: null, reason: 'no_template' })
  })
})

describe('POST /api/v1/leads/:id/stage with sendEmail', () => {
  it('sends nothing unless asked', async () => {
    const { testApp, sender, user, stage, leadId } = await setup()
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/stage`, request('POST', { stageId: stage }, user))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { stageEmail: unknown }
    expect(body.stageEmail).toEqual({ status: 'not_sent', reason: 'not_requested' })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('sends the stage email when the mover confirms, records it as theirs, and counts as contact', async () => {
    const { testApp, sender, user, stage, leadId } = await setup()
    const res = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage, sendEmail: true }, user),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { lead: { stageId: number }; stageEmail: unknown }
    expect(body.lead.stageId).toBe(stage)
    expect(body.stageEmail).toEqual({ status: 'sending', to: 'dana@example.com' })
    await settle()

    expect(sender.sent).toHaveLength(1)
    expect(sender.sent[0]).toMatchObject({
      to: ['dana@example.com'],
      subject: 'About your application, Dana',
      html: '<p>Hi Dana</p>',
      replyTo: 'hello@example.com',
    })
    const events = testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId)).all()
    const sent = events.find((event) => event.type === 'message_sent')
    expect(sent?.actor).toMatch(/^user:/)
    const [message] = testApp.db.select().from(leadMessages).all()
    // The timeline holds the id, never the words — ADR-0019.
    expect(JSON.parse(sent!.payload)).toEqual({ messageId: message!.id, direction: 'out', kind: 'stage_email' })
    expect(message).toMatchObject({
      status: 'sent',
      kind: 'stage_email',
      toAddr: 'dana@example.com',
      subject: 'About your application, Dana',
      bodyHtml: '<p>Hi Dana</p>',
      bodyText: 'Hi Dana',
    })
    const [row] = testApp.db.select({ lastContactAt: leads.lastContactAt }).from(leads).where(eq(leads.id, leadId)).all()
    expect(row?.lastContactAt).not.toBeNull()
  })

  it('records the funnel’s From address on a stage email', async () => {
    const { testApp, user, stage, leadId } = await setup()
    testApp.db.update(pipelines).set({ fromAddress: 'recruiting@example.test' }).run()
    await testApp.app.request(`/api/v1/leads/${leadId}/stage`, request('POST', { stageId: stage, sendEmail: true }, user))
    await settle()
    const [message] = testApp.db.select().from(leadMessages).all()
    expect(message).toMatchObject({ status: 'sent', fromAddr: 'recruiting@example.test' })
  })

  it('does not send when the lead was already in the stage', async () => {
    const { testApp, sender, admin, user, leadId } = await setup()
    const first = stageIds(testApp)[0]!
    await saveStageTemplate(testApp, admin, first, { subject: 'S', body: 'B' })
    const res = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: first, sendEmail: true }, user),
    )
    expect(((await res.json()) as { stageEmail: unknown }).stageEmail).toEqual({ status: 'not_sent', reason: 'unchanged' })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('moves anyway and says why when there is nothing to send', async () => {
    const { testApp, sender, user } = await setup()
    const leadId = await createLead(testApp, user, 'sam@example.com')
    const other = stageIds(testApp)[2]!
    const res = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: other, sendEmail: true }, user),
    )
    const body = (await res.json()) as { lead: { stageId: number }; stageEmail: unknown }
    expect(body.lead.stageId).toBe(other)
    expect(body.stageEmail).toEqual({ status: 'not_sent', reason: 'no_template' })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('sends with the confirmed hash, and refuses to move when the email changed since', async () => {
    const { testApp, sender, admin, user, stage, leadId } = await setup()
    const offered = await testApp.app.request(`/api/v1/leads/${leadId}/stage-email/${stage}`, { headers: { authorization: user } })
    const { email } = (await offered.json()) as { email: { hash: string } }
    await saveStageTemplate(testApp, admin, stage, { body: '<p>Edited while the dialog was open</p>' })

    const stale = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage, sendEmail: true, emailHash: email.hash }, user),
    )
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ error: 'stage_email_changed' })
    const [row] = testApp.db.select({ stage: leads.currentStageId }).from(leads).where(eq(leads.id, leadId)).all()
    expect(row?.stage).not.toBe(stage)

    const fresh = await testApp.app.request(`/api/v1/leads/${leadId}/stage-email/${stage}`, { headers: { authorization: user } })
    const { email: current } = (await fresh.json()) as { email: { hash: string } }
    const ok = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage, sendEmail: true, emailHash: current.hash }, user),
    )
    expect(ok.status).toBe(200)
    await settle()
    expect(sender.sent[0]?.html).toBe('<p>Edited while the dialog was open</p>')
  })

  it('refuses a sendEmail that is not a boolean', async () => {
    const { testApp, user, stage, leadId } = await setup()
    const res = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage, sendEmail: 'yes' }, user),
    )
    expect(res.status).toBe(400)
  })

  it('retries a failed send from the queue and records the failure once when it gives up', async () => {
    const { testApp, sender, user, stage, leadId } = await setup({ failOn: () => true, retries: 3 })
    await testApp.app.request(`/api/v1/leads/${leadId}/stage`, request('POST', { stageId: stage, sendEmail: true }, user))
    await settle()
    const deps = { tenant: testApp.tenant, createSender: sender.factory, retry: { maxAttempts: 3 } }
    // Each retry is booked after the attempt before it; sweep well past each.
    await sweepMessages(deps, new Date(Date.now() + 24 * 3_600_000))
    await sweepMessages(deps, new Date(Date.now() + 48 * 3_600_000))
    expect(sender.sent).toEqual([])
    const [message] = testApp.db.select().from(leadMessages).all()
    expect(message).toMatchObject({ status: 'failed', attempts: 3, lastError: 'smtp refused the message' })
    const failed = testApp.db
      .select()
      .from(leadEvents)
      .where(eq(leadEvents.leadId, leadId))
      .all()
      .filter((event) => event.type === 'message_failed')
    expect(failed).toHaveLength(1)
    const [row] = testApp.db.select({ lastContactAt: leads.lastContactAt }).from(leads).where(eq(leads.id, leadId)).all()
    expect(row?.lastContactAt).toBeNull()
  })

  it('never sends for a rule’s move', async () => {
    const { testApp, sender, stage, leadId } = await setup()
    const { db } = testApp
    const first = stageIds(testApp)[0]!
    const rule = await createRule(testApp.tenant, 1, { fromStageId: first, condition: 'time_in_stage', hours: 1, toStageId: stage }, 'test')
    expect(rule.ok).toBe(true)
    // Enabled directly: the preview handshake is the rules suite's business.
    db.update(stageRules).set({ enabled: true }).run()
    db.update(leads).set({ stageEnteredAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(leads.id, leadId)).run()
    await sweepRules(testApp.tenant, undefined)
    await settle()
    const [row] = db.select({ stage: leads.currentStageId }).from(leads).where(eq(leads.id, leadId)).all()
    expect(row?.stage).toBe(stage)
    expect(sender.sent).toEqual([])
  })

})
