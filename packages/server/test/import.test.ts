import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { heldAttachments, leadAttachments, leadEvents, leadMessages, leads, pipelines } from '../src/db/schema.ts'
import { splitForward } from '../src/inbound/forward.ts'
import { startReceiver, type RunningReceiver } from '../src/inbound/receiver.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

const REPLY_DOMAIN = 'reply.example.com'
const USER_EMAIL = 'user@example.com'
let receiver: RunningReceiver | undefined

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await receiver?.close()
  receiver = undefined
  await cleanupTestApps()
  vi.restoreAllMocks()
})

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function setup(options: { dmarcFails?: boolean } = {}) {
  const testApp = await createTestApp()
  await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email: USER_EMAIL })
  const user = await operatorAuth(testApp, userId)
  await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })
  receiver = await startReceiver({
    tenants: new SingleTenantProvider(testApp.tenant),
    host: '127.0.0.1',
    port: 0,
    quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
    checkDmarc: async () => (options.dmarcFails === true ? 'fail' : 'pass'),
  })
  const res = await testApp.app.request(
    '/api/v1/leads',
    request('POST', { name: 'Dana', email: 'dana@example.com' }, user),
  )
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  // Old enough that the forwarded thread's dates fall after it.
  await testApp.db
    .update(leads)
    .set({ createdAt: new Date('2026-01-01T00:00:00Z'), replyToken: 'abcdefghij' })
    .where(eq(leads.id, leadId))
  return { testApp, user, userId, leadId, port: receiver.port, token: `abcdefghij@${REPLY_DOMAIN}` }
}

function mail(port: number, message: Record<string, unknown>) {
  const transport = createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true, logger: false })
  return transport.sendMail({ from: USER_EMAIL, subject: 'Fwd: Interview', text: 'FYI', ...message })
}

async function messagesOf(testApp: TestApp, leadId: number) {
  return await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
}

async function leadRow(testApp: TestApp, leadId: number) {
  return (await testApp.db.select().from(leads).where(eq(leads.id, leadId)))[0]!
}

async function eml(message: Record<string, unknown>): Promise<Buffer> {
  return new MailComposer({ subject: 'Interview', text: 'Hello', ...message }).compile().build()
}

const GMAIL_THREAD = `Adding this to Philo.

---------- Forwarded message ---------
From: Dana <dana@example.com>
Date: Tue, Nov 3, 2026 at 9:15 AM
Subject: Re: Interview
To: User <${USER_EMAIL}>

Tuesday works for me.

On Mon, Nov 2, 2026 at 4:00 PM User <${USER_EMAIL}> wrote:
> Can you come in Tuesday?

---------- Forwarded message ---------
From: User <${USER_EMAIL}>
Date: Mon, Nov 2, 2026 at 4:00 PM
Subject: Interview
To: Dana <dana@example.com>

Can you come in Tuesday?
`

describe('splitting a forward (ADR-0019, 5.5)', () => {
  it('reads Gmail, Apple Mail and Outlook markers', () => {
    const gmail = splitForward(GMAIL_THREAD)!
    expect(gmail.note).toBe('Adding this to Philo.')
    expect(gmail.parts.map((part) => [part.from, part.subject, part.to])).toEqual([
      ['dana@example.com', 'Re: Interview', USER_EMAIL],
      [USER_EMAIL, 'Interview', 'dana@example.com'],
    ])
    expect(gmail.parts[0]!.body).toContain('Tuesday works for me.')
    expect(gmail.parts[0]!.date?.getFullYear()).toBe(2026)

    const apple = splitForward(
      'Begin forwarded message:\n\nFrom: Dana <dana@example.com>\nSubject: Hello\nDate: November 3, 2026 at 9:15:00 AM EST\nTo: x@example.com\n\nHi there',
    )!
    expect(apple.parts[0]).toMatchObject({ from: 'dana@example.com', subject: 'Hello', body: 'Hi there' })
    expect(apple.parts[0]!.date).toBeInstanceOf(Date)

    const outlook = splitForward(
      'See below\n\n________________________________\nFrom: Dana [mailto:dana@example.com]\nSent: Tuesday, November 3, 2026 9:15 AM\nTo: User\nSubject: Hello\n\nHi there',
    )!
    expect(outlook.parts[0]).toMatchObject({ from: 'dana@example.com', subject: 'Hello', body: 'Hi there' })
    expect(outlook.parts[0]!.date).toBeInstanceOf(Date)
  })

  it('splits nothing without a marker and a From, and ignores quoted markers', () => {
    expect(splitForward('Just a note')).toBeUndefined()
    expect(splitForward('---------- Forwarded message ---------\nno headers here')).toBeUndefined()
    expect(splitForward('> ---------- Forwarded message ---------\n> From: a@example.com\n')).toBeUndefined()
  })
})

