import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as dns } from 'node:dns'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import { leadEvents, leadMessages, leads } from '../src/db/schema.ts'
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
const STAFF = 'staff@staff.example'
const TOKEN = 'abcdefghij'

/**
 * mailauth 8.2.0 resolves through `dns.promises.resolve` and does not receive a
 * resolver from the receiver. These tests replace that function so the real
 * authenticate() path runs without querying the network.
 */
const originalResolve = dns.resolve
let receiver: RunningReceiver | undefined

afterEach(async () => {
  dns.resolve = originalResolve
  await receiver?.close()
  receiver = undefined
  await cleanupTestApps()
  vi.restoreAllMocks()
})

function useDns(resolve: (hostname: string, rrtype: string) => Promise<unknown>): void {
  dns.resolve = resolve as typeof dns.resolve
}

function nxdomain(): Promise<never> {
  const error = new Error('queryTxt ENOTFOUND') as NodeJS.ErrnoException
  error.code = 'ENOTFOUND'
  return Promise.reject(error)
}

function servfail(): Promise<never> {
  const error = new Error('queryTxt ESERVFAIL') as NodeJS.ErrnoException
  error.code = 'ESERVFAIL'
  return Promise.reject(error)
}

function txt(value: string): string[][] {
  return [[value]]
}

/** A published rejecting policy, and an SPF record that passes for every client. */
function publishedRecords(hostname: string, rrtype: string): Promise<string[][] | never> {
  const name = hostname.toLowerCase().replace(/\.$/, '')
  if (rrtype.toUpperCase() !== 'TXT') return nxdomain()
  if (name === '_dmarc.staff.example') return Promise.resolve(txt('v=DMARC1; p=reject'))
  if (name === 'staff.example') return Promise.resolve(txt('v=spf1 +all'))
  if (name === 'blackhole.example') return Promise.resolve(txt('v=spf1 -all'))
  return nxdomain()
}

function noPolicy(): Promise<never> {
  return nxdomain()
}

function noop(): void {}

function dnsError(hostname: string): Promise<never> {
  return hostname.toLowerCase().startsWith('_dmarc.') ? servfail() : nxdomain()
}

async function setup(): Promise<{ testApp: TestApp; userId: number; leadId: number; port: number; token: string }> {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const testApp = await createTestApp()
  await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email: STAFF })
  const user = await operatorAuth(testApp, userId)
  await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })
  receiver = await startReceiver({
    tenants: new SingleTenantProvider(testApp.tenant),
    host: '127.0.0.1',
    port: 0,
    quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
  })
  const res = await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: user },
    body: JSON.stringify({ name: 'Dana', email: 'dana@example.com' }),
  })
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  await testApp.db
    .update(leads)
    .set({ createdAt: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000), replyToken: TOKEN })
    .where(eq(leads.id, leadId))
  return { testApp, userId, leadId, port: receiver.port, token: `${TOKEN}@${REPLY_DOMAIN}` }
}

function thread(outboundAt: Date, inboundAt: Date): string {
  return `Filing this on the lead.

---------- Forwarded message ---------
From: Dana <dana@example.com>
Date: ${inboundAt.toUTCString()}
Subject: Re: Interview
To: Staff <${STAFF}>

Tuesday works for me.

---------- Forwarded message ---------
From: Staff <${STAFF}>
Date: ${outboundAt.toUTCString()}
Subject: Interview
To: Dana <dana@example.com>

Can you come in Tuesday?
`
}

async function deliver(
  port: number,
  token: string,
  options: { envelopeFrom: string; text: string },
): Promise<void> {
  const transport = createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true, logger: false })
  try {
    await transport.sendMail({
      from: `Staff <${STAFF}>`,
      to: token,
      envelope: { from: options.envelopeFrom, to: token },
      subject: 'Fwd: Interview',
      text: options.text,
    })
  } finally {
    transport.close()
  }
}

/**
 * What a positive DMARC pass is allowed to do, and an inconclusive check is not:
 * messages attributed to the staff account, outbound mail that looks sent by the
 * business, and contact clocks moved by the planted dates.
 */
