import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client'
import { EventsClientExtension, type EventSubscription } from '@modelcontextprotocol/client/ext/events'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { startAgentEvents, type SendOutcome } from '../../../packages/server/src/agent-events/subscriptions.ts'
import { createApiKey, revokeApiKey } from '../../../packages/server/src/auth/api-keys.ts'
import { users } from '../../../packages/server/src/db/schema.ts'
import {
  cleanupTestApps,
  createTestApp as createServerTestApp,
  defaultFormKey,
  jsonPost,
  TEST_PUBLIC_BASE_URL,
  withServer,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createMcpApp } from '../src/app.ts'
import { EVENTS } from '../src/events.ts'
import { EventStreams, MAX_EVENT_STREAMS_PER_PROCESS, MAX_EVENT_STREAMS_PER_USER } from '../src/streams.ts'

const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`
const HOOK = 'https://hooks.example.com/mcp'

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

async function createTestApp() {
  const posted: { headers: Record<string, string>; body: Record<string, unknown> }[] = []
  const send = async (_url: string, headers: Record<string, string>, raw: string): Promise<SendOutcome> => {
    const body = JSON.parse(raw) as Record<string, unknown>
    posted.push({ headers, body })
    return { status: 200, body: JSON.stringify({ challenge: body['challenge'] }) }
  }
  const server = await createServerTestApp({ agentEventTuning: { send } })
  startAgentEvents({ tenant: server.tenant, tuning: { send } })
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
    skills: null,
  })
  const app = new Hono()
  app.route('/', mcp)
  app.route('/', server.app)
  const testApp = { ...server, app: app as unknown as TestApp['app'] }
  const [user] = await testApp.db
    .insert(users)
    .values({ email: 'user@example.com', passwordHash: 'unused', name: null, role: 'user' })
    .returning({ id: users.id })
  const { key, record } = await createApiKey(testApp.tenant, user!.id, 'Agent')
  return { testApp, key, posted, revoke: () => revokeApiKey(testApp.tenant, user!.id, record.id) }
}

async function submit(testApp: TestApp, email: string): Promise<void> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost({ email }))
  expect(res.status).toBe(201)
}

async function withClient<T>(
  testApp: TestApp,
  key: string,
  era: 'legacy' | 'modern',
  body: (client: Client, events: EventsClientExtension) => Promise<T>,
  seen: Response[] = [],
): Promise<T> {
  return withServer(testApp, async (baseUrl) => {
    const events = new EventsClientExtension()
    const client = new Client(
      { name: 'philo-tests', version: '0' },
      { versionNegotiation: { mode: era === 'modern' ? 'auto' : 'legacy' }, extensions: [events] },
    )
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: async (input, init) => {
        const res = await fetch(input, init)
        // A stream's own copy would never finish; its status is all that is read.
        seen.push(res.headers.get('content-type')?.startsWith('text/event-stream') ? new Response(null, res) : res.clone())
        return res
      },
    })
    await client.connect(transport as unknown as Transport)
    try {
      return await body(client, events)
    } finally {
      await client.close()
    }
  })
}

async function next(subscription: EventSubscription) {
  const step = await subscription[Symbol.asyncIterator]().next()
  if (step.done === true) throw new Error('the subscription ended')
  return step.value
}

const ANY = z.looseObject({})
const SUBSCRIBE = { name: 'lead.created', delivery: { mode: 'webhook', url: HOOK, secret: SECRET } }

describe('events over MCP — ADR-0043', () => {
  it('lists every event, in every mode, to a client on the current revision', async () => {
    const { testApp, key } = await createTestApp()
    await withClient(testApp, key, 'modern', async (_client, events) => {
      expect(events.supported).toBe(true)
      const listed = (await events.list()).events
      expect(listed.map((event) => event.name)).toEqual(Object.keys(EVENTS))
      for (const event of listed) expect(event.delivery).toEqual(['poll', 'push', 'webhook'])
    })
  })

  it.each(['push', 'poll'] as const)('delivers a new lead by %s, as ids', { timeout: 30_000 }, async (delivery) => {
    const { testApp, key } = await createTestApp()
    await withClient(testApp, key, 'modern', async (_client, events) => {
      // A poll waits what the server recommends, so it is resumed from a cursor instead of waited for.
      let subscription = await events.subscribe({ name: 'lead.created', delivery })
      await submit(testApp, 'pat@example.com')
      if (delivery === 'poll') {
        const { cursor } = subscription
        await subscription.cancel()
        subscription = await events.subscribe({ name: 'lead.created', delivery, cursor })
      }
      const event = await next(subscription)
      expect(event).toMatchObject({ name: 'lead.created', data: { leadId: expect.any(Number), funnelId: expect.any(Number) } })
      expect(JSON.stringify(event)).not.toContain('pat@example.com')
      await subscription.cancel()
    })
  })

  it('refuses an unknown event and unknown arguments', async () => {
    const { testApp, key } = await createTestApp()
    await withClient(testApp, key, 'modern', async (client) => {
      const poll = (params: Record<string, unknown>) =>
        client.request({ method: 'events/poll', params: { cursor: null, ...params } } as never, ANY as never)
      await expect(poll({ name: 'lead.deleted' })).rejects.toMatchObject({ code: -32023 })
      await expect(poll({ name: 'lead.created', arguments: { nope: 1 } })).rejects.toMatchObject({ code: -32602 })
      await expect(poll({ name: 'lead.created', cursor: 'nope' })).rejects.toMatchObject({ code: -32602 })
    })
  })

  it.each(['legacy', 'modern'] as const)('takes a webhook subscription from a %s client', async (era) => {
    const { testApp, key, posted } = await createTestApp()
    const seen: Response[] = []
    await withClient(testApp, key, era, async (client) => {
      const request = (method: string, params: Record<string, unknown> = {}) =>
        client.request({ method, params } as never, ANY as never) as Promise<Record<string, unknown>>
      // Where the draft put it. The SDK's client drops what its schema does not name.
      expect(await seen[0]!.json()).toMatchObject({ result: { capabilities: { events: {} } } })
      if (era === 'legacy') {
        const { events } = await request('events/list')
        for (const event of events as { delivery: string[] }[]) expect(event.delivery).toEqual(['webhook'])
      }
      const grant = await request('events/subscribe', SUBSCRIBE)
      expect(grant).toMatchObject({ id: expect.any(String), refreshBefore: expect.any(String), truncated: false })
      await submit(testApp, 'pat@example.com')
      await vi.waitFor(() => expect(posted).toHaveLength(2), { timeout: 5_000 })
      expect(posted[1]!.headers['X-MCP-Subscription-Id']).toBe(grant['id'])
      expect(posted[1]!.body).toMatchObject({ name: 'lead.created' })

      await request('events/unsubscribe', { name: 'lead.created', delivery: { mode: 'webhook', url: HOOK } })
      await expect(
        request('events/subscribe', { ...SUBSCRIBE, delivery: { ...SUBSCRIBE.delivery, url: 'http://hooks.example.com' } }),
      ).rejects.toMatchObject({ code: -32602 })
    }, seen)
  })

  it('closes a stream whose key was revoked, so the client meets the 401', { timeout: 30_000 }, async () => {
    const { testApp, key, revoke } = await createTestApp()
    const seen: Response[] = []
    await withClient(testApp, key, 'modern', async (_client, events) => {
      const subscription = await events.subscribe({ name: 'lead.created', delivery: 'push' })
      const waiting = next(subscription).catch(() => {})
      expect(seen.some((res) => res.status === 401)).toBe(false)
      await revoke()
      await vi.waitFor(() => expect(seen.some((res) => res.status === 401)).toBe(true), { timeout: 20_000 })
      await subscription.cancel()
      await waiting
    }, seen)
  })
})

describe('stream places', () => {
  it('counts per person and per process, and gives a place back once', () => {
    const streams = new EventStreams()
    const held = Array.from({ length: MAX_EVENT_STREAMS_PER_USER }, () => streams.acquire(1)!)
    expect(streams.acquire(1)).toBeUndefined()
    held[0]!()
    held[0]!()
    held.push(streams.acquire(1)!)
    expect(streams.acquire(1)).toBeUndefined()
    for (let user = 2; held.length < MAX_EVENT_STREAMS_PER_PROCESS + 1; user += 1) {
      for (let i = 0; i < MAX_EVENT_STREAMS_PER_USER; i += 1) {
        const release = streams.acquire(user)
        if (release !== undefined) held.push(release)
      }
      if (user > 10) break
    }
    expect(new EventStreams().acquire(99)).toBeUndefined()
    for (const release of held) release()
    const again = new EventStreams().acquire(99)
    expect(again).toBeDefined()
    again!()
  })
})