describe('forwarding to a lead’s address (5.5)', () => {
  it('splits a forward from the business into imported messages with their own dates and direction', async () => {
    const { testApp, userId, leadId, port, token } = await setup()
    await mail(port, { to: token, text: GMAIL_THREAD })

    const rows = await messagesOf(testApp, leadId)
    expect(rows.map((row) => [row.kind, row.direction, row.status, row.fromAddr, row.subject])).toEqual([
      ['imported', 'in', 'received', 'dana@example.com', 'Re: Interview'],
      ['imported', 'out', 'sent', USER_EMAIL, 'Interview'],
    ])
    expect(rows.every((row) => row.actor === `user:${userId}`)).toBe(true)
    const [reply, sent] = rows
    expect(reply!.sentAt!.getUTCDate()).toBe(3)
    expect(sent!.sentAt!.getUTCDate()).toBe(2)
    const lead = await leadRow(testApp, leadId)
    expect(lead.lastReplyAt?.getTime()).toBe(reply!.sentAt!.getTime())
    expect(lead.lastContactAt?.getTime()).toBe(sent!.sentAt!.getTime())

    const events = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId))
    const sentEvent = events.find((event) => event.type === 'message_sent')!
    expect(JSON.parse(sentEvent.payload)).toEqual({ messageId: sent!.id, direction: 'out', kind: 'imported' })
    // On the timeline where it happened.
    expect(sentEvent.createdAt.getTime()).toBe(sent!.sentAt!.getTime())
    const note = events.find((event) => event.type === 'note_added')!
    expect(JSON.parse(note.payload)).toEqual({ note: 'Adding this to Philo.' })

    // The same thread forwarded again adds nothing.
    await mail(port, { to: token, text: GMAIL_THREAD })
    expect(await messagesOf(testApp, leadId)).toHaveLength(2)
  })

  it('counts a forward from a funnel’s From address as the business’s', async () => {
    const { testApp, leadId, port, token } = await setup()
    await testApp.db.update(pipelines).set({ fromAddress: 'recruiting@example.test' })
    await mail(port, { to: token, from: 'recruiting@example.test', text: GMAIL_THREAD })
    const rows = await messagesOf(testApp, leadId)
    expect(rows.map((row) => [row.kind, row.direction])).toEqual([
      ['imported', 'in'],
      ['imported', 'out'],
    ])
  })

  it('keeps a forward it cannot split as one message that moves no clock', async () => {
    const { testApp, leadId, port, token } = await setup()
    await mail(port, { to: token, text: 'Her earlier email said she can start Monday.' })
    const [row] = await messagesOf(testApp, leadId)
    expect(row).toMatchObject({ kind: 'imported', direction: 'in', subject: 'Interview' })
    expect(JSON.parse(row!.flags)).toEqual(['unsplit'])
    const lead = await leadRow(testApp, leadId)
    expect(lead.lastReplyAt).toBeNull()
    expect(lead.lastContactAt).toBeNull()
  })

  it('files a forward that fails DMARC as an ordinary reply, not as the business’s mail', async () => {
    const { testApp, leadId, port, token } = await setup({ dmarcFails: true })
    await mail(port, { to: token, text: GMAIL_THREAD })
    const rows = await messagesOf(testApp, leadId)
    expect(rows.map((row) => [row.kind, row.direction])).toEqual([['reply', 'in']])
    expect((await leadRow(testApp, leadId)).lastContactAt).toBeNull()
  })

  it('files mail from anyone else to the token as a reply, unsplit', async () => {
    const { testApp, leadId, port, token } = await setup()
    await mail(port, { to: token, from: 'dana@example.com', text: GMAIL_THREAD })
    expect((await messagesOf(testApp, leadId)).map((row) => row.kind)).toEqual(['reply'])
  })
})

