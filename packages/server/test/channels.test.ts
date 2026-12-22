import type { ChannelDriver, ChannelOutbound, ChannelSendResult } from '@philo/contracts'
import { asc, eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { fileChannelInbound } from '../src/channels/inbound.ts'
import { identityOfLead, linkIdentity } from '../src/channels/identities.ts'
import { leadEvents, leadMessages, leads } from '../src/db/schema.ts'
import { DEFAULT_ATTACHMENT_QUOTA } from '../src/leads/attachments.ts'
import { approveDraft, draftHashOf, queueMessage, sendMessage } from '../src/messages/service.ts'
import { assignUnmatched } from '../src/inbound/queue.ts'
import { cleanupTestApps, createTestApp, jsonPost, settle, type TestApp } from './support/app.ts'

// Channel-aware filing and sending — ADR-0034, roadmap 13.1.

afterEach(async () => {
  await cleanupTestApps()
})

function fakeDriver(answer: ChannelSendResult = { ok: true, externalId: 'ext-1' }) {
  const sent: ChannelOutbound[] = []
  const driver: ChannelDriver = {
    id: 'chat',
    capabilities: {
      subject: false,
      html: false,
      attachments: false,
      firstContact: 'lead_first',
      replyWindowHours: null,
      templates: false,
    },
    send: async (message) => {
      sent.push(message)
      return answer
    },
  }
  return { driver, sent }
}

async function newLead(testApp: TestApp): Promise<{ id: number; token: string }> {
  const res = await testApp.app.request(
    `/api/intake/${testApp.defaultFormKey}`,
    jsonPost({ name: 'Dana', email: 'dana@example.com' }),
  )
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const [row] = await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))
  const token = 'abcdefghjk'
  await testApp.db.update(leads).set({ replyToken: token }).where(eq(leads.id, row!.id))
  return { id: row!.id, token }
}

const at = new Date('2026-12-21T12:00:00Z')

describe('filing a chat message', () => {
  it('files by reply token, links the sender, and files the next one by identity', async () => {
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    const first = await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'message', from: '555', text: 'hi', externalId: '1', receivedAt: at, token: lead.token },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(first).toMatchObject({ status: 'filed', leadId: lead.id })
    expect(await identityOfLead(testApp.db, lead.id, 'chat')).toEqual({
      leadId: lead.id,
      address: '555',
      optedOut: false,
    })

    const second = await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'message', from: '555', text: 'again', externalId: '2', receivedAt: at },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(second).toMatchObject({ status: 'filed', leadId: lead.id })
    const again = await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'message', from: '555', text: 'again', externalId: '2', receivedAt: at },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(again).toEqual({ status: 'duplicate' })
    const rows = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, lead.id))
    expect(rows.map((row) => [row.channel, row.externalId, row.status])).toEqual([
      ['chat', '1', 'received'],
      ['chat', '2', 'received'],
    ])
    const [updated] = await testApp.db
      .select({ lastReplyAt: leads.lastReplyAt })
      .from(leads)
      .where(eq(leads.id, lead.id))
    expect(updated!.lastReplyAt).not.toBeNull()
  })

  it('queues a stranger, and a person filing it links them', async () => {
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    const filed = await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'message', from: '777', text: 'who is this', externalId: '9', receivedAt: at },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(filed).toMatchObject({ status: 'filed', leadId: null })
    if (filed.status !== 'filed') throw new Error('not filed')
    const assigned = await assignUnmatched(testApp.tenant, filed.id, lead.id, 'user:1', DEFAULT_ATTACHMENT_QUOTA)
    expect(assigned.ok).toBe(true)
    expect((await identityOfLead(testApp.db, lead.id, 'chat'))?.address).toBe('777')
  })

  it('records an opt-out on the lead and keeps it', async () => {
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    await linkIdentity(testApp.db, lead.id, 'chat', '555')
    const out = await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'opt_out', from: '555', receivedAt: at },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(out).toEqual({ status: 'opted_out', leadId: lead.id })
    expect((await identityOfLead(testApp.db, lead.id, 'chat'))?.optedOut).toBe(true)
    const events = await testApp.db
      .select({ type: leadEvents.type })
      .from(leadEvents)
      .where(eq(leadEvents.leadId, lead.id))
    expect(events.map((event) => event.type)).toContain('channel_opt_out')
  })
})

