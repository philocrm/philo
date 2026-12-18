import { serve, type ServerType } from '@hono/node-server'
import { createMcpApp, shippedSkills } from '@philo/mcp'
import { count } from 'drizzle-orm'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { leadAttachments, leads, oauthClients, users } from '../../../packages/server/src/db/schema.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  operatorAuth,
  setupAdmin,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createStandaloneApp } from '../src/app.ts'

/**
 * One-byte chunked bodies under the route's configured limit. Older Hono
 * bodyLimit and our own capped readers kept each chunk object until the body
 * ended; Hono 4.13.18+ and the single-buffer readers copy into one buffer.
 * The heap allowance is a small multiple of the payload, which the copy fits
 * and per-chunk retention does not.
 */
const LARGE_CHUNKS = 40_000
const SMALL_CHUNKS = 12_000

const EARLY_REJECTION = new Set([400, 411, 413, 415])

afterEach(async () => {
  await cleanupTestApps()
})

function gc(): void {
  const collect = (globalThis as { gc?: () => void }).gc
  if (collect === undefined) throw new Error('chunked-body test requires node --expose-gc')
  collect()
}

/** Heap growth still allowed once each chunk has been copied into one buffer. */
function retentionLimit(payloadBytes: number): number {
  return payloadBytes * 8 + 256 * 1024
}

function onSocketError(err: NodeJS.ErrnoException): void {
  if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') throw err
}

function chunkedPayload(chunks: number, finish: boolean): Buffer {
  const unit = Buffer.from('1\r\nx\r\n')
  const parts = Array.from({ length: chunks }, () => unit)
  if (finish) parts.push(Buffer.from('0\r\n\r\n'))
  return Buffer.concat(parts)
}

interface HeldBody {
  status: number | undefined
  growth: number
  response: string
}

/**
 * POST `chunks` one-byte chunked-encoding chunks and, unless `finish` is set,
 * leave the body open so the process is still holding whatever the body-size
 * middleware retained. `growth` is heapUsed after a collection.
 */
