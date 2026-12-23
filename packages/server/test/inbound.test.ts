import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import { leadAttachments, leadEvents, leadMessages, leads } from '../src/db/schema.ts'
import { purgeUnmatched, UNMATCHED_RETENTION_MS } from '../src/inbound/file.ts'
import { startReceiver, type RunningReceiver } from '../src/inbound/receiver.ts'
import { isReceiving } from '../src/inbound/state.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  settle,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

const REPLY_DOMAIN = 'reply.example.com'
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

async function setup(options: { dmarcFails?: boolean; senderHourly?: number; maxBytes?: number } = {}) {
  const sender = recordingSender()
  const testApp = await createTestApp({ createEmailSender: sender.factory })
  await setupAdmin(testApp)
  const user = await operatorAuth(testApp, await createPerson(testApp))
  await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })
  receiver = await startReceiver({
    tenants: new SingleTenantProvider(testApp.tenant),
    host: '127.0.0.1',
    port: 0,
    quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
    senderHourly: options.senderHourly,
    maxBytes: options.maxBytes,
    checkDmarc: async () => (options.dmarcFails === true ? 'fail' : 'pass'),
  })
  const res = await testApp.app.request(
    '/api/v1/leads',
    request('POST', { name: 'Dana', email: 'dana@example.com' }, user),
  )
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  return { testApp, sender, user, leadId, port: receiver.port }
}

/** Writes to the lead through the API and returns the Reply-To and Message-ID it went out with. */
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

async function rowsFor(testApp: TestApp) {
  return await testApp.db.select().from(leadMessages).where(eq(leadMessages.direction, 'in')).orderBy(leadMessages.id)
}