async function queued(testApp: TestApp, leadId: number, to = '555') {
  const message = await queueMessage(testApp.tenant, {
    leadId,
    kind: 'composed',
    channel: 'chat',
    from: 'chat',
    to,
    subject: '',
    bodyText: 'See you Tuesday',
    bodyHtml: null,
    actor: 'user:1',
  })
  return message.id
}
describe('sending on a chat channel', () => {
  it('hands the message to the driver and stores its id', async () => {
    const { driver, sent } = fakeDriver()
    const testApp = await createTestApp({ channels: new Map([['chat', driver]]) })
    const lead = await newLead(testApp)
    await linkIdentity(testApp.db, lead.id, 'chat', '555')
    const id = await queued(testApp, lead.id)
    await sendMessage({ tenant: testApp.tenant, channels: new Map([['chat', driver]]) }, id)
    await settle()
    expect(sent).toEqual([{ to: '555', subject: '', text: 'See you Tuesday', html: null, messageId: id }])
    const [row] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.id, id))
    expect([row!.status, row!.externalId]).toEqual(['sent', 'ext-1'])
  })

  it('approves a chat draft without a mail server', async () => {
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    const draft = await queueMessage(testApp.tenant, {
      leadId: lead.id,
      kind: 'composed',
      channel: 'chat',
      from: 'chat',
      to: '555',
      subject: '',
      bodyText: 'See you Tuesday',
      bodyHtml: null,
      actor: 'api_key:1',
      draft: true,
    })
    const approved = await approveDraft(testApp.tenant, draft.id, 'user:1', draftHashOf('', 'See you Tuesday'))
    expect(approved).toMatchObject({ ok: true, value: { status: 'queued' } })
  })

  // The refusal is a SQLite trigger.
  it.skipIf(process.env['PHILO_DB'] === 'postgres')('does not send again when a sent message could not be recorded', async () => {
    const { driver, sent } = fakeDriver()
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    await linkIdentity(testApp.db, lead.id, 'chat', '555')
    const id = await queued(testApp, lead.id)
    // The timeline refuses its row, so the whole record is rolled back.
    await testApp.db.run(sql`CREATE TRIGGER refuse BEFORE INSERT ON lead_events WHEN NEW.type = 'message_sent' BEGIN SELECT RAISE(ABORT, 'no'); END`)
    await sendMessage({ tenant: testApp.tenant, channels: new Map([['chat', driver]]) }, id)
    expect(sent).toHaveLength(1)
    const [row] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.id, id))
    expect(row).toMatchObject({ status: 'sent', nextAttemptAt: null })
  })

  it('fails at once with no driver, an opted-out identity, or a refusal the driver calls final', async () => {
    const { driver, sent } = fakeDriver({ ok: false, error: 'blocked by user', retryable: false })
    const testApp = await createTestApp()
    const lead = await newLead(testApp)
    await linkIdentity(testApp.db, lead.id, 'chat', '555')
    const channels = new Map([['chat', driver]])

    const noDriver = await queued(testApp, lead.id)
    await sendMessage({ tenant: testApp.tenant }, noDriver)
    const refused = await queued(testApp, lead.id)
    await sendMessage({ tenant: testApp.tenant, channels }, refused)
    await fileChannelInbound(
      testApp.tenant,
      'chat',
      { kind: 'opt_out', from: '555', receivedAt: at },
      DEFAULT_ATTACHMENT_QUOTA,
    )
    const optedOut = await queued(testApp, lead.id)
    await sendMessage({ tenant: testApp.tenant, channels }, optedOut)
    await settle()

    const rows = await testApp.db
      .select()
      .from(leadMessages)
      .where(eq(leadMessages.leadId, lead.id))
      .orderBy(asc(leadMessages.id))
    expect(rows.map((row) => [row.status, row.lastError])).toEqual([
      ['failed', 'the chat channel is not set up'],
      ['failed', 'blocked by user'],
      ['failed', 'the lead opted out of this channel'],
    ])
    expect(sent).toHaveLength(1)
  })
})
