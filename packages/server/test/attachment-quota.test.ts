import { existsSync, readdirSync, statSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { count, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { createApiKey } from '../src/auth/api-keys.ts'
import { BLOB_DIRNAME } from '../src/blobs/fs-store.ts'
import { drainBlobDeletions } from '../src/blobs/upkeep.ts'
import { DB_FILENAME } from '../src/db/index.ts'
import { leadEvents } from '../src/db/schema.ts'
import { MAX_ATTACHMENT_BYTES } from '../src/leads/attachments.ts'
import {
  ATTACHMENT_BUSY_ERROR,
  ATTACHMENT_QUOTA_ERROR,
  MAX_CONCURRENT_ATTACHMENT_UPLOADS,
  MAX_INSTANCE_ATTACHMENT_BYTES,
  MAX_LEAD_ATTACHMENT_BYTES,
} from './attachment-quota.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  operatorAuth,
  settle,
  setupAdmin,
  withServer,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/** The files in the blob store — ADR-0027 — as the filesystem holds them. */
function blobFiles(testApp: TestApp): string[] {
  const root = join(testApp.dataDir, BLOB_DIRNAME)
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function storedBytes(testApp: TestApp): number {
  return blobFiles(testApp).reduce((sum, path) => sum + statSync(path).size, 0)
}

function blobCount(testApp: TestApp): number {
  return blobFiles(testApp).length
}

async function addedEvents(testApp: TestApp): Promise<number> {
  const [row] = await testApp.db.select({ n: count() }).from(leadEvents).where(eq(leadEvents.type, 'attachment_added'))
  return row?.n ?? 0
}

/** Bytes the CRM actually stores: the SQLite database, WAL included, and the blob store. */
function diskBytes(testApp: TestApp): number {
  return ['', '-wal', '-shm'].reduce((sum, suffix) => {
    try {
      return sum + statSync(join(testApp.dataDir, `${DB_FILENAME}${suffix}`)).size
    } catch {
      return sum
    }
  }, storedBytes(testApp))
}

async function setup() {
  const testApp = await createTestApp()
  await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email: 'worker@example.com', role: 'user' })
  const authorization = await operatorAuth(testApp, userId)
  const apiKey = `Bearer ${(await createApiKey(testApp.tenant, userId, 'worker')).key}`
  const otherId = await createPerson(testApp, { email: 'other@example.com', role: 'user' })
  const other = await operatorAuth(testApp, otherId)
  return { testApp, authorization, apiKey, other }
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

function upload(testApp: TestApp, authorization: string, id: number, data: Uint8Array, filename: string): Promise<Response> {
  return Promise.resolve(testApp.app.request(`/api/v1/leads/${id}/attachments?filename=${encodeURIComponent(filename)}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/octet-stream' },
    body: data,
  }))
}

/**
 * A body whose bytes are produced only if something reads it. `declared` is
 * sent as Content-Length, which is all the real HTTP parser will deliver
 * (llhttp consumes exactly that many body bytes).
 */
function uploadDeclared(
  testApp: TestApp,
  authorization: string,
  id: number,
  declared: number,
  onPull: () => void,
  filename: string,
  hold?: Promise<void>,
): Promise<Response> {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull()
      const produce = () => {
        controller.enqueue(new Uint8Array(declared).fill(4))
        controller.close()
      }
      return hold === undefined ? Promise.resolve(produce()) : hold.then(produce)
    },
  })
  return Promise.resolve(testApp.app.request(`/api/v1/leads/${id}/attachments?filename=${encodeURIComponent(filename)}`, {
    method: 'POST',
    headers: {
      authorization,
      'content-type': 'application/octet-stream',
      'content-length': String(declared),
    },
    body,
    duplex: 'half',
  }))
}

/** No Content-Length, so the size is known only by reading. */
function uploadChunked(testApp: TestApp, authorization: string, id: number, data: Uint8Array, filename: string): Promise<Response> {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(data)
      controller.close()
    },
  })
  return Promise.resolve(testApp.app.request(`/api/v1/leads/${id}/attachments?filename=${encodeURIComponent(filename)}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/octet-stream' },
    body,
    duplex: 'half',
  }))
}

async function fill(testApp: TestApp, authorization: string, id: number, bytes: number, name: string): Promise<void> {
  let left = bytes
  let n = 0
  while (left > 0) {
    const size = Math.min(left, MAX_ATTACHMENT_BYTES)
    const res = await upload(testApp, authorization, id, new Uint8Array(size).fill(n + 1), `${name}-${n}.bin`)
    if (res.status !== 201) throw new Error(`fill failed: ${res.status} ${await res.text()}`)
    left -= size
    n += 1
  }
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
    if (Date.now() > deadline) throw new Error('timed out waiting for in-flight uploads')
    await sleep(10)
  }
}