async function expectNotAuthenticated(testApp: TestApp, leadId: number, userId: number): Promise<void> {
  const rows = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
  expect(rows.map((row) => [row.kind, row.direction, row.actor, row.status])).toEqual([['reply', 'in', 'system', 'received']])
  expect(JSON.parse(rows[0]!.flags)).toContain('unverified')
  const lead = (await testApp.db.select().from(leads).where(eq(leads.id, leadId)))[0]!
  expect(lead.lastContactAt).toBeNull()
  const filed = (await testApp.db
    .select()
    .from(leadEvents)
    .where(eq(leadEvents.leadId, leadId)))
    .filter((event) => event.type === 'message_received' || event.type === 'message_sent' || event.type === 'note_added')
  expect(filed.map((event) => [event.type, event.actor])).toEqual([['message_received', 'system']])
  expect(filed.some((event) => event.actor === `user:${userId}`)).toBe(false)
}

describe('inbound staff forwards require a positive DMARC pass', () => {
  it('imports a forward once DMARC and aligned SPF both pass', async () => {
    useDns(publishedRecords)
    const { testApp, userId, leadId, port, token } = await setup()
    const outboundAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    const inboundAt = new Date(Date.now() - 24 * 60 * 60 * 1000)
    await deliver(port, token, { envelopeFrom: STAFF, text: thread(outboundAt, inboundAt) })

    const rows = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
    expect(rows.map((row) => [row.kind, row.direction, row.actor, row.fromAddr])).toEqual([
      ['imported', 'in', `user:${userId}`, 'dana@example.com'],
      ['imported', 'out', `user:${userId}`, STAFF],
    ])
    const lead = (await testApp.db.select().from(leads).where(eq(leads.id, leadId)))[0]!
    expect(lead.lastContactAt?.getTime()).toBe(rows[1]!.sentAt!.getTime())
    expect(lead.lastReplyAt?.getTime()).toBe(rows[0]!.sentAt!.getTime())
  })

  it('files an explicit DMARC failure as an unverified reply, not as that staff member', async () => {
    useDns(publishedRecords)
    const { testApp, userId, leadId, port, token } = await setup()
    await deliver(port, token, {
      envelopeFrom: 'spoof@blackhole.example',
      text: thread(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), new Date(Date.now() - 24 * 60 * 60 * 1000)),
    })
    await expectNotAuthenticated(testApp, leadId, userId)
  })

  it('does not treat a domain with no DMARC policy as the staff member in the From header', async () => {
    useDns(noPolicy)
    const { testApp, userId, leadId, port, token } = await setup()
    await deliver(port, token, {
      envelopeFrom: 'spoof@blackhole.example',
      text: thread(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), new Date(Date.now() - 24 * 60 * 60 * 1000)),
    })
    await expectNotAuthenticated(testApp, leadId, userId)
  })

  it('does not attribute an unsplit message from a staff address when the domain has no DMARC policy', async () => {
    useDns(noPolicy)
    const { testApp, userId, leadId, port, token } = await setup()
    await deliver(port, token, {
      envelopeFrom: 'spoof@blackhole.example',
      text: 'Her earlier email said she can start Monday.',
    })
    await expectNotAuthenticated(testApp, leadId, userId)
  })

  it('does not treat a DMARC lookup error as the staff member in the From header', async () => {
    useDns(dnsError)
    const { testApp, userId, leadId, port, token } = await setup()
    await deliver(port, token, {
      envelopeFrom: 'spoof@blackhole.example',
      text: thread(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), new Date(Date.now() - 24 * 60 * 60 * 1000)),
    })
    await expectNotAuthenticated(testApp, leadId, userId)
  })

  it('does not authenticate the sender when the DMARC check does not answer in time', async () => {
    let release: () => void = noop
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // The lookup that authenticate() is waiting on stays open past the receiver's
    // bound. Releasing it later returns a passing policy, which must not be applied
    // after the bound already expired.
    useDns(async (hostname, rrtype) => {
      await gate
      return publishedRecords(hostname, rrtype)
    })
    const { testApp, userId, leadId, port, token } = await setup()
    try {
      const sending = deliver(port, token, {
        envelopeFrom: STAFF,
        text: thread(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), new Date(Date.now() - 24 * 60 * 60 * 1000)),
      })
      const winner = await Promise.race([
        sending.then(() => 'accepted' as const),
        new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 20_000)),
      ])
      expect(winner).toBe('accepted')
      await expectNotAuthenticated(testApp, leadId, userId)
      release()
      await sending
      await new Promise((resolve) => setTimeout(resolve, 50))
      await expectNotAuthenticated(testApp, leadId, userId)
    } finally {
      release()
    }
  }, 40_000)
})
