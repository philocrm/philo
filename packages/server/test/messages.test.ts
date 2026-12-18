import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { leadEvents, leadMessages, leads, pipelines } from '../src/db/schema.ts'
import { sweepMessages, textOfHtml } from '../src/messages/service.ts'
import {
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

async function createLead(testApp: TestApp, authorization: string, contact: Record<string, string> = { email: 'dana@example.com' }) {
  const res = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', ...contact }, authorization))
  expect(res.status).toBe(201)
  return ((await res.json()) as { lead: { id: number } }).lead.id
}

async function setup(options: { failOn?: () => boolean } = {}) {
  const sender = recordingSender(options.failOn === undefined ? {} : { failOn: options.failOn })
  const testApp = createTestApp({ createEmailSender: sender.factory, emailRetry: { maxAttempts: 2 } })
  await setupAdmin(testApp)
  const user = await operatorAuth(testApp, createPerson(testApp))
  await configureEmail(testApp)
  const leadId = await createLead(testApp, user)
  return { testApp, sender, user, leadId }
}

function compose(testApp: TestApp, user: string, leadId: number, body: unknown) {
  return testApp.app.request(`/api/v1/leads/${leadId}/messages`, request('POST', body, user))
}

describe('POST /api/v1/leads/:id/messages', () => {
  it('sends what the user wrote, as plain text with an escaped HTML twin, and records it', async () => {
    const { testApp, sender, user, leadId } = await setup()
    const res = await compose(testApp, user, leadId, { subject: '  Your   interview ', body: 'Hi Dana,\n<b>Tuesday</b> works.' })
    expect(res.status).toBe(201)
    const { message } = (await res.json()) as { message: { id: number; status: string; subject: string } }
    expect(message).toMatchObject({ status: 'queued', subject: 'Your interview' })
    await settle()

    expect(sender.sent).toHaveLength(1)
    const email = sender.sent[0]!
    expect(email).toMatchObject({ to: ['dana@example.com'], subject: 'Your interview', replyTo: 'hello@example.com' })
    expect(email.text).toBe('Hi Dana,\n<b>Tuesday</b> works.')
    expect(email.html).toContain('&lt;b&gt;Tuesday&lt;/b&gt;')
    expect(email.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/)

    const [row] = testApp.db.select().from(leadMessages).all()
    expect(row).toMatchObject({ status: 'sent', kind: 'composed', attempts: 1, messageId: email.messageId })
    const events = testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId)).all()
    const sent = events.find((event) => event.type === 'message_sent')
    expect(sent?.actor).toMatch(/^user:/)
    expect(JSON.parse(sent!.payload)).toEqual({ messageId: message.id, direction: 'out', kind: 'composed' })
    const [lead] = testApp.db.select({ lastContactAt: leads.lastContactAt }).from(leads).where(eq(leads.id, leadId)).all()
    expect(lead?.lastContactAt).not.toBeNull()
  })

  it('sends from the funnel’s From address, with a Message-ID on its domain', async () => {
    const { testApp, sender, user, leadId } = await setup()
    testApp.db.update(pipelines).set({ fromAddress: 'recruiting@example.test' }).run()
    await compose(testApp, user, leadId, { subject: 'Hi', body: 'Hello' })
    await settle()
    expect(sender.sent[0]!.messageId).toMatch(/^<[0-9a-f-]+@example\.test>$/)
    const [row] = testApp.db.select().from(leadMessages).all()
    expect(row).toMatchObject({ status: 'sent', fromAddr: 'recruiting@example.test' })
  })

  it('refuses what could not go, before storing anything', async () => {
    const { testApp, user, leadId } = await setup()
    expect((await compose(testApp, user, leadId, { subject: '', body: 'x' })).status).toBe(400)
    expect((await compose(testApp, user, leadId, { subject: 'x', body: '   ' })).status).toBe(400)
    expect((await compose(testApp, user, leadId, { subject: 'x'.repeat(201), body: 'x' })).status).toBe(400)
    expect((await compose(testApp, user, 999, { subject: 'x', body: 'x' })).status).toBe(404)

    const phoneOnly = await createLead(testApp, user, { phone: '555-0100' })
    const noEmail = await compose(testApp, user, phoneOnly, { subject: 'x', body: 'x' })
    expect(noEmail.status).toBe(422)
    expect(await noEmail.json()).toEqual({ error: 'no_email' })

    await configureEmail(testApp, { smtpHost: '' })
    const notConfigured = await compose(testApp, user, leadId, { subject: 'x', body: 'x' })
    expect(notConfigured.status).toBe(409)
    expect(testApp.db.select().from(leadMessages).all()).toEqual([])
  })

  it('keeps a failed send queued, retries it, and records the failure once', async () => {
    const { testApp, sender, user, leadId } = await setup({ failOn: () => true })
    await compose(testApp, user, leadId, { subject: 'Hi', body: 'Hello' })
    await settle()
    let [row] = testApp.db.select().from(leadMessages).all()
    expect(row).toMatchObject({ status: 'queued', attempts: 1, lastError: 'smtp refused the message' })

    await sweepMessages({ tenant: testApp.tenant, createSender: sender.factory, retry: { maxAttempts: 2 } }, new Date(Date.now() + 3_600_000))
    ;[row] = testApp.db.select().from(leadMessages).all()
    expect(row).toMatchObject({ status: 'failed', attempts: 2 })
    const types = testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId)).all().map((e) => e.type)
    expect(types.filter((type) => type === 'message_failed')).toHaveLength(1)
    expect(types).not.toContain('message_sent')
  })

  it('sends a message left queued by a restart at the next sweep', async () => {
    const { testApp, user, leadId } = await setup({ failOn: () => true })
    await compose(testApp, user, leadId, { subject: 'Hi', body: 'Hello' })
    await settle()
    // A new process, with a mail server that works this time.
    const working = recordingSender()
    await sweepMessages({ tenant: testApp.tenant, createSender: working.factory }, new Date(Date.now() + 3_600_000))
    expect(working.sent).toHaveLength(1)
    expect(testApp.db.select().from(leadMessages).all()[0]?.status).toBe('sent')
  })
})