/**
 * POST with a real Content-Length and no body bytes. The production listener
 * (`@hono/node-server` on Node's HTTP parser) is what makes that header visible:
 * `app.request` drops it. A refusal that does not need the body answers anyway.
 */
function postHeadersOnly(
  port: number,
  path: string,
  authorization: string,
  contentLength: number,
): { response: Promise<{ status: number; body: string }>; abort: () => void } {
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path,
    headers: {
      authorization,
      'content-type': 'application/octet-stream',
      'content-length': String(contentLength),
    },
  })
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ECONNRESET') reject(err)
    })
  })
  req.flushHeaders()
  return {
    response,
    abort: () => req.destroy(),
  }
}

/** The upload must be refused from the headers alone, before any body byte is sent. */
async function expectRefusedUnread(
  testApp: TestApp,
  authorization: string,
  id: number,
  contentLength: number,
  error: string,
): Promise<void> {
  const disk = diskBytes(testApp)
  const stored = storedBytes(testApp)
  await withServer(testApp, async (baseUrl) => {
    const port = Number(new URL(baseUrl).port)
    const pending = postHeadersOnly(port, `/api/v1/leads/${id}/attachments?filename=unread.bin`, authorization, contentLength)
    pending.response.catch(() => {})
    const outcome = await Promise.race([
      pending.response.then((res) => ({ kind: 'response' as const, res })),
      sleep(1_000).then(() => ({ kind: 'blocked' as const })),
    ])
    pending.abort()
    expect(outcome.kind).toBe('response')
    if (outcome.kind !== 'response') return
    expect(outcome.res.status).toBe(413)
    expect(JSON.parse(outcome.res.body)).toEqual({ error })
  })
  expect(storedBytes(testApp)).toBe(stored)
  expect(diskBytes(testApp)).toBe(disk)
}

