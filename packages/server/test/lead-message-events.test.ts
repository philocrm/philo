import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { leadMessages, leads, pushSubscriptions } from '../src/db/schema.ts'
import { ChangeFeed, type ChangeEvent } from '../src/events/feed.ts'
import { startReceiver, type RunningReceiver } from '../src/inbound/receiver.ts'
import { LiveFeed, type LiveNotification } from '../src/push/live.ts'
import { isNotifiableReply, startReplyNotifications } from '../src/push/replies.ts'
import { buildReplyNotification, type SendPush } from '../src/push/service.ts'
import { createWebhook, webhooksFor } from '../src/webhooks/service.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

/*
 * #144 — ADR-0019, "Changes and reply notifications": a message received or
 * sent on a lead publishes `lead.message` (metadata only) and `lead.updated`,
 * and a reply the receiver files by itself notifies.
 */

const REPLY_DOMAIN = 'reply.example.com'
const USER_EMAIL = 'user@example.com'
let receiver: RunningReceiver | undefined

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await receiver?.close()
  receiver = undefined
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

async function setup() {
  const sender = recordingSender()
  const changes = new ChangeFeed()
  const live = new LiveFeed()
  const testApp = createTestApp({ createEmailSender: sender.factory, changeFeed: changes, liveFeed: live })
  await setupAdmin(testApp)
  const userId = createPerson(testApp, { email: USER_EMAIL })
  const user = await operatorAuth(testApp, userId)
  await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })
  receiver = await startReceiver({
    tenant: testApp.tenant,
    host: '127.0.0.1',
    port: 0,
    quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
    checkDmarc: async () => 'pass' as const,
    changes,
  })
  const res = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', email: 'dana@example.com' }, user))
  const lead = ((await res.json()) as { lead: { id: number; funnelId: number } }).lead
  const events: ChangeEvent[] = []
  changes.listen((event) => events.push(event))
  const notices: LiveNotification[] = []
  live.listen((notice) => notices.push(notice))
  startReplyNotifications({ tenant: testApp.tenant, appUrl: TEST_APP_URL, changes, live })
  return { testApp, sender, user, userId, leadId: lead.id, funnelId: lead.funnelId, port: receiver.port, events, notices }
}

/** Writes to the lead and returns the Reply-To and Message-ID it went out with. */
async function writeToLead(testApp: TestApp, user: string, leadId: number, sender: ReturnType<typeof recordingSender>) {
  const res = await testApp.app.request(
    `/api/v1/leads/${leadId}/messages`,
    request('POST', { subject: 'Interview', body: 'Does Tuesday work?' }, user),
  )
  expect(res.status).toBe(201)
  await settle()
  const sent = sender.sent.at(-1)!
  return { replyTo: sent.replyTo!, messageId: sent.messageId! }
}

function mail(port: number, message: Record<string, unknown>) {
  const transport = createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true, logger: false })
  return transport.sendMail({ from: 'dana@example.com', subject: 'Re: Interview', text: 'Tuesday is great.', ...message })
}

function ofType(events: ChangeEvent[], type: ChangeEvent['type']): ChangeEvent[] {
  return events.filter((event) => event.type === type)
}

/** Nothing from the mail itself may ride on the event. */
function expectNoContent(event: ChangeEvent): void {
  const body = JSON.stringify(event)
  for (const leak of ['Interview', 'Tuesday', 'dana@example.com', USER_EMAIL, 'Dana']) expect(body).not.toContain(leak)
}

