import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { connect, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import { leadMessages } from '../src/db/schema.ts'
import { DEFAULT_SENDER_HOURLY, startReceiver, type RunningReceiver } from '../src/inbound/receiver.ts'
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

/*
 * Spec for the inbound receiver's abuse limits. The tests fail while a client
 * can store a new review-queue message for every new MAIL FROM, and while one
 * connecting address can hold every connection slot.
 *
 * The allowance `senderHourly` (default 30) is per connecting address per
 * hour. A new MAIL FROM or From header does not get its own allowance.
 * Another address has its own. The review queue keeps at most MAX_UNMATCHED_MESSAGES
 * unmatched rows; a message that would queue past that is refused with a 4xx
 * and is not inserted. Mail to a live lead token is still filed when the
 * queue is full. When more than one connection is allowed, one address
 * cannot hold all of them: the other address can still deliver.
 */

const REPLY_DOMAIN = 'reply.example.com'

/**
 * Most unmatched messages the receiver may keep. Above the default hourly
 * allowance so one address's hour still fits in the queue; a raised hourly
 * allowance must not keep filling it.
 */
const MAX_UNMATCHED_MESSAGES = DEFAULT_SENDER_HOURLY + 10

let receiver: RunningReceiver | undefined
const openSockets: Socket[] = []

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  for (const socket of openSockets.splice(0)) socket.destroy()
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

async function setup(
  options: { senderHourly?: number; maxClients?: number; holdDmarc?: boolean } = {},
) {
  const sender = recordingSender()
  const testApp = await createTestApp({ createEmailSender: sender.factory })
  await setupAdmin(testApp)
  const user = await operatorAuth(testApp, await createPerson(testApp))
  await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })

  // Both in-flight messages reach the check that sits after this await, or
  // the wait ends. A limit counted only after the await accepts both.
  let arrived = 0
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  if (options.holdDmarc === true) {
    const timer = setTimeout(() => releaseGate?.(), 500)
    timer.unref()
  }

  receiver = await startReceiver({
    tenants: new SingleTenantProvider(testApp.tenant),
    host: '127.0.0.1',
    port: 0,
    quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
    ...(options.senderHourly !== undefined ? { senderHourly: options.senderHourly } : {}),
    ...(options.maxClients !== undefined ? { maxClients: options.maxClients } : {}),
    checkDmarc: async () => {
      if (options.holdDmarc === true) {
        arrived += 1
        if (arrived >= 2) releaseGate?.()
        await gate
      }
      return 'none' as const
    },
  })
  return { testApp, sender, user, port: receiver.port }
}

async function replyToFor(testApp: TestApp, user: string, sender: ReturnType<typeof recordingSender>): Promise<string> {
  const res = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', email: 'dana@example.com' }, user))
  expect(res.status).toBe(201)
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  const sent = await testApp.app.request(
    `/api/v1/leads/${leadId}/messages`,
    request('POST', { subject: 'Interview', body: 'Does Tuesday work?' }, user),
  )
  expect(sent.status).toBe(201)
  await settle()
  const replyTo = sender.sent.at(-1)?.replyTo
  expect(replyTo).toMatch(/^[a-z2-7]{10}@reply\.example\.com$/)
  return replyTo!
}

async function unmatched(testApp: TestApp) {
  return await testApp.db.select().from(leadMessages).where(eq(leadMessages.status, 'unmatched'))
}

interface SendInput {
  to: string
  /** Header From. Rotated with the envelope, so neither address is a usable key. */
  from: string
  /** MAIL FROM. The attack picks a new one each message. */
  envelopeFrom: string
  subject?: string
  text?: string
  messageId?: string
  localAddress?: string
}

async function send(port: number, input: SendInput): Promise<{ accepted: true } | { accepted: false; code: number | undefined }> {
  const transport = createTransport({
    host: '127.0.0.1',
    port,
    secure: false,
    ignoreTLS: true,
    logger: false,
    localAddress: input.localAddress ?? '127.0.0.1',
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 5000,
  })
  try {
    await transport.sendMail({
      from: input.from,
      to: input.to,
      subject: input.subject ?? 'Hello',
      text: input.text ?? 'Short note.',
      messageId: input.messageId,
      envelope: { from: input.envelopeFrom, to: input.to },
    })
    return { accepted: true }
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'responseCode' in error && typeof error.responseCode === 'number'
        ? error.responseCode
        : undefined
    return { accepted: false, code }
  } finally {
    transport.close()
  }
}