describe('lead attachment quotas', () => {
  it('still refuses one file over the per-file cap before reading or storing it', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    await expectRefusedUnread(testApp, authorization, id, MAX_ATTACHMENT_BYTES + 1, 'attachment_too_large')
    expect(blobCount(testApp)).toBe(0)
    expect(await addedEvents(testApp)).toBe(0)
  })

  it('stores a file in the CRM database, then refuses once the lead cap is reached', async () => {
    const { testApp, authorization, apiKey } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    const before = diskBytes(testApp)

    const first = await upload(testApp, apiKey, id, new Uint8Array(MAX_ATTACHMENT_BYTES).fill(1), 'one.bin')
    expect(first.status).toBe(201)
    expect(diskBytes(testApp) - before).toBeGreaterThanOrEqual(MAX_ATTACHMENT_BYTES)
    expect(storedBytes(testApp)).toBe(MAX_ATTACHMENT_BYTES)

    const second = await upload(testApp, authorization, id, new Uint8Array(MAX_ATTACHMENT_BYTES).fill(2), 'two.bin')
    expect(second.status).toBe(201)
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)

    const disk = diskBytes(testApp)
    const events = await addedEvents(testApp)
    const third = await upload(testApp, authorization, id, new Uint8Array([1]), 'three.bin')
    expect(third.status).toBe(413)
    await expect(third.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
    expect(blobCount(testApp)).toBe(2)
    expect(await addedEvents(testApp)).toBe(events)
    expect(diskBytes(testApp)).toBe(disk)
    // A full-size file that cannot fit is refused from Content-Length, before the body arrives.
    await expectRefusedUnread(testApp, authorization, id, MAX_ATTACHMENT_BYTES, ATTACHMENT_QUOTA_ERROR)

    const byKey = await upload(testApp, apiKey, id, new Uint8Array([1]), 'four.bin')
    expect(byKey.status).toBe(413)
    await expect(byKey.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
    expect(diskBytes(testApp)).toBe(disk)
  }, 60_000)

  it('refuses a chunked body that would pass the cap, and accepts one that fits', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    const ok = await uploadChunked(testApp, authorization, id, new Uint8Array([9]), 'chunk.bin')
    expect(ok.status).toBe(201)
    expect(storedBytes(testApp)).toBe(1)

    await fill(testApp, authorization, id, MAX_LEAD_ATTACHMENT_BYTES - 1, 'pad')
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
    const disk = diskBytes(testApp)
    const events = await addedEvents(testApp)
    const res = await uploadChunked(testApp, authorization, id, new Uint8Array([8]), 'over.bin')
    expect(res.status).toBe(413)
    await expect(res.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
    expect(await addedEvents(testApp)).toBe(events)
    expect(diskBytes(testApp)).toBe(disk)
  }, 60_000)

  it('caps the instance across leads and users, and a delete frees the bytes', async () => {
    const { testApp, authorization, other } = await setup()
    const leadA = await createLead(testApp, authorization, 'a@example.com')
    const leadB = await createLead(testApp, authorization, 'b@example.com')
    await fill(testApp, authorization, leadA, MAX_LEAD_ATTACHMENT_BYTES, 'a')
    const room = MAX_INSTANCE_ATTACHMENT_BYTES - MAX_LEAD_ATTACHMENT_BYTES
    const fitted = await upload(testApp, authorization, leadB, new Uint8Array(room).fill(6), 'b.bin')
    expect(fitted.status).toBe(201)
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)

    // Lead B is under its own cap; the instance is not. Another user hits the same cap.
    const disk = diskBytes(testApp)
    const events = await addedEvents(testApp)
    const overflow = await upload(testApp, other, leadB, new Uint8Array([1]), 'c.bin')
    expect(overflow.status).toBe(413)
    await expect(overflow.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)
    expect(await addedEvents(testApp)).toBe(events)
    expect(diskBytes(testApp)).toBe(disk)
    await expectRefusedUnread(testApp, other, leadB, MAX_ATTACHMENT_BYTES, ATTACHMENT_QUOTA_ERROR)

    const listed = await testApp.app.request(`/api/v1/leads/${leadB}`, { headers: { authorization } })
    const { lead } = (await listed.json()) as { lead: { attachments: { id: number; size: number }[] } }
    const file = lead.attachments[0]!
    const removed = await testApp.app.request(`/api/v1/leads/${leadB}/attachments/${file.id}`, {
      method: 'DELETE',
      headers: { authorization: other },
    })
    expect(removed.status).toBe(200)
    // The row goes in the request; its bytes right after — ADR-0027.
    await drainBlobDeletions(testApp.tenant)
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES - file.size)

    const again = await upload(testApp, other, leadB, new Uint8Array(file.size).fill(5), 'restored.bin')
    expect(again.status).toBe(201)
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)
    const extra = await upload(testApp, other, leadA, new Uint8Array([1]), 'nope.bin')
    expect(extra.status).toBe(413)
    await expect(extra.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)
  }, 60_000)

  it('does not let two overlapping uploads on one lead both commit past the cap', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    await fill(testApp, authorization, id, MAX_ATTACHMENT_BYTES, 'seed')
    const gate = deferred()
    let pulls = 0
    const settled = { n: 0 }
    const track = (response: Promise<Response>) =>
      response.then((res) => {
        settled.n += 1
        return res
      })
    const size = MAX_LEAD_ATTACHMENT_BYTES - MAX_ATTACHMENT_BYTES
    const first = track(
      uploadDeclared(testApp, authorization, id, size, () => {
        pulls += 1
      }, 'race-a.bin', gate.promise),
    )
    const second = track(
      uploadDeclared(testApp, authorization, id, size, () => {
        pulls += 1
      }, 'race-b.bin', gate.promise),
    )
    try {
      await until(() => pulls + settled.n >= 2)
      // Neither request may have written a blob before its body is finished.
      expect(storedBytes(testApp)).toBe(MAX_ATTACHMENT_BYTES)
      gate.resolve()
      const [a, b] = await Promise.all([first, second])
      expect([a.status, b.status].toSorted()).toEqual([201, 413])
      const refused = a.status === 413 ? a : b
      await expect(refused.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
      expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
      expect(blobCount(testApp)).toBe(2)
      expect(await addedEvents(testApp)).toBe(2)
    } finally {
      gate.resolve()
      await Promise.allSettled([first, second])
    }
  }, 60_000)

  it('does not let two overlapping uploads on different leads both commit past the instance cap', async () => {
    const { testApp, authorization } = await setup()
    const leadA = await createLead(testApp, authorization, 'a@example.com')
    const leadB = await createLead(testApp, authorization, 'b@example.com')
    const leadC = await createLead(testApp, authorization, 'c@example.com')
    await fill(testApp, authorization, leadA, MAX_LEAD_ATTACHMENT_BYTES, 'a')
    const gate = deferred()
    let pulls = 0
    const settled = { n: 0 }
    const track = (response: Promise<Response>) =>
      response.then((res) => {
        settled.n += 1
        return res
      })
    const size = MAX_INSTANCE_ATTACHMENT_BYTES - MAX_LEAD_ATTACHMENT_BYTES
    const first = track(
      uploadDeclared(testApp, authorization, leadB, size, () => {
        pulls += 1
      }, 'race-b.bin', gate.promise),
    )
    const second = track(
      uploadDeclared(testApp, authorization, leadC, size, () => {
        pulls += 1
      }, 'race-c.bin', gate.promise),
    )
    try {
      await until(() => pulls + settled.n >= 2)
      expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
      gate.resolve()
      const [b, c] = await Promise.all([first, second])
      expect([b.status, c.status].toSorted()).toEqual([201, 413])
      const refused = b.status === 413 ? b : c
      await expect(refused.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
      expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES)
      expect(blobCount(testApp)).toBe(3)
      expect(await addedEvents(testApp)).toBe(3)
    } finally {
      gate.resolve()
      await Promise.allSettled([first, second])
    }
  }, 60_000)

  it('buffers only two attachment bodies at a time and refuses the rest unread', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    expect(MAX_CONCURRENT_ATTACHMENT_UPLOADS).toBe(2)
    const gate = deferred()
    const pulls: string[] = []
    const held = (name: string) =>
      uploadDeclared(testApp, authorization, id, 1, () => {
        pulls.push(name)
      }, `${name}.bin`, gate.promise)
    const first = held('a')
    const second = held('b')
    let thirdPulls = 0
    let third: Promise<Response> | undefined
    try {
      await until(() => pulls.length >= 2)
      // A pull is the client sending; the route claims its slot once the
      // caller's credential is looked up. Let both get that far.
      await settle(testApp.db)
      expect(pulls.slice().toSorted()).toEqual(['a', 'b'])
      third = uploadDeclared(testApp, authorization, id, 1, () => {
        thirdPulls += 1
      }, 'c.bin')
      const outcome = await Promise.race([
        third.then((res) => ({ kind: 'response' as const, res })),
        sleep(1_000).then(() => ({ kind: 'blocked' as const })),
      ])
      expect(outcome.kind).toBe('response')
      if (outcome.kind !== 'response') return
      expect(outcome.res.status).toBe(429)
      await expect(outcome.res.json()).resolves.toEqual({ error: ATTACHMENT_BUSY_ERROR })
      expect(thirdPulls).toBe(0)
      expect(storedBytes(testApp)).toBe(0)
      expect(blobCount(testApp)).toBe(0)
    } finally {
      gate.resolve()
      await Promise.allSettled([first, second, ...(third === undefined ? [] : [third])])
    }
    const done = await Promise.all([first, second])
    expect(done.map((res) => res.status).toSorted()).toEqual([201, 201])
    expect(storedBytes(testApp)).toBe(2)

    const follow = await upload(testApp, authorization, id, new Uint8Array([7]), 'after.bin')
    expect(follow.status).toBe(201)
    expect(storedBytes(testApp)).toBe(3)
  }, 60_000)
})

