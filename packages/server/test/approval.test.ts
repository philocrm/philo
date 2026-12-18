import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { leadEvents, leadMessages, pipelines } from '../src/db/schema.ts'
import {
  agentAuth,
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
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

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function setup(approval: 'off' | 'agents' | 'everyone') {
  const sender = recordingSender()
  const testApp = createTestApp({ createEmailSender: sender.factory })
  const admin = await setupAdmin(testApp)
  const personId = createPerson(testApp)
  const user = await operatorAuth(testApp, personId)
  const agent = (await agentAuth(testApp, personId)).authorization
  await configureEmail(testApp)
  const set = await testApp.app.request('/api/v1/funnels/1', request('PATCH', { approval }, admin))
  expect(set.status).toBe(200)
  expect(((await set.json()) as { funnel: { approval: string } }).funnel.approval).toBe(approval)
  const res = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', email: 'dana@example.com' }, user))
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  return { testApp, sender, user, agent, admin, leadId }
}

function compose(testApp: TestApp, auth: string, leadId: number, extra: Record<string, unknown> = {}) {
  return testApp.app.request(
    `/api/v1/leads/${leadId}/messages`,
    request('POST', { subject: 'Interview', body: 'Tuesday?', ...extra }, auth),
  )
}

async function messageOf(res: Response) {
  return ((await res.json()) as { message: { id: number; status: string; approvedBy: string | null; draftHash: string | null } })
    .message
}

describe('approve before send (ADR-0019, 5.4)', () => {
  it('holds an agent\'s email as a draft where the funnel asks, and sends a person\'s', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')

    const drafted = await messageOf(await compose(testApp, agent, leadId))
    expect(drafted.status).toBe('draft')
    const sent = await messageOf(await compose(testApp, user, leadId))
    expect(sent.status).toBe('queued')
    await settle()
    expect(sender.sent).toHaveLength(1)

    const events = testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId)).all()
    const draftedEvent = events.find((event) => event.type === 'message_drafted')
    expect(JSON.parse(draftedEvent!.payload)).toEqual({ messageId: drafted.id, direction: 'out', kind: 'composed' })
    expect(draftedEvent?.actor).toMatch(/^oauth:/)
  })

  it('lets a person edit and approve a draft, which sends it under its author', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(await compose(testApp, agent, leadId))

    const list = await testApp.app.request('/api/v1/messages/drafts', request('GET', undefined, user))
    expect(((await list.json()) as { messages: { id: number }[] }).messages.map((message) => message.id)).toEqual([drafted.id])

    const edited = await testApp.app.request(
      `/api/v1/messages/${drafted.id}`,
      request('PATCH', { body: 'Tuesday at 10?' }, agent),
    )
    expect(edited.status).toBe(200)
    const { draftHash } = await messageOf(edited)

    // An agent never approves.
    const refused = await testApp.app.request(`/api/v1/messages/${drafted.id}/approve`, request('POST', {}, agent))
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as { error: string }).error).toBe('approval_needs_person')

    const approved = await testApp.app.request(`/api/v1/messages/${drafted.id}/approve`, request('POST', { emailHash: draftHash }, user))
    expect(approved.status).toBe(200)
    expect((await messageOf(approved)).approvedBy).toMatch(/^user:/)
    await settle()
    expect(sender.sent.map((email) => email.text)).toEqual(['Tuesday at 10?'])
    const [row] = testApp.db.select().from(leadMessages).where(eq(leadMessages.id, drafted.id)).all()
    expect(row).toMatchObject({ status: 'sent' })
    expect(row?.actor).toMatch(/^oauth:/)

    const again = await testApp.app.request(`/api/v1/messages/${drafted.id}/approve`, request('POST', { emailHash: draftHash }, user))
    expect(again.status).toBe(404)
  })

  it('holds everyone\'s email in everyone mode, and the same person may approve their own', async () => {
    const { testApp, sender, user, leadId } = await setup('everyone')
    const drafted = await messageOf(await compose(testApp, user, leadId))
    expect(drafted.status).toBe('draft')
    const approved = await testApp.app.request(
      `/api/v1/messages/${drafted.id}/approve`,
      request('POST', { emailHash: drafted.draftHash }, user),
    )
    expect(approved.status).toBe(200)
    await settle()
    expect(sender.sent).toHaveLength(1)
  })

  it('always drafts when asked, even with approval off, and a draft can be discarded', async () => {
    const { testApp, sender, agent, leadId } = await setup('off')
    const drafted = await messageOf(await compose(testApp, agent, leadId, { draft: true }))
    expect(drafted.status).toBe('draft')
    const gone = await testApp.app.request(`/api/v1/messages/${drafted.id}`, request('DELETE', undefined, agent))
    expect(gone.status).toBe(204)
    await settle()
    expect(sender.sent).toHaveLength(0)
    expect(testApp.db.select().from(leadMessages).all()).toEqual([])
  })

  it('turns an agent\'s confirmed stage email into a draft', async () => {
    const { testApp, sender, admin, agent, leadId } = await setup('agents')
    const stages = (await (await testApp.app.request('/api/v1/stages', request('GET', undefined, admin))).json()) as {
      stages: { id: number }[]
    }
    const target = stages.stages[1]!.id
    await testApp.app.request(
      `/api/v1/settings/email/templates/stage_changed:${target}`,
      request('PATCH', { subject: 'Next step', body: '<p>Hi {{lead.name}}</p>' }, admin),
    )
    const moved = await testApp.app.request(`/api/v1/leads/${leadId}/stage`, request('POST', { stageId: target, sendEmail: true }, agent))
    expect(moved.status).toBe(200)
    expect(((await moved.json()) as { stageEmail: unknown }).stageEmail).toEqual({ status: 'draft', to: 'dana@example.com' })
    await settle()
    expect(sender.sent).toHaveLength(0)
    expect(testApp.db.select().from(leadMessages).all()[0]).toMatchObject({ status: 'draft', kind: 'stage_email' })
  })

  it('lets only a person change the approval setting', async () => {
    const sender = recordingSender()
    const testApp = createTestApp({ createEmailSender: sender.factory })
    const adminId = createPerson(testApp, { email: 'boss@example.com', role: 'admin' })
    const agent = (await agentAuth(testApp, adminId)).authorization
    const res = await testApp.app.request('/api/v1/funnels/1', request('PATCH', { approval: 'off' }, agent))
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('approval_needs_person')
  })

  it('refuses an approval setting it does not know', async () => {
    const { testApp, admin } = await setup('off')
    const res = await testApp.app.request('/api/v1/funnels/1', request('PATCH', { approval: 'sometimes' }, admin))
    expect(res.status).toBe(400)
    expect(testApp.db.select({ approval: pipelines.approval }).from(pipelines).all()[0]?.approval).toBe('off')
  })
})
