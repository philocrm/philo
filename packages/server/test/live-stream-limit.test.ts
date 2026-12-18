import { serve, type ServerType } from '@hono/node-server'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiKey } from '../src/auth/api-keys.ts'
import { ChangeFeed, type ChangeEvent } from '../src/events/feed.ts'
import { LiveFeed, type LiveNotification, type LiveTuning } from '../src/push/live.ts'
import {
  agentAuth,
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

/**
 * Ceilings for GET /api/v1/events and GET /api/v1/push/live together.
 * One account stops at a handful of tabs (a change stream, sometimes a
 * notification stream) plus an agent. The process stops well before a
 * container's descriptors are gone, so the listening socket and public intake
 * still have room. Both are shared by every credential of the account.
 */
const MAX_STREAMS_PER_USER = 16
const MAX_STREAMS_PER_PROCESS = 64

const EVENTS = '/api/v1/events'
const LIVE = '/api/v1/push/live'
const HELD: LiveTuning = { heartbeatMs: 60_000, maxDurationMs: 60_000 }

const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  await cleanupTestApps()
})

class CountingChangeFeed extends ChangeFeed {
  calls = 0

  override listen(listener: (event: ChangeEvent) => void): () => void {
    this.calls += 1
    return super.listen(listener)
  }
}

class CountingLiveFeed extends LiveFeed {
  calls = 0

  override listen(listener: (notification: LiveNotification) => void): () => void {
    this.calls += 1
    return super.listen(listener)
  }
}

interface OpenedStream {
  status: number
  contentType: string | undefined
  body: string
  close(): void
}