/** A body that errors after its first chunk, as a client that hangs up mid-upload does. */
function uploadBroken(testApp: TestApp, authorization: string, id: number): Promise<Response> {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1024).fill(3))
      controller.error(new Error('client went away'))
    },
  })
  return Promise.resolve(testApp.app.request(`/api/v1/leads/${id}/attachments?filename=broken.bin`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/octet-stream' },
    body,
    duplex: 'half',
  }))
}

/** A chunked body that counts how many times it was read. */
function uploadCounted(
  testApp: TestApp,
  authorization: string,
  path: string,
  data: Uint8Array,
): { response: Promise<Response>; pulls: () => number } {
  let pulls = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      controller.enqueue(data)
      controller.close()
    },
  }, { highWaterMark: 0 })
  const response = Promise.resolve(testApp.app.request(path, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/octet-stream' },
    body,
    duplex: 'half',
  }))
  return { response, pulls: () => pulls }
}

/** Both upload slots can be claimed at once: two held uploads are read side by side, then both commit. */
async function expectBothSlotsFree(testApp: TestApp, authorization: string, id: number): Promise<void> {
  const gate = deferred()
  const pulls: string[] = []
  const held = (name: string) =>
    uploadDeclared(testApp, authorization, id, 1, () => {
      pulls.push(name)
    }, `${name}.bin`, gate.promise)
  const first = held('slot-a')
  const second = held('slot-b')
  try {
    await until(() => pulls.length >= 2)
  } finally {
    gate.resolve()
  }
  const done = await Promise.all([first, second])
  expect(done.map((res) => res.status)).toEqual([201, 201])
}

