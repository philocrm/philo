import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client'
import { Hono } from 'hono'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiKey } from '../../../packages/server/src/auth/api-keys.ts'
import { BLOB_DIRNAME } from '../../../packages/server/src/blobs/fs-store.ts'
import { MAX_ATTACHMENT_BYTES } from '../../../packages/server/src/leads/attachments.ts'
import {
  ATTACHMENT_BUSY_ERROR,
  ATTACHMENT_QUOTA_ERROR,
  MAX_CONCURRENT_ATTACHMENT_UPLOADS,
  MAX_INSTANCE_ATTACHMENT_BYTES,
} from '../../../packages/server/test/attachment-quota.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp as createServerTestApp,
  operatorAuth,
  setupAdmin,
  withServer,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createMcpApp, MAX_MCP_BODY_BYTES, SMALL_MCP_BODY_BYTES } from '../src/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/**
 * Standalone's wiring: the MCP app and the API in one process, MCP reaching
 * the API through the server's own request handling.
 */
async function createTestApp(): Promise<TestApp> {
  const server = await createServerTestApp()
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
  })
  const app = new Hono()
  app.route('/', mcp)
  app.route('/', server.app)
  return { ...server, app: app as unknown as TestApp['app'] }
}

/** Bytes in the blob store — ADR-0027 — as the filesystem holds them. */
function storedBytes(testApp: TestApp): number {
  const root = join(testApp.dataDir, BLOB_DIRNAME)
  if (!existsSync(root)) return 0
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0)
}

async function setup() {
  const testApp = await createTestApp()
  await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email: 'worker@example.com', role: 'user' })
  const authorization = await operatorAuth(testApp, userId)
  const key = (await createApiKey(testApp.tenant, userId, 'worker')).key
  return { testApp, authorization, key }
}

async function createLead(testApp: TestApp, authorization: string, email: string): Promise<number> {
  const res = await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  if (res.status !== 201) throw new Error(`create lead failed: ${res.status} ${await res.text()}`)
  const body = (await res.json()) as { lead: { id: number } }
  return body.lead.id
}