describe('lead.message (ADR-0019, #144)', () => {
  it('publishes a sent message once the server accepts it, with metadata only', async () => {
    const { testApp, sender, user, userId, leadId, funnelId, events, notices } = await setup()
    await writeToLead(testApp, user, leadId, sender)

    const [message] = ofType(events, 'lead.message')
    expect(ofType(events, 'lead.message')).toHaveLength(1)
    const [row] = testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId)).all()
    expect(message).toMatchObject({
      actor: `user:${userId}`,
      funnelId,
      data: { leadId, message: { id: row!.id, direction: 'out', kind: 'composed', status: 'sent', auto: false } },
    })
    expect(message!.data.lead).toBeUndefined()
    expect(message!.data.message!.at).toBe(row!.sentAt!.toISOString())
    expectNoContent(message!)
    // Then the lead as it now stands, with last_contact_at moved.
    const updated = events.slice(events.indexOf(message!) + 1).find((event) => event.type === 'lead.updated')
    expect(updated?.data.lead?.id).toBe(leadId)
    expect(notices).toEqual([])
  })

  it('publishes a reply the receiver filed exactly once, as system, and notifies', async () => {
    const { testApp, sender, user, leadId, funnelId, port, events, notices } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    events.length = 0

    await mail(port, { to: replyTo, messageId: '<once@example.com>' })
    await settle()
    const messages = ofType(events, 'lead.message')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      actor: 'system',
      funnelId,
      data: { leadId, message: { direction: 'in', kind: 'reply', status: 'received', auto: false } },
    })
    expectNoContent(messages[0]!)
    expect(ofType(events, 'lead.updated')).toHaveLength(1)
    expect(ofType(events, 'lead.updated')[0]!.data.lead?.lastReplyAt).not.toBeNull()

    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ title: 'Reply from Dana', body: 'Open Philo to read it.', tag: `philo-reply-${leadId}` })
    expect(notices[0]!.navigate).toBe(`${TEST_APP_URL.replace(/\/+$/, '')}/leads/${leadId}`)
    expect(JSON.stringify(notices[0])).not.toContain('Tuesday')

    // A sender retrying the same Message-ID adds nothing and announces nothing.
    await mail(port, { to: replyTo, messageId: '<once@example.com>' })
    await settle()
    expect(ofType(events, 'lead.message')).toHaveLength(1)
    expect(notices).toHaveLength(1)
  })

  it('announces an auto-reply as auto, and does not notify', async () => {
    const { testApp, sender, user, leadId, port, events, notices } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    events.length = 0
    await mail(port, { to: replyTo, subject: 'Out of office', headers: { 'Auto-Submitted': 'auto-replied' } })
    await settle()
    expect(ofType(events, 'lead.message')[0]?.data.message).toMatchObject({ direction: 'in', auto: true })
    expect(notices).toEqual([])
  })

  it('announces nothing for queued mail, and announces it as the person who assigns it', async () => {
    const { testApp, user, userId, leadId, port, events, notices } = await setup()
    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, subject: 'A question' })
    await settle()
    expect(events).toEqual([])

    const [queued] = testApp.db.select().from(leadMessages).where(eq(leadMessages.status, 'unmatched')).all()
    const assigned = await testApp.app.request(`/api/v1/messages/${queued!.id}/assign`, request('POST', { leadId }, user))
    expect(assigned.status).toBe(200)
    expect(ofType(events, 'lead.message')).toHaveLength(1)
    expect(ofType(events, 'lead.message')[0]).toMatchObject({
      actor: `user:${userId}`,
      data: { leadId, message: { id: queued!.id, direction: 'in', status: 'received' } },
    })
    expect(ofType(events, 'lead.updated')).toHaveLength(1)
    // The person who filed it knows already.
    expect(notices).toEqual([])
  })

  it('announces each message a forward stores, as the forwarder, without notifying', async () => {
    const { testApp, userId, leadId, port, events, notices } = await setup()
    testApp.db
      .update(leads)
      .set({ createdAt: new Date('2026-01-01T00:00:00Z'), replyToken: 'abcdefghij' })
      .where(eq(leads.id, leadId))
      .run()
    const thread = `FYI

---------- Forwarded message ---------
From: Dana <dana@example.com>
Date: Tue, Nov 3, 2026 at 9:15 AM
Subject: Re: Interview
To: User <${USER_EMAIL}>

Tuesday works for me.

---------- Forwarded message ---------
From: User <${USER_EMAIL}>
Date: Mon, Nov 2, 2026 at 4:00 PM
Subject: Interview
To: Dana <dana@example.com>

Can you come in Tuesday?
`
    await mail(port, { from: USER_EMAIL, to: `abcdefghij@${REPLY_DOMAIN}`, subject: 'Fwd: Interview', text: thread })
    await settle()
    const messages = ofType(events, 'lead.message')
    expect(messages.map((event) => [event.actor, event.data.message?.direction, event.data.message?.kind])).toEqual([
      [`user:${userId}`, 'in', 'imported'],
      [`user:${userId}`, 'out', 'imported'],
    ])
    expect(ofType(events, 'lead.updated')).toHaveLength(1)
    expect(notices).toEqual([])

    // Forwarded again: nothing new stored, nothing announced.
    events.length = 0
    await mail(port, { from: USER_EMAIL, to: `abcdefghij@${REPLY_DOMAIN}`, subject: 'Fwd: Interview', text: thread })
    await settle()
    expect(events).toEqual([])
  })

  it('announces an uploaded .eml', async () => {
    const { testApp, user, leadId, events } = await setup()
    const eml = await new MailComposer({
      from: 'dana@example.com',
      to: USER_EMAIL,
      subject: 'Interview',
      text: 'Hello',
      date: new Date(),
    })
      .compile()
      .build()
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/messages/import`, {
      method: 'POST',
      headers: { authorization: user, 'content-type': 'message/rfc822' },
      body: eml,
    })
    expect(res.status).toBe(201)
    expect(ofType(events, 'lead.message')).toHaveLength(1)
    expect(ofType(events, 'lead.updated')).toHaveLength(1)
  })

  it('announces nothing about a lead in the spam quarantine', async () => {
    const { testApp, sender, user, leadId, port, events, notices } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, leadId)).run()
    events.length = 0
    await mail(port, { to: replyTo })
    await settle()
    expect(events).toEqual([])
    expect(notices).toEqual([])
  })

  it('reaches a webhook subscribed to it on that funnel, and no other', async () => {
    const { testApp, sender, user, leadId, funnelId, port, events } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    const wants = await createWebhook(testApp.tenant, { url: 'https://hooks.example.com/a', funnelId, events: ['lead.message'] }, 'test')
    const others = await createWebhook(testApp.tenant, { url: 'https://hooks.example.com/b', events: ['lead.updated'] }, 'test')
    const every = await createWebhook(testApp.tenant, { url: 'https://hooks.example.com/c' }, 'test')
    expect(wants.ok && others.ok && every.ok).toBe(true)
    events.length = 0
    await mail(port, { to: replyTo })
    await settle()
    const [event] = ofType(events, 'lead.message')
    const targets = (await webhooksFor(testApp.db, event!)).map((target) => target.url)
    expect(targets).toEqual(['https://hooks.example.com/a', 'https://hooks.example.com/c'])
  })
})

describe('reply notifications (ADR-0019, #144)', () => {
  it('only for a non-automatic inbound message the receiver filed by itself', () => {
    const base: ChangeEvent = {
      id: 'x',
      type: 'lead.message',
      occurredAt: '',
      actor: 'system',
      funnelId: 1,
      data: { leadId: 1, message: { id: 1, direction: 'in', kind: 'reply', status: 'received', auto: false, at: '' } },
    }
    expect(isNotifiableReply(base)).toBe(true)
    expect(isNotifiableReply({ ...base, actor: 'user:1' })).toBe(false)
    expect(isNotifiableReply({ ...base, data: { ...base.data, message: { ...base.data.message!, auto: true } } })).toBe(false)
    expect(isNotifiableReply({ ...base, data: { ...base.data, message: { ...base.data.message!, direction: 'out' } } })).toBe(false)
    expect(isNotifiableReply({ ...base, type: 'lead.updated' })).toBe(false)
    expect(isNotifiableReply({ ...base, data: { ...base.data, message: { ...base.data.message!, kind: 'imported' } } })).toBe(false)
  })

  it('pushes "Reply received" to subscribed devices', async () => {
    const { testApp, sender, user, userId, leadId, port } = await setup()
    testApp.db
      .insert(pushSubscriptions)
      .values({ userId, endpoint: 'https://push.example.com/1', p256dh: 'BNc-public-key', auth: 'auth-secret' })
      .run()
    const pushed: unknown[] = []
    const send: SendPush = async (_subscription, payload) => {
      pushed.push(JSON.parse(payload))
    }
    const changes = new ChangeFeed()
    startReplyNotifications({
      tenant: testApp.tenant,
      appUrl: TEST_APP_URL,
      changes,
      push: { tenant: testApp.tenant, appUrl: TEST_APP_URL, vapidKeys: { publicKey: testApp.vapidPublicKey, privateKey: 'private' }, send },
    })
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await receiver?.close()
    receiver = await startReceiver({
      tenant: testApp.tenant,
      host: '127.0.0.1',
      port: 0,
      quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
      checkDmarc: async () => 'pass' as const,
      changes,
    })
    expect(port).not.toBe(receiver.port)
    await mail(receiver.port, { to: replyTo })
    await settle()
    expect(pushed).toEqual([
      {
        web_push: 8030,
        notification: expect.objectContaining({ title: 'Reply from Dana', tag: `philo-reply-${leadId}` }),
      },
    ])
  })

  it('names a lead without a name by its email, and one with neither generically', () => {
    const lead = { id: 7, name: null, email: 'dana@example.com' } as Parameters<typeof buildReplyNotification>[0]
    expect(buildReplyNotification(lead, 'https://app.example.com/').notification).toMatchObject({
      title: 'Reply from dana@example.com',
      navigate: 'https://app.example.com/leads/7',
    })
    expect(buildReplyNotification({ ...lead, email: null }, 'https://app.example.com').notification.title).toBe('Reply received')
  })
})