describe('lead attachment upload slots and refusals', () => {
  it('refuses a body longer than its declared Content-Length, counting the bytes it reads', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES + 1).fill(5))
        controller.close()
      },
    })
    const res = await testApp.app.request(`/api/v1/leads/${id}/attachments?filename=liar.bin`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/octet-stream', 'content-length': '1' },
      body,
      duplex: 'half',
    })
    expect(res.status).toBe(413)
    await expect(res.json()).resolves.toEqual({ error: 'attachment_too_large' })
    expect(blobCount(testApp)).toBe(0)
    expect(await addedEvents(testApp)).toBe(0)
  }, 60_000)

  it('refuses a chunked body past the room the lead has left, though under the per-file cap', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    await fill(testApp, authorization, id, MAX_LEAD_ATTACHMENT_BYTES - 10, 'pad')
    const over = await uploadChunked(testApp, authorization, id, new Uint8Array(11).fill(1), 'over.bin')
    expect(over.status).toBe(413)
    await expect(over.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES - 10)

    const fits = await uploadChunked(testApp, authorization, id, new Uint8Array(10).fill(1), 'fits.bin')
    expect(fits.status).toBe(201)
    expect(storedBytes(testApp)).toBe(MAX_LEAD_ATTACHMENT_BYTES)
  }, 60_000)

  it('refuses a chunked upload to a full lead, or to no lead, without reading it', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    await fill(testApp, authorization, id, MAX_LEAD_ATTACHMENT_BYTES, 'pad')

    const full = uploadCounted(testApp, authorization, `/api/v1/leads/${id}/attachments?filename=x.bin`, new Uint8Array([1]))
    const fullRes = await full.response
    expect(fullRes.status).toBe(413)
    await expect(fullRes.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })
    expect(full.pulls()).toBe(0)

    const missing = uploadCounted(testApp, authorization, `/api/v1/leads/${id + 999}/attachments?filename=x.bin`, new Uint8Array([1]))
    const missingRes = await missing.response
    expect(missingRes.status).toBe(404)
    await expect(missingRes.json()).resolves.toEqual({ error: 'not_found' })
    expect(missing.pulls()).toBe(0)
  }, 60_000)

  it('turns an anonymous upload away before reading it or taking a slot', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    for (let i = 0; i < MAX_CONCURRENT_ATTACHMENT_UPLOADS + 1; i++) {
      const anon = uploadCounted(testApp, '', `/api/v1/leads/${id}/attachments?filename=x.bin`, new Uint8Array([1]))
      expect((await anon.response).status).toBe(401)
      expect(anon.pulls()).toBe(0)
    }
    await expectBothSlotsFree(testApp, authorization, id)
  })

  it('gives its slot back after a body that breaks mid-read, runs over the cap, or is empty', async () => {
    const { testApp, authorization } = await setup()
    const id = await createLead(testApp, authorization, 'a@example.com')
    for (let i = 0; i < MAX_CONCURRENT_ATTACHMENT_UPLOADS + 1; i++) {
      const broken = await uploadBroken(testApp, authorization, id)
      expect(broken.status).toBeGreaterThanOrEqual(400)
      const tooBig = await uploadChunked(testApp, authorization, id, new Uint8Array(MAX_ATTACHMENT_BYTES + 1), 'big.bin')
      expect(tooBig.status).toBe(413)
      await expect(tooBig.json()).resolves.toEqual({ error: 'attachment_too_large' })
      const empty = await uploadChunked(testApp, authorization, id, new Uint8Array(0), 'empty.bin')
      expect(empty.status).toBe(400)
    }
    expect(blobCount(testApp)).toBe(0)
    await expectBothSlotsFree(testApp, authorization, id)
  }, 60_000)

  it('frees the bytes of a lead that is deleted', async () => {
    const { testApp, authorization } = await setup()
    const leadA = await createLead(testApp, authorization, 'a@example.com')
    const leadB = await createLead(testApp, authorization, 'b@example.com')
    const leadC = await createLead(testApp, authorization, 'c@example.com')
    await fill(testApp, authorization, leadA, MAX_LEAD_ATTACHMENT_BYTES, 'a')
    await fill(testApp, authorization, leadB, MAX_INSTANCE_ATTACHMENT_BYTES - MAX_LEAD_ATTACHMENT_BYTES, 'b')

    const refused = await upload(testApp, authorization, leadC, new Uint8Array([1]), 'c.bin')
    expect(refused.status).toBe(413)
    await expect(refused.json()).resolves.toEqual({ error: ATTACHMENT_QUOTA_ERROR })

    const deleted = await testApp.app.request(`/api/v1/leads/${leadA}`, { method: 'DELETE', headers: { authorization } })
    expect(deleted.status).toBe(204)
    await drainBlobDeletions(testApp.tenant)
    expect(storedBytes(testApp)).toBe(MAX_INSTANCE_ATTACHMENT_BYTES - MAX_LEAD_ATTACHMENT_BYTES)

    const accepted = await upload(testApp, authorization, leadC, new Uint8Array(MAX_ATTACHMENT_BYTES).fill(1), 'c.bin')
    expect(accepted.status).toBe(201)
  }, 60_000)
})