describe('GET /api/v1/leads/:id/messages', () => {
  it('pages the thread newest first', async () => {
    const { testApp, user, leadId } = await setup()
    for (const n of [1, 2, 3]) await compose(testApp, user, leadId, { subject: `Note ${n}`, body: 'x' })
    const first = await testApp.app.request(`/api/v1/leads/${leadId}/messages?limit=2`, { headers: { authorization: user } })
    const page = (await first.json()) as { messages: { subject: string }[]; nextBefore: number | null }
    expect(page.messages.map((m) => m.subject)).toEqual(['Note 3', 'Note 2'])
    expect(page.nextBefore).not.toBeNull()
    const second = await testApp.app.request(`/api/v1/leads/${leadId}/messages?limit=2&before=${page.nextBefore}`, {
      headers: { authorization: user },
    })
    const rest = (await second.json()) as { messages: { subject: string }[]; nextBefore: number | null }
    expect(rest.messages.map((m) => m.subject)).toEqual(['Note 1'])
    expect(rest.nextBefore).toBeNull()
    expect((await testApp.app.request(`/api/v1/leads/${leadId}/messages?limit=0`, { headers: { authorization: user } })).status).toBe(400)
  })

  it('goes with the lead when it is erased', async () => {
    const { testApp, user, leadId } = await setup()
    await compose(testApp, user, leadId, { subject: 'Hi', body: 'Hello' })
    await settle()
    const res = await testApp.app.request(`/api/v1/leads/${leadId}`, request('DELETE', undefined, user))
    expect(res.status).toBe(204)
    expect(testApp.db.select().from(leadMessages).all()).toEqual([])
  })
})

describe('textOfHtml', () => {
  it('leaves no tag behind, even one split around another', () => {
    expect(textOfHtml('<p>Hi <b>there</b></p><<script>script>alert(1)<</script>/script>ok')).not.toMatch(/<script/i)
    expect(textOfHtml('<p>One</p><p>Two &amp; three</p>')).toBe('One\nTwo & three')
    expect(textOfHtml('<style>p { color: red }</style>Hello<br>world')).toBe('Hello\nworld')
  })
})