async function upload(testApp: TestApp, user: string, leadId: number, body: Buffer | string) {
  return testApp.app.request(`/api/v1/leads/${leadId}/messages/import`, {
    method: 'POST',
    headers: { authorization: user, 'content-type': 'message/rfc822' },
    body,
  })
}

describe('uploading a .eml (5.5)', () => {
  it('files the message with its own date and direction, and only once', async () => {
    const { testApp, user, leadId } = await setup()
    const fromLead = await eml({
      from: 'Dana <dana@example.com>',
      to: USER_EMAIL,
      date: new Date('2026-11-05T12:00:00Z'),
      messageId: '<lead-1@example.com>',
      attachments: [{ filename: 'license.pdf', content: 'pdf' }],
    })
    const res = await upload(testApp, user, leadId, fromLead)
    expect(res.status).toBe(201)
    const body = (await res.json()) as { messages: { direction: string; kind: string; sentAt: string }[]; duplicates: number }
    expect(body.messages).toMatchObject([{ direction: 'in', kind: 'imported', sentAt: '2026-11-05T12:00:00.000Z' }])
    expect((await leadRow(testApp, leadId)).lastReplyAt?.toISOString()).toBe('2026-11-05T12:00:00.000Z')
    expect((await testApp.db.select().from(leadAttachments)).map((file) => file.filename)).toEqual(['license.pdf'])

    const again = await upload(testApp, user, leadId, fromLead)
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ messages: [], duplicates: 1 })
    expect(await testApp.db.select().from(leadAttachments)).toHaveLength(1)

    const fromUs = await eml({ from: USER_EMAIL, to: 'dana@example.com', date: new Date('2026-11-06T08:00:00Z') })
    const out = await upload(testApp, user, leadId, fromUs)
    expect(((await out.json()) as { messages: { direction: string }[] }).messages[0]?.direction).toBe('out')
    expect((await leadRow(testApp, leadId)).lastContactAt?.toISOString()).toBe('2026-11-06T08:00:00.000Z')
  })

  it('refuses an empty file and an unknown lead', async () => {
    const { testApp, user, leadId } = await setup()
    expect((await upload(testApp, user, leadId, '')).status).toBe(400)
    expect((await upload(testApp, user, 9999, await eml({ from: 'a@example.com' }))).status).toBe(404)
  })
})

describe('attachments on mail in the review queue (5.5)', () => {
  it('holds them until the message is assigned, then makes them lead attachments', async () => {
    const { testApp, user, leadId, port } = await setup()
    await mail(port, {
      to: `inbox@${REPLY_DOMAIN}`,
      from: 'dana@example.com',
      subject: 'My documents',
      attachments: [{ filename: 'resume.txt', content: 'experience' }],
    })
    const queue = await testApp.app.request('/api/v1/messages/unmatched', request('GET', undefined, user))
    const page = (await queue.json()) as {
      messages: { id: number; bodyText: string; attachments: { id: number; filename: string; size: number }[] }[]
    }
    const queued = page.messages[0]!
    expect(queued.bodyText).not.toContain('did not keep')
    expect(queued.attachments).toMatchObject([{ filename: 'resume.txt', size: 10 }])

    const download = await testApp.app.request(
      `/api/v1/messages/${queued.id}/attachments/${queued.attachments[0]!.id}`,
      request('GET', undefined, user),
    )
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('attachment')
    expect(await download.text()).toBe('experience')

    const assigned = await testApp.app.request(`/api/v1/messages/${queued.id}/assign`, request('POST', { leadId }, user))
    expect(assigned.status).toBe(200)
    expect(await testApp.db.select().from(heldAttachments)).toHaveLength(0)
    expect(await testApp.db.select().from(leadAttachments).where(eq(leadAttachments.leadId, leadId))).toHaveLength(1)
  })

  it('drops held attachments with a discarded message', async () => {
    const { testApp, user, port } = await setup()
    await mail(port, {
      to: `inbox@${REPLY_DOMAIN}`,
      from: 'dana@example.com',
      attachments: [{ filename: 'resume.txt', content: 'experience' }],
    })
    const [row] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.status, 'unmatched'))
    const discarded = await testApp.app.request(`/api/v1/messages/${row!.id}`, request('DELETE', undefined, user))
    expect(discarded.status).toBe(204)
    expect(await testApp.db.select().from(heldAttachments)).toHaveLength(0)
  })
})