async function uploadFile(testApp: TestApp, authorization: string, id: number, filename: string): Promise<void> {
  const res = await testApp.app.request(`/api/v1/leads/${id}/attachments?filename=${filename}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(MAX_ATTACHMENT_BYTES).fill(1),
  })
  if (res.status !== 201) throw new Error(`upload failed: ${res.status} ${await res.text()}`)
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: () => resolvePromise() }
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for in-flight MCP bodies')
    await sleep(10)
  }
}

async function withMcp<T>(
  testApp: TestApp,
  key: string,
  body: (call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; data: Record<string, unknown> }>) => Promise<T>,
): Promise<T> {
  return withServer(testApp, async (baseUrl) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    })
    const client = new Client({ name: 'philo-tests', version: '0' })
    await client.connect(transport as unknown as Transport)
    try {
      return await body(async (name, args) => {
        const result = await client.callTool({ name, arguments: args })
        const [first] = result.content as { type: string; text: string }[]
        if (first?.type !== 'text') throw new Error(`${name} answered with no text content`)
        return { isError: result.isError === true, data: JSON.parse(first.text) as Record<string, unknown> }
      })
    } finally {
      await client.close()
    }
  })
}

describe('attachment uploads through MCP', async () => {
  it('refuses add_lead_attachment once the instance cap is reached and stores nothing', async () => {
    const { testApp, authorization, key } = await setup()
    const leadA = await createLead(testApp, authorization, 'a@example.com')
    const leadB = await createLead(testApp, authorization, 'b@example.com')
    // Two files fill lead A. The third fills the instance while lead B is still under its own cap.
    await uploadFile(testApp, authorization, leadA, 'a1.bin')
    await uploadFile(testApp, authorization, leadA, 'a2.bin')
    await uploadFile(testApp, authorization, leadB, 'b1.bin')
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)

    const before = storedBytes(testApp)
    const added = await withMcp(testApp, key, (call) =>
      call('add_lead_attachment', {
        leadId: leadB,
        filename: 'one-more.bin',
        contentType: 'application/octet-stream',
        data: Buffer.from([1]).toString('base64'),
      }),
    )
    expect(added).toEqual({ isError: true, data: { error: ATTACHMENT_QUOTA_ERROR } })
    expect(storedBytes(testApp)).toBe(before)
  }, 60_000)

  it('buffers only two large MCP bodies at a time and refuses the rest unread', async () => {
    const { testApp, authorization, key } = await setup()
    expect(MAX_CONCURRENT_ATTACHMENT_UPLOADS).toBe(2)
    // Large enough to need a slot; a small body is read without one.
    const large = SMALL_MCP_BODY_BYTES + 1
    const gate = deferred()
    const pulls: string[] = []
    const held = (name: string) => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls.push(name)
          return gate.promise.then(() => {
            controller.enqueue(new Uint8Array(large).fill(0x20))
            controller.close()
          })
        },
      })
      return testApp.app.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'content-length': String(large),
        },
        body,
        duplex: 'half',
      })
    }
    const first = held('a')
    const second = held('b')
    let thirdPulls = 0
    let third: Promise<Response> | undefined
    try {
      await until(() => pulls.length >= 2)
      // highWaterMark 0: the stream pulls only when something reads it. With
      // the default of 1 it pulls once by itself, which raced the assertion.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            thirdPulls += 1
            controller.enqueue(new Uint8Array(large).fill(0x20))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      third = Promise.resolve(testApp.app.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'content-length': String(large),
        },
        body,
        duplex: 'half',
      }))
      const outcome = await Promise.race([
        third.then((res) => ({ kind: 'response' as const, res })),
        sleep(1_000).then(() => ({ kind: 'blocked' as const })),
      ])
      expect(outcome.kind).toBe('response')
      if (outcome.kind !== 'response') return
      expect(outcome.res.status).toBe(429)
      await expect(outcome.res.json()).resolves.toEqual({ error: ATTACHMENT_BUSY_ERROR })
      expect(thirdPulls).toBe(0)

      // A small call still goes through while both slots are held.
      const id = await createLead(testApp, authorization, 'a@example.com')
      const small = await testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id }))
      expect(small.status).toBe(200)
    } finally {
      gate.resolve()
      await Promise.allSettled([first, second, ...(third === undefined ? [] : [third])])
    }
  }, 30_000)
})

/**
 * Standalone's wiring, with the API calls the MCP app makes for lead tools
 * held at `gate` until it opens. The token check is never held, so a body is
 * read before its call waits.
 */
async function createGatedApp(
  held: (url: string) => boolean,
): Promise<{ testApp: TestApp; waiting: () => number; open: () => void }> {
  const server = await createServerTestApp()
  const gate = deferred()
  let waiting = 0
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: async (input, init) => {
      const url = String(input)
      if (held(url)) {
        waiting += 1
        await gate.promise
      }
      return server.app.request(input, init)
    },
  })
  const app = new Hono()
  app.route('/', mcp)
  app.route('/', server.app)
  return {
    testApp: { ...server, app: app as unknown as TestApp['app'] },
    waiting: () => waiting,
    open: gate.resolve,
  }
}

let rpcId = 100

function toolCall(key: string, name: string, args: Record<string, unknown>): RequestInit {
  rpcId += 1
  return {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
  }
}

/** A tool call that the MCP app answers, rather than refusing at the door. */
async function expectAnswered(res: Response): Promise<{ isError?: boolean }> {
  expect(res.status).toBe(200)
  const body = (await res.json()) as { result?: { isError?: boolean } }
  expect(body.result).toBeDefined()
  return body.result ?? {}
}

async function setupGated(held: (url: string) => boolean) {
  const gated = await createGatedApp(held)
  await setupAdmin(gated.testApp)
  const userId = await createPerson(gated.testApp, { email: 'worker@example.com', role: 'user' })
  const authorization = await operatorAuth(gated.testApp, userId)
  const key = (await createApiKey(gated.testApp.tenant, userId, 'worker')).key
  return { ...gated, authorization, key }
}

const heldLeadReads = (url: string) => /\/api\/v1\/leads\/\d+$/.test(new URL(url).pathname)
const heldUploads = (url: string) => new URL(url).pathname.endsWith('/attachments')

describe('MCP body slots', () => {
  it('reads small bodies without a slot, so parallel tool calls never refuse each other', async () => {
    const { testApp, authorization, key, waiting, open } = await setupGated(heldLeadReads)
    const id = await createLead(testApp, authorization, 'a@example.com')
    const calls = Array.from({ length: MAX_CONCURRENT_ATTACHMENT_UPLOADS + 3 }, () =>
      testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id })),
    )
    try {
      // Every call has been read and is waiting on the API at once: none was refused.
      await until(() => waiting() >= calls.length)
    } finally {
      open()
    }
    for (const res of await Promise.all(calls)) {
      expect((await expectAnswered(res)).isError).not.toBe(true)
    }
  }, 30_000)

  it('keeps a large body’s slot until its call is answered', async () => {
    const { testApp, authorization, key, waiting, open } = await setupGated(heldUploads)
    const id = await createLead(testApp, authorization, 'a@example.com')
    // Past the 64 KiB small-body line once base64-encoded.
    const data = Buffer.alloc(96 * 1024, 1).toString('base64')
    const attach = (name: string) =>
      testApp.app.request('/mcp', toolCall(key, 'add_lead_attachment', { leadId: id, filename: name, data }))
    const first = attach('a.bin')
    const second = attach('b.bin')
    try {
      await until(() => waiting() >= 2)
      // A third large body is refused, declared or chunked; a small call is not.
      const refused = await attach('c.bin')
      expect(refused.status).toBe(429)
      await expect(refused.json()).resolves.toEqual({ error: ATTACHMENT_BUSY_ERROR })
      const encoded = new TextEncoder().encode(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_lead_attachment', arguments: { leadId: id, filename: 'd.bin', data } } }),
      )
      const chunked = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < encoded.byteLength; at += 16 * 1024) controller.enqueue(encoded.subarray(at, at + 16 * 1024))
          controller.close()
        },
      })
      const refusedChunked = await testApp.app.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: chunked,
        duplex: 'half',
      } as RequestInit)
      expect(refusedChunked.status).toBe(429)
      await expect(refusedChunked.json()).resolves.toEqual({ error: ATTACHMENT_BUSY_ERROR })
      await expectAnswered(await testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id })))
    } finally {
      open()
    }
    for (const res of await Promise.all([first, second])) {
      expect((await expectAnswered(res)).isError).not.toBe(true)
    }
    expect(storedBytes(testApp)).toBe(2 * 96 * 1024)
    await expectAnswered(await testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id })))
  }, 30_000)

  it('refuses a declared body over the MCP limit unread, and a chunked one once it passes the limit', async () => {
    const { testApp, authorization, key } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    const headers = {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }

    let declaredPulls = 0
    const declaredBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          declaredPulls += 1
          controller.enqueue(new Uint8Array(1))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const declared = await testApp.app.request('/mcp', {
      method: 'POST',
      headers: { ...headers, 'content-length': String(MAX_MCP_BODY_BYTES + 1) },
      body: declaredBody,
      duplex: 'half',
    } as RequestInit)
    expect(declared.status).toBe(413)
    await expect(declared.json()).resolves.toEqual({ error: 'payload_too_large' })
    expect(declaredPulls).toBe(0)

    // More refusals than there are slots: each must give its slot back.
    for (let i = 0; i < MAX_CONCURRENT_ATTACHMENT_UPLOADS + 1; i++) {
      const chunk = new Uint8Array(1024 * 1024).fill(0x20)
      let sent = 0
      const chunked = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > MAX_MCP_BODY_BYTES) controller.close()
          else {
            sent += chunk.byteLength
            controller.enqueue(chunk)
          }
        },
      })
      const res = await testApp.app.request('/mcp', { method: 'POST', headers, body: chunked, duplex: 'half' } as RequestInit)
      expect(res.status).toBe(413)
      await expect(res.json()).resolves.toEqual({ error: 'payload_too_large' })
      // Reading stopped at the chunk that crossed the limit.
      expect(sent).toBeLessThanOrEqual(MAX_MCP_BODY_BYTES + chunk.byteLength * 2)
    }
    await expectAnswered(await testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id })))
  }, 30_000)

  it('gives its slot back when a body breaks mid-read', async () => {
    const { testApp, authorization, key } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    for (let i = 0; i < MAX_CONCURRENT_ATTACHMENT_UPLOADS + 1; i++) {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":'))
          controller.error(new Error('client went away'))
        },
      })
      const res = await testApp.app.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: broken,
        duplex: 'half',
      } as RequestInit)
      expect(res.status).toBeGreaterThanOrEqual(400)
    }
    await expectAnswered(await testApp.app.request('/mcp', toolCall(key, 'get_lead', { leadId: id })))
  }, 30_000)
})