function connections(server: ServerType): Promise<number> {
  return new Promise((resolve, reject) => {
    server.getConnections((error, count) => (error === null ? resolve(count) : reject(error)))
  })
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for streams to settle')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

function openStream(port: number, path: string, authorization: string | undefined, method: 'GET' | 'HEAD' = 'GET'): Promise<OpenedStream> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        agent: false,
        headers: authorization === undefined ? {} : { authorization },
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 0
        const contentType = res.headers['content-type']
        if (status === 200 && method === 'GET') {
          res.on('data', () => {})
          res.on('error', () => {})
          resolve({
            status,
            contentType,
            body: '',
            close: () => {
              res.destroy()
              req.destroy()
            },
          })
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)))
        res.on('error', () => {})
        res.on('end', () => {
          resolve({
            status,
            contentType,
            body: Buffer.concat(chunks).toString('utf8'),
            close: () => {
              res.destroy()
              req.destroy()
            },
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

interface Harness {
  testApp: TestApp
  changes: CountingChangeFeed
  live: CountingLiveFeed
  server: ServerType
  port: number
  adminAuthorization: string
  held: OpenedStream[]
}

async function harness(tuning: LiveTuning = HELD): Promise<Harness> {
  const changes = new CountingChangeFeed()
  const live = new CountingLiveFeed()
  const testApp = await createTestApp({ changeFeed: changes, liveFeed: live, liveTuning: tuning })
  const adminAuthorization = await setupAdmin(testApp)
  const { server, port } = await new Promise<{ server: ServerType; port: number }>((resolve) => {
    const started = serve({ fetch: testApp.app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({ server: started, port: info.port })
    })
  })
  const held: OpenedStream[] = []
  let closed = false
  closers.push(async () => {
    if (closed) return
    closed = true
    for (const stream of held.splice(0)) stream.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { testApp, changes, live, server, port, adminAuthorization, held }
}

async function account(testApp: TestApp, email: string): Promise<{ id: number; authorization: string }> {
  const id = await createPerson(testApp, { email, role: 'user' })
  return { id, authorization: await operatorAuth(testApp, id) }
}

/** Opens a stream and keeps the socket when the server accepted it. */
async function hold(h: Harness, path: string, authorization?: string, method: 'GET' | 'HEAD' = 'GET'): Promise<OpenedStream> {
  const stream = await openStream(h.port, path, authorization, method)
  if (stream.status === 200 && method === 'GET') h.held.push(stream)
  else stream.close()
  return stream
}

async function fill(h: Harness, path: string, authorization: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const stream = await hold(h, path, authorization)
    expect(stream.status, `${path} ${i + 1}`).toBe(200)
    expect(stream.contentType).toContain('text/event-stream')
  }
}

function expectRefused(stream: OpenedStream): void {
  expect(stream.status).toBe(429)
  expect(stream.contentType).toContain('application/json')
  expect(JSON.parse(stream.body)).toMatchObject({ error: 'too_many_requests' })
}

function subscriptions(h: Harness): number {
  return h.changes.listenerCount + h.live.listenerCount
}

function subscriptionCalls(h: Harness): number {
  return h.changes.calls + h.live.calls
}

describe('live stream ceilings', () => {
  it('refuses a non-admin past the per-user ceiling on either stream, and still serves everyone else', async () => {
    const h = await harness()
    const owner = await account(h.testApp, 'owner@example.com')
    const other = await account(h.testApp, 'other@example.com')

    await fill(h, EVENTS, owner.authorization, MAX_STREAMS_PER_USER - 1)
    await fill(h, LIVE, owner.authorization, 1)
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_USER)
    expect(await connections(h.server)).toBe(MAX_STREAMS_PER_USER)

    const againEvents = await hold(h, EVENTS, owner.authorization)
    const againLive = await hold(h, LIVE, owner.authorization)
    expectRefused(againEvents)
    expectRefused(againLive)
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_USER)
    expect(subscriptionCalls(h)).toBe(MAX_STREAMS_PER_USER)
    await waitFor(async () => (await connections(h.server)) === MAX_STREAMS_PER_USER)

    const otherStream = await hold(h, LIVE, other.authorization)
    expect(otherStream.status).toBe(200)
    expect(h.live.listenerCount).toBe(2)

    const version = await h.testApp.app.request('/version')
    expect(version.status).toBe(200)
    const intake = await h.testApp.app.request(
      `/api/intake/${defaultFormKey(h.testApp)}`,
      jsonPost({ email: 'visitor@example.com' }),
    )
    expect(intake.status).toBe(201)
  })

  it('charges a session, every API key, and an OAuth grant to the same user', async () => {
    const h = await harness()
    const owner = await account(h.testApp, 'owner@example.com')
    const firstKey = (await createApiKey(h.testApp.tenant, owner.id, 'first')).key
    const secondKey = (await createApiKey(h.testApp.tenant, owner.id, 'second')).key
    const grant = await agentAuth(h.testApp, owner.id)

    await fill(h, EVENTS, `Bearer ${firstKey}`, MAX_STREAMS_PER_USER - 1)
    const withSecondKey = await hold(h, LIVE, `Bearer ${secondKey}`)
    expect(withSecondKey.status).toBe(200)

    expectRefused(await hold(h, EVENTS, grant.authorization))
    expectRefused(await hold(h, LIVE, owner.authorization))
    expectRefused(await hold(h, EVENTS, `Bearer ${firstKey}`))
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_USER)
    expect(subscriptionCalls(h)).toBe(MAX_STREAMS_PER_USER)
  })

  it('refuses a user who is under their own ceiling once the process ceiling is full, including under a burst', async () => {
    const h = await harness()
    const admin = h.adminAuthorization
    const users = [admin, ...(await Promise.all(['a', 'b', 'c'].map(async (name) => (await account(h.testApp, `${name}@example.com`)).authorization)))]
    const paths = [EVENTS, LIVE, EVENTS, LIVE]

    for (const [index, authorization] of users.entries()) {
      const count = index === users.length - 1 ? MAX_STREAMS_PER_USER - 1 : MAX_STREAMS_PER_USER
      const path = paths[index] ?? EVENTS
      await fill(h, path, authorization, count)
    }
    expect(h.held).toHaveLength(MAX_STREAMS_PER_PROCESS - 1)
    expect(await connections(h.server)).toBe(MAX_STREAMS_PER_PROCESS - 1)

    const fresh = await account(h.testApp, 'fresh@example.com')
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, index) => hold(h, index % 2 === 0 ? EVENTS : LIVE, fresh.authorization)),
    )
    const accepted = burst.filter((stream) => stream.status === 200)
    const refused = burst.filter((stream) => stream.status !== 200)

    expect(accepted).toHaveLength(1)
    expect(refused).toHaveLength(7)
    for (const stream of refused) expectRefused(stream)
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_PROCESS)
    expect(subscriptionCalls(h)).toBe(MAX_STREAMS_PER_PROCESS)
    await waitFor(async () => (await connections(h.server)) === MAX_STREAMS_PER_PROCESS)
  }, 20_000)

  it('lets only the free slots through when many requests arrive together', async () => {
    const h = await harness()
    const owner = await account(h.testApp, 'owner@example.com')
    await fill(h, EVENTS, owner.authorization, MAX_STREAMS_PER_USER - 1)

    const burst = await Promise.all(
      Array.from({ length: MAX_STREAMS_PER_USER }, () => hold(h, EVENTS, owner.authorization)),
    )
    const accepted = burst.filter((stream) => stream.status === 200)
    const refused = burst.filter((stream) => stream.status !== 200)

    expect(accepted).toHaveLength(1)
    expect(refused).toHaveLength(MAX_STREAMS_PER_USER - 1)
    for (const stream of refused) expectRefused(stream)
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_USER)
    expect(subscriptionCalls(h)).toBe(MAX_STREAMS_PER_USER)
    expect(await connections(h.server)).toBe(MAX_STREAMS_PER_USER)
  })

  it('frees a slot when the client disconnects, and not before the refusal', async () => {
    const h = await harness()
    const owner = await account(h.testApp, 'owner@example.com')
    await fill(h, EVENTS, owner.authorization, MAX_STREAMS_PER_USER)
    expectRefused(await hold(h, LIVE, owner.authorization))
    expect(subscriptionCalls(h)).toBe(MAX_STREAMS_PER_USER)

    const released = h.held.pop()
    released?.close()
    await waitFor(() => subscriptions(h) === MAX_STREAMS_PER_USER - 1)
    await waitFor(async () => (await connections(h.server)) === MAX_STREAMS_PER_USER - 1)

    const again = await hold(h, LIVE, owner.authorization)
    expect(again.status).toBe(200)
    expect(subscriptions(h)).toBe(MAX_STREAMS_PER_USER)
  })

  it('frees a slot when the stream reaches its deadline', async () => {
    const h = await harness({ heartbeatMs: 60_000, maxDurationMs: 1_500 })
    const owner = await account(h.testApp, 'owner@example.com')
    await fill(h, LIVE, owner.authorization, MAX_STREAMS_PER_USER)
    expectRefused(await hold(h, EVENTS, owner.authorization))

    await waitFor(() => subscriptions(h) === 0, 4_000)
    const again = await hold(h, EVENTS, owner.authorization)
    expect(again.status).toBe(200)
    expect(h.changes.listenerCount).toBe(1)
  }, 10_000)

  it('does not register a listener for HEAD, a missing credential, or a rejected funnel', async () => {
    const h = await harness()
    const owner = await account(h.testApp, 'owner@example.com')
    await fill(h, EVENTS, owner.authorization, 1)
    const calls = subscriptionCalls(h)

    const head = await hold(h, EVENTS, owner.authorization, 'HEAD')
    expect(head.status).toBe(200)
    expect(subscriptions(h)).toBe(1)
    expect(subscriptionCalls(h)).toBe(calls)
    expect(await connections(h.server)).toBe(1)

    const anonymous = await hold(h, LIVE)
    expect(anonymous.status).toBe(401)
    const malformed = await hold(h, `${EVENTS}?funnel=abc`, owner.authorization)
    expect(malformed.status).toBe(400)
    expect(subscriptions(h)).toBe(1)
    expect(subscriptionCalls(h)).toBe(calls)
  })
})