function expectRefused(result: Awaited<ReturnType<typeof send>>, label: string): void {
  expect(result.accepted, label).toBe(false)
  if (result.accepted) return
  expect(result.code, label).toBeGreaterThanOrEqual(400)
  expect(result.code, label).toBeLessThan(500)
}

/** Holds one SMTP session open past EHLO. Resolves only when the server accepted it. */
function holdSession(port: number, localAddress: string): Promise<{ close(): void }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port, localAddress })
    openSockets.push(socket)
    let buffer = ''
    let stage: 'banner' | 'ehlo' | 'open' = 'banner'
    let settled = false
    const timer = setTimeout(() => finish(new Error(`no SMTP greeting from ${localAddress}`)), 5000)
    timer.unref()

    const finish = (error?: Error, session?: { close(): void }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined || session === undefined) {
        socket.destroy()
        reject(error ?? new Error(`SMTP session from ${localAddress} failed`))
        return
      }
      resolve(session)
    }

    socket.on('error', (error) => finish(error))
    socket.on('close', () => {
      if (stage !== 'open') finish(new Error(`SMTP session from ${localAddress} closed before it was ready`))
    })
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\r\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 2)
        newline = buffer.indexOf('\r\n')
        if (line.length < 4 || line[3] === '-') continue
        const code = Number(line.slice(0, 3))
        if (stage === 'banner') {
          if (code !== 220) {
            finish(Object.assign(new Error(line), { responseCode: code }))
            return
          }
          stage = 'ehlo'
          socket.write('EHLO attacker.example\r\n')
          continue
        }
        if (stage === 'ehlo' && code === 250) {
          stage = 'open'
          finish(undefined, {
            close() {
              socket.end('QUIT\r\n')
            },
          })
          return
        }
        if (stage === 'ehlo' && code >= 400) {
          finish(Object.assign(new Error(line), { responseCode: code }))
          return
        }
      }
    })
  })
}