describe('the SMTP receiver (ADR-0020)', () => {
  it('hands out a token Reply-To while receiving, and files a reply sent to it on the lead', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    expect(isReceiving()).toBe(true)
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    expect(replyTo).toMatch(/^[a-z2-7]{10}@reply\.example\.com$/)
    const [lead] = await testApp.db.select().from(leads).where(eq(leads.id, leadId))
    expect(replyTo).toBe(`${lead!.replyToken}@${REPLY_DOMAIN}`)

    await mail(port, { to: replyTo, date: new Date(Date.now() - 60_000) })

    const [row] = await rowsFor(testApp)
    expect(row).toMatchObject({ leadId, status: 'received', kind: 'reply', fromAddr: 'dana@example.com', toAddr: replyTo })
    expect(row?.bodyText).toBe('Tuesday is great.')
    expect(JSON.parse(row!.flags)).toEqual([])
    const event = (await testApp.db
      .select()
      .from(leadEvents)
      .where(eq(leadEvents.leadId, leadId)))
      .find((entry) => entry.type === 'message_received')
    expect(JSON.parse(event!.payload)).toEqual({ messageId: row!.id, direction: 'in', kind: 'reply' })
    const [after] = await testApp.db.select().from(leads).where(eq(leads.id, leadId))
    expect(after?.lastReplyAt?.getTime()).toBe(row?.sentAt?.getTime())

    // It shows in the lead's thread.
    const thread = await testApp.app.request(`/api/v1/leads/${leadId}/messages`, request('GET', undefined, user))
    const { messages } = (await thread.json()) as { messages: { direction: string }[] }
    expect(messages.map((message) => message.direction)).toEqual(['in', 'out'])
  })

  it('takes a reply over the post-quantum key exchange (ADR-0045)', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    // A sender that accepts nothing else. The receiver's stand-in certificate is self-signed.
    const transport = createTransport({
      host: '127.0.0.1',
      port,
      requireTLS: true,
      tls: { rejectUnauthorized: false, ecdhCurve: 'X25519MLKEM768' },
    })
    await transport.sendMail({ from: 'dana@example.com', to: replyTo, subject: 'Re: Interview', text: 'Tuesday.' })
    expect(await rowsFor(testApp)).toHaveLength(1)
  })

  it('lists, sorts and filters leads by their last reply (ADR-0019)', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const other = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Sam', email: 'sam@example.com' }, user))
    const otherId = ((await other.json()) as { lead: { id: number } }).lead.id
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await mail(port, { to: replyTo })

    const quiet = await testApp.app.request('/api/v1/leads?noReplyOver=1', request('GET', undefined, user))
    const quietIds = ((await quiet.json()) as { leads: { id: number }[] }).leads.map((lead) => lead.id)
    expect(quietIds).toEqual([otherId])

    const sorted = await testApp.app.request('/api/v1/leads?sort=lastReply&order=desc', request('GET', undefined, user))
    const page = (await sorted.json()) as { leads: { id: number; lastReplyAt: string | null }[] }
    expect(page.leads.map((lead) => lead.id)).toEqual([leadId, otherId])
    expect(page.leads[0]?.lastReplyAt).not.toBeNull()
    expect(page.leads[1]?.lastReplyAt).toBeNull()

    const bad = await testApp.app.request('/api/v1/leads?noReplyOver=0', request('GET', undefined, user))
    expect(bad.status).toBe(400)
  })

  it('refuses unknown recipients during the SMTP conversation, storing nothing', async () => {
    const { testApp, port } = await setup()
    await expect(mail(port, { to: `abcdefghij@${REPLY_DOMAIN}` })).rejects.toMatchObject({ responseCode: 550 })
    await expect(mail(port, { to: 'someone@example.com' })).rejects.toMatchObject({ responseCode: 550 })
    await expect(mail(port, { to: `postmaster@${REPLY_DOMAIN}` })).rejects.toMatchObject({ responseCode: 550 })
    expect(await rowsFor(testApp)).toEqual([])
  })

  it('files mail to inbox@ on the lead whose message it replies to, else queues it', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const { messageId } = await writeToLead(testApp, user, leadId, sender)

    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, inReplyTo: messageId, references: [messageId] })
    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, from: 'dana@example.com', subject: 'Another question' })

    const rows = await rowsFor(testApp)
    expect(rows.map((row) => [row.status, row.leadId])).toEqual([
      ['received', leadId],
      ['unmatched', null],
    ])

    const queue = await testApp.app.request('/api/v1/messages/unmatched', request('GET', undefined, user))
    expect(queue.status).toBe(200)
    const page = (await queue.json()) as { messages: { id: number; suggestedLeadIds: number[] }[] }
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]?.suggestedLeadIds).toEqual([leadId])

    const id = page.messages[0]!.id
    const assigned = await testApp.app.request(`/api/v1/messages/${id}/assign`, request('POST', { leadId }, user))
    expect(assigned.status).toBe(200)
    expect(((await assigned.json()) as { message: { status: string } }).message.status).toBe('received')
    const again = await testApp.app.request(`/api/v1/messages/${id}/assign`, request('POST', { leadId }, user))
    expect(again.status).toBe(404)
    const events = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, leadId))
    expect(events.filter((event) => event.type === 'message_received')).toHaveLength(2)
  })

  it('discards a queued message, and erasing a lead clears its queued mail', async () => {
    const { testApp, user, leadId, port } = await setup()
    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, from: 'dana@example.com' })
    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, from: 'other@example.com' })
    await mail(port, { to: `inbox@${REPLY_DOMAIN}`, from: 'other@example.com', subject: 'Second' })
    const other = (await rowsFor(testApp)).find((row) => row.fromAddr === 'other@example.com')!

    const discarded = await testApp.app.request(`/api/v1/messages/${other.id}`, request('DELETE', undefined, user))
    expect(discarded.status).toBe(204)

    const deleted = await testApp.app.request(`/api/v1/leads/${leadId}`, request('DELETE', undefined, user))
    expect(deleted.status).toBe(204)
    expect((await rowsFor(testApp)).map((row) => row.fromAddr)).toEqual(['other@example.com'])
  })

  it('files an auto-reply without counting it as a reply', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await mail(port, { to: replyTo, subject: 'Out of office', headers: { 'Auto-Submitted': 'auto-replied' } })
    const [row] = await rowsFor(testApp)
    expect(row).toMatchObject({ status: 'received', auto: true })
    const [lead] = await testApp.db.select().from(leads).where(eq(leads.id, leadId))
    expect(lead?.lastReplyAt).toBeNull()
  })

  it('files the same Message-ID once, so a sender retrying after a lost answer adds nothing', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await mail(port, { to: replyTo, messageId: '<once@example.com>' })
    await mail(port, { to: replyTo, messageId: '<once@example.com>' })
    expect(await rowsFor(testApp)).toHaveLength(1)
  })

  it('keeps attachments as lead attachments, and names one that does not fit', async () => {
    const { testApp, sender, user, leadId, port } = await setup()
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await mail(port, {
      to: replyTo,
      attachments: [
        { filename: 'resume.pdf', content: Buffer.from('%PDF-1.4 resume'), contentType: 'application/pdf' },
        { filename: 'huge.bin', content: Buffer.alloc(1100 * 1024, 1), contentType: 'application/octet-stream' },
      ],
    })
    const files = await testApp.db.select().from(leadAttachments).where(eq(leadAttachments.leadId, leadId))
    expect(files.map((file) => [file.filename, file.actor])).toEqual([['resume.pdf', 'system']])
    expect((await rowsFor(testApp))[0]?.bodyText).toContain('did not keep an attachment (over the size or storage limit): huge.bin')
  })

  it('flags mail that fails DMARC but still files it', async () => {
    const { testApp, sender, user, leadId, port } = await setup({ dmarcFails: true })
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    await mail(port, { to: replyTo })
    expect(JSON.parse((await rowsFor(testApp))[0]!.flags)).toEqual(['unverified'])
  })

  it('asks a sender over its hourly allowance to retry later', async () => {
    const { testApp, port } = await setup({ senderHourly: 1 })
    await mail(port, { to: `inbox@${REPLY_DOMAIN}` })
    await expect(mail(port, { to: `inbox@${REPLY_DOMAIN}` })).rejects.toMatchObject({ responseCode: 451 })
    expect(await rowsFor(testApp)).toHaveLength(1)
  })

  it('refuses a message over the size limit, storing nothing', async () => {
    const { testApp, port } = await setup({ maxBytes: 2048 })
    await expect(mail(port, { to: `inbox@${REPLY_DOMAIN}`, text: 'x'.repeat(8192) })).rejects.toMatchObject({
      responseCode: 552,
    })
    expect(await rowsFor(testApp)).toEqual([])
  })

  it('drops queued mail after 30 days', async () => {
    const { testApp, port } = await setup()
    await mail(port, { to: `inbox@${REPLY_DOMAIN}` })
    expect(await purgeUnmatched(testApp.tenant)).toBe(0)
    expect(await purgeUnmatched(testApp.tenant, new Date(Date.now() + UNMATCHED_RETENTION_MS + 60_000))).toBe(1)
  })

  it('falls back to the funnel reply-to when no reply domain is set', async () => {
    const { testApp, sender, user, leadId } = await setup()
    await configureEmail(testApp, { replyDomain: '' })
    const { replyTo } = await writeToLead(testApp, user, leadId, sender)
    expect(replyTo).toBe('hello@example.com')
  })
})