async function holdChunkedPost(
  port: number,
  path: string,
  chunks: number,
  headers: Record<string, string>,
  finish: boolean,
): Promise<HeldBody> {
  const payload = chunkedPayload(chunks, finish)
  const headerText = Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\r\n')
  const head = Buffer.from(
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n${headerText}\r\n\r\n`,
  )
  gc()
  const before = process.memoryUsage().heapUsed
  const socket = connect({ host: '127.0.0.1', port })
  socket.on('error', onSocketError)
  await once(socket, 'connect')
  let response = ''
  socket.on('data', (chunk: Buffer) => {
    response += chunk.toString('latin1')
  })
  socket.write(Buffer.concat([head, payload]))

  let growth = 0
  let stable = 0
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    if (finish && response.includes('\r\n\r\n')) break
    gc()
    const next = process.memoryUsage().heapUsed - before
    stable = Math.abs(next - growth) < 64 * 1024 ? stable + 1 : 0
    growth = next
    if (!finish && stable >= 3) break
  }
  const status = /^HTTP\/1\.[01] (\d+)/.exec(response)?.[1]
  socket.destroy()
  return { status: status === undefined ? undefined : Number(status), growth, response }
}

async function withListener<T>(
  fetch: (request: Request) => Response | Promise<Response>,
  body: (port: number) => Promise<T>,
): Promise<T> {
  const { server, port } = await new Promise<{ server: ServerType; port: number }>((resolve) => {
    const started = serve({ fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({ server: started, port: info.port })
    })
  })
  try {
    return await body(port)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function rows(
  db: TestApp['db'],
  table: typeof leads | typeof leadAttachments | typeof oauthClients | typeof users,
): Promise<number> {
  const [row] = await db.select({ c: count() }).from(table)
  return row?.c ?? 0
}

/**
 * The body is still open, so the only acceptable answers are "still reading"
 * or an explicit rejection of the encoding. Either way the retained heap has
 * to stay near the payload size, and nothing may be written first.
 */
function expectBoundedHold(
  name: string,
  held: HeldBody,
  payloadBytes: number,
  sideEffects: number,
): void {
  expect(sideEffects, `${name} wrote a row before the body finished`).toBe(0)
  if (held.status !== undefined && !EARLY_REJECTION.has(held.status)) {
    throw new Error(`${name}: HTTP ${held.status} while the chunked body was still open`)
  }
  const limit = retentionLimit(payloadBytes)
  expect(
    held.growth,
    `${name}: retained ${held.growth} bytes of heap for ${payloadBytes} payload bytes (limit ${limit})`,
  ).toBeLessThan(limit)
}

async function listeningApp(): Promise<{ server: TestApp; userAuth: string; fetch: (request: Request) => Response | Promise<Response> }> {
  const server = await createTestApp()
  await setupAdmin(server)
  const userId = await createPerson(server, { email: 'person@example.com', name: 'Pat Example', role: 'user' })
  const userAuth = await operatorAuth(server, userId)
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
  })
  const app = createStandaloneApp({ server: server.app, mcp })
  // Read once per process at startup; not what a request leaves behind.
  await shippedSkills()
  return { server, userAuth, fetch: (request) => app.fetch(request) }
}

describe('chunked body retention', () => {
  it('does not retain a one-byte-chunk attachment upload on the user route', async () => {
    const { server, userAuth, fetch } = await listeningApp()
    const created = await server.app.request('/api/v1/leads', {
      method: 'POST',
      headers: { authorization: userAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', name: 'Pat Example' }),
    })
    expect(created.status).toBe(201)
    const { lead } = (await created.json()) as { lead: { id: number } }
    const before = await rows(server.db, leadAttachments)

    await withListener(fetch, async (port) => {
      const held = await holdChunkedPost(
        port,
        `/api/v1/leads/${lead.id}/attachments?filename=note.txt`,
        LARGE_CHUNKS,
        { authorization: userAuth, 'content-type': 'application/octet-stream' },
        false,
      )
      expectBoundedHold('attachment upload', held, LARGE_CHUNKS, await rows(server.db, leadAttachments) - before)
    })
  })

  it('does not retain a one-byte-chunk agent request', async () => {
    const { server, userAuth, fetch } = await listeningApp()
    const before = await rows(server.db, leads)
    await withListener(fetch, async (port) => {
      const probe = await holdChunkedPost(
        port,
        '/mcp',
        1,
        {
          authorization: userAuth,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        true,
      )
      expect(probe.status).not.toBe(401)
      expect(probe.status).not.toBe(403)

      const held = await holdChunkedPost(
        port,
        '/mcp',
        LARGE_CHUNKS,
        {
          authorization: userAuth,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        false,
      )
      expectBoundedHold('agent request', held, LARGE_CHUNKS, await rows(server.db, leads) - before)
    })
  })

  it('does not retain a one-byte-chunk anonymous API body', async () => {
    const { server, fetch } = await listeningApp()
    const before = await rows(server.db, leads)
    await withListener(fetch, async (port) => {
      const held = await holdChunkedPost(
        port,
        '/api/v1/leads',
        SMALL_CHUNKS,
        { 'content-type': 'application/json' },
        false,
      )
      expectBoundedHold('API body', held, SMALL_CHUNKS, await rows(server.db, leads) - before)
    })
  })

  it('does not retain a one-byte-chunk intake submission', async () => {
    const { server, fetch } = await listeningApp()
    const before = await rows(server.db, leads)
    await withListener(fetch, async (port) => {
      const held = await holdChunkedPost(
        port,
        `/api/intake/${defaultFormKey(server)}`,
        SMALL_CHUNKS,
        { 'content-type': 'application/json' },
        false,
      )
      expectBoundedHold('intake', held, SMALL_CHUNKS, await rows(server.db, leads) - before)
    })
  })

  it('does not retain a one-byte-chunk OAuth registration', async () => {
    const { server, fetch } = await listeningApp()
    const before = await rows(server.db, oauthClients)
    await withListener(fetch, async (port) => {
      const held = await holdChunkedPost(
        port,
        '/oauth/register',
        SMALL_CHUNKS,
        { 'content-type': 'application/json' },
        false,
      )
      expectBoundedHold('OAuth registration', held, SMALL_CHUNKS, await rows(server.db, oauthClients) - before)
    })
  })

  it('does not retain a one-byte-chunk account-link submission', async () => {
    const { server, fetch } = await listeningApp()
    const before = await rows(server.db, users)
    await withListener(fetch, async (port) => {
      const held = await holdChunkedPost(
        port,
        '/oauth/link/not-a-real-token',
        SMALL_CHUNKS,
        { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
        false,
      )
      expectBoundedHold('account link', held, SMALL_CHUNKS, await rows(server.db, users) - before)
    })
  })

  it('stores a finished in-limit chunked attachment exactly, or refuses it without a row', async () => {
    const { server, userAuth, fetch } = await listeningApp()
    const created = await server.app.request('/api/v1/leads', {
      method: 'POST',
      headers: { authorization: userAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.com', name: 'Pat Example' }),
    })
    expect(created.status).toBe(201)
    const { lead } = (await created.json()) as { lead: { id: number } }
    const before = await rows(server.db, leadAttachments)
    const chunks = 64

    await withListener(fetch, async (port) => {
      const done = await new Promise<{ status: number; socket: Socket }>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port }, () => {
          const body = chunkedPayload(chunks, true)
          const head = Buffer.from(
            `POST /api/v1/leads/${lead.id}/attachments?filename=note.txt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nauthorization: ${userAuth}\r\ncontent-type: application/octet-stream\r\n\r\n`,
          )
          socket.write(Buffer.concat([head, body]))
        })
        let raw = ''
        socket.on('data', (chunk) => {
          raw += chunk.toString('latin1')
        })
        socket.on('end', () => {
          const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(raw)?.[1])
          resolve({ status, socket })
        })
        socket.on('error', reject)
      })
      const stored = await rows(server.db, leadAttachments) - before
      if (EARLY_REJECTION.has(done.status)) {
        expect(stored).toBe(0)
      } else {
        expect(done.status).toBe(201)
        expect(stored).toBe(1)
        const [file] = await server.db.select().from(leadAttachments)
        expect(file?.size).toBe(chunks)
      }
      done.socket.destroy()
    })
  })
})