describe('inbound SMTP abuse limits', () => {
  it('stops one address at its hourly allowance when every MAIL FROM is new', async () => {
    const { testApp, port } = await setup({ senderHourly: 1 })
    const inbox = `inbox@${REPLY_DOMAIN}`
    const first = await send(port, {
      to: inbox,
      from: 'one-from@example.com',
      envelopeFrom: 'one@example.com',
      messageId: '<one@example.com>',
      localAddress: '127.0.0.1',
    })
    expect(first.accepted).toBe(true)

    const rotated = await send(port, {
      to: inbox,
      from: 'two-from@example.com',
      envelopeFrom: 'two@example.com',
      messageId: '<two@example.com>',
      localAddress: '127.0.0.1',
    })
    expectRefused(rotated, 'a new envelope sender from the same address')
    expect(await unmatched(testApp)).toHaveLength(1)

    const otherAddress = await send(port, {
      to: inbox,
      from: 'three-from@example.com',
      envelopeFrom: 'three@example.com',
      messageId: '<three@example.com>',
      localAddress: '127.0.0.2',
    })
    expect(otherAddress.accepted).toBe(true)
    const rows = await unmatched(testApp)
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.leadId)).toEqual([null, null])
  })

  it('counts two in-flight messages from one address against one allowance', async () => {
    const { testApp, port } = await setup({ senderHourly: 1, holdDmarc: true })
    const inbox = `inbox@${REPLY_DOMAIN}`
    const [first, second] = await Promise.all([
      send(port, {
        to: inbox,
        from: 'left-from@example.com',
        envelopeFrom: 'left@example.com',
        messageId: '<left@example.com>',
      }),
      send(port, {
        to: inbox,
        from: 'right-from@example.com',
        envelopeFrom: 'right@example.com',
        messageId: '<right@example.com>',
      }),
    ])
    const accepted = [first, second].filter((result) => result.accepted)
    expect(accepted).toHaveLength(1)
    expect(await unmatched(testApp)).toHaveLength(1)
    const refused = [first, second].find((result) => !result.accepted)
    expect(refused).toBeDefined()
    if (refused !== undefined && !refused.accepted) expectRefused(refused, 'the second in-flight message')
  })

  it(
    'applies the default hourly allowance to one address, not to each envelope sender',
    async () => {
      const { testApp, port } = await setup()
      const inbox = `inbox@${REPLY_DOMAIN}`
      for (let i = 0; i < DEFAULT_SENDER_HOURLY; i++) {
        const result = await send(port, {
          to: inbox,
          from: `person-${i}@example.com`,
          envelopeFrom: `sender-${i}@example.com`,
          messageId: `<sender-${i}@example.com>`,
          text: 'Short note.',
        })
        expect(result.accepted, `message ${i + 1} of the allowance`).toBe(true)
      }
      const extra = await send(port, {
        to: inbox,
        from: 'one-more-from@example.com',
        envelopeFrom: 'one-more@example.com',
        messageId: '<one-more@example.com>',
      })
      expectRefused(extra, 'the message past the default hourly allowance')
      expect(await unmatched(testApp)).toHaveLength(DEFAULT_SENDER_HOURLY)
    },
    20_000,
  )

  it('refuses unmatched mail past the review-queue cap and still files a lead reply', async () => {
    const { testApp, sender, user, port } = await setup({ senderHourly: MAX_UNMATCHED_MESSAGES + 10 })
    const replyTo = await replyToFor(testApp, user, sender)
    const inbox = `inbox@${REPLY_DOMAIN}`
    for (let i = 0; i < MAX_UNMATCHED_MESSAGES; i++) {
      const result = await send(port, {
        to: inbox,
        from: `queue-from-${i}@example.com`,
        envelopeFrom: `queue-${i}@example.com`,
        messageId: `<queue-${i}@example.com>`,
        text: 'Short note.',
      })
      expect(result.accepted, `queued message ${i + 1}`).toBe(true)
    }
    expect(await unmatched(testApp)).toHaveLength(MAX_UNMATCHED_MESSAGES)

    const before = (await unmatched(testApp)).length
    const overflow = await send(port, {
      to: inbox,
      from: 'overflow-from@example.com',
      envelopeFrom: 'overflow@example.com',
      messageId: '<overflow@example.com>',
    })
    expectRefused(overflow, 'mail that would grow the review queue past its cap')
    expect(await unmatched(testApp)).toHaveLength(before)

    const reply = await send(port, {
      to: replyTo,
      from: 'dana@example.com',
      envelopeFrom: 'dana@example.com',
      messageId: '<reply@example.com>',
      subject: 'Re: Interview',
      text: 'Tuesday is great.',
    })
    expect(reply.accepted, 'a reply to the lead token').toBe(true)
    const filed = (await testApp.db
      .select()
      .from(leadMessages)
      .where(eq(leadMessages.direction, 'in')))
      .filter((row) => row.leadId !== null)
    expect(filed.map((row) => row.status)).toEqual(['received'])
    expect(await unmatched(testApp)).toHaveLength(MAX_UNMATCHED_MESSAGES)
  }, 20_000)

  it('does not let one address hold every connection slot', async () => {
    const { testApp, port } = await setup({ maxClients: 2, senderHourly: 5 })
    const held = await holdSession(port, '127.0.0.1')
    const second = await holdSession(port, '127.0.0.1').then(
      (session) => {
        session.close()
        return 'accepted' as const
      },
      () => 'refused' as const,
    )
    expect(second).toBe('refused')

    const delivered = await send(port, {
      to: `inbox@${REPLY_DOMAIN}`,
      from: 'dana@example.com',
      envelopeFrom: 'dana@example.com',
      messageId: '<from-other-address@example.com>',
      localAddress: '127.0.0.2',
    })
    expect(delivered.accepted, 'another address delivers while the first holds its slot').toBe(true)
    expect(await unmatched(testApp)).toHaveLength(1)
    held.close()
  })

  it('still refuses a new connection once every slot is taken', async () => {
    const { port } = await setup({ maxClients: 1 })
    const held = await holdSession(port, '127.0.0.1')
    const other = await holdSession(port, '127.0.0.2').then(
      (session) => {
        session.close()
        return 'accepted' as const
      },
      () => 'refused' as const,
    )
    expect(other).toBe('refused')
    held.close()
  })
})
