import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { BLOB_DIRNAME, FsBlobStore, newBlobKey } from '../src/blobs/fs-store.ts'
import { drainBlobDeletions, moveLegacyBlobs, ORPHAN_GRACE_MS, sweepOrphanBlobs } from '../src/blobs/upkeep.ts'
import { blobDeletions, heldAttachments, leadAttachmentBlobs, leadAttachments, leadMessages } from '../src/db/schema.ts'
import { fileInbound } from '../src/inbound/file.ts'
import type { InboundMail } from '../src/inbound/mail.ts'
import { assignUnmatched, getHeldAttachment } from '../src/inbound/queue.ts'
import { DEFAULT_ATTACHMENT_QUOTA } from '../src/leads/attachments.ts'
import { SingleTenantProvider, SINGLE_TENANT_ID } from '../src/tenancy/single-tenant.ts'
import { cleanupTestApps, createTestApp, setupAdmin, type TestApp } from './support/app.ts'

const dirs: string[] = []

afterEach(() => {
  cleanupTestApps()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempStore(): FsBlobStore {
  const dir = mkdtempSync(join(tmpdir(), 'philo-blobs-'))
  dirs.push(dir)
  return new FsBlobStore(join(dir, BLOB_DIRNAME))
}

async function read(store: FsBlobStore, key: string): Promise<string | undefined> {
  const body = await store.get(key)
  return body === undefined ? undefined : (await buffer(body)).toString()
}

async function keys(store: FsBlobStore): Promise<string[]> {
  const listed: string[] = []
  for await (const blob of store.list()) listed.push(blob.key)
  return listed.toSorted()
}

async function createLead(testApp: TestApp, authorization: string, email: string): Promise<number> {
  const res = await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  if (res.status !== 201) throw new Error(`create lead failed: ${res.status}`)
  return ((await res.json()) as { lead: { id: number } }).lead.id
}

async function upload(testApp: TestApp, authorization: string, id: number, text: string): Promise<number> {
  const res = await testApp.app.request(`/api/v1/leads/${id}/attachments?filename=note.txt`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'text/plain' },
    body: text,
  })
  if (res.status !== 201) throw new Error(`upload failed: ${res.status}`)
  const { lead } = (await res.json()) as { lead: { attachments: { id: number }[] } }
  return lead.attachments.at(-1)!.id
}

async function download(testApp: TestApp, authorization: string, id: number, attachmentId: number): Promise<Response> {
  return testApp.app.request(`/api/v1/leads/${id}/attachments/${attachmentId}`, { headers: { authorization } })
}

function queuedMail(attachments: InboundMail['attachments']): InboundMail {
  return {
    recipients: ['inbox@reply.example.com'],
    replyDomain: 'reply.example.com',
    from: 'stranger@example.com',
    subject: 'A question',
    text: 'Hello',
    messageId: '<q1@example.com>',
    inReplyTo: undefined,
    references: [],
    date: undefined,
    auto: false,
    unverified: false,
    authenticated: false,
    attachments,
  }
}

describe('the filesystem blob store', () => {
  it('stores, streams, lists and deletes bytes by key', async () => {
    const store = tempStore()
    const key = newBlobKey()
    await store.put(key, Buffer.from('hello'))
    expect(await read(store, key)).toBe('hello')
    expect(await keys(store)).toEqual([key])
    await store.delete(key)
    expect(await read(store, key)).toBeUndefined()
    expect(await keys(store)).toEqual([])
    // Deleting what is not there is not an error.
    await store.delete(key)
  })

  it('never overwrites a key, and refuses a key that could name a path', async () => {
    const store = tempStore()
    const key = newBlobKey()
    await store.put(key, Buffer.from('first'))
    await expect(store.put(key, Buffer.from('second'))).rejects.toThrow('already stored')
    expect(await read(store, key)).toBe('first')
    await expect(store.put('../../etc/passwd', Buffer.from('x'))).rejects.toThrow('invalid blob key')
    await expect(store.get('AB'.repeat(16))).rejects.toThrow('invalid blob key')
    // No temporary file is left from the refused put.
    expect(readdirSync(join(store.root, key.slice(0, 2)))).toEqual([key])
  })

  it('clears a temporary file a crashed put left, once it is stale', async () => {
    const store = tempStore()
    const key = newBlobKey()
    await store.put(key, Buffer.from('kept'))
    const shard = join(store.root, key.slice(0, 2))
    const fresh = join(shard, `${newBlobKey()}.aaaa.tmp`)
    const stale = join(shard, `${newBlobKey()}.bbbb.tmp`)
    writeFileSync(fresh, 'partial')
    writeFileSync(stale, 'partial')
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(stale, old, old)
    expect(await keys(store)).toEqual([key])
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(stale)).toBe(false)
  })
})

describe('the single-tenant provider', () => {
  it('answers the same tenant for every request, and lists only it', () => {
    const testApp = createTestApp()
    const provider = new SingleTenantProvider(testApp.db, testApp.blobs)
    const context = provider.resolve()
    expect(context).toMatchObject({ tenantId: SINGLE_TENANT_ID, db: testApp.db, blobs: testApp.blobs })
    expect([...provider.tenants()]).toEqual([context])
  })
})

describe('attachment bytes in the blob store', () => {
  it('keeps uploaded bytes out of the database and serves them back', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await createLead(testApp, authorization, 'a@example.com')
    const attachmentId = await upload(testApp, authorization, id, 'stored on disk')

    const [row] = testApp.db.select().from(leadAttachments).where(eq(leadAttachments.id, attachmentId)).all()
    expect(row?.blobKey).toMatch(/^[0-9a-f]{32}$/)
    expect(testApp.db.select().from(leadAttachmentBlobs).all()).toEqual([])
    expect(await read(testApp.blobs, row!.blobKey!)).toBe('stored on disk')

    const res = await download(testApp, authorization, id, attachmentId)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String('stored on disk'.length))
    expect(res.headers.get('content-disposition')).toContain('attachment')
    expect(await res.text()).toBe('stored on disk')
  })

  it('deletes the bytes of a removed attachment and of a deleted lead, cascade included', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await createLead(testApp, authorization, 'a@example.com')
    const first = await upload(testApp, authorization, id, 'one')
    await upload(testApp, authorization, id, 'two')
    expect(await keys(testApp.blobs)).toHaveLength(2)

    const removed = await testApp.app.request(`/api/v1/leads/${id}/attachments/${first}`, {
      method: 'DELETE',
      headers: { authorization },
    })
    expect(removed.status).toBe(200)
    await drainBlobDeletions(testApp.db, testApp.blobs)
    expect(await keys(testApp.blobs)).toHaveLength(1)

    const deleted = await testApp.app.request(`/api/v1/leads/${id}`, { method: 'DELETE', headers: { authorization } })
    expect(deleted.status).toBe(204)
    await drainBlobDeletions(testApp.db, testApp.blobs)
    expect(await keys(testApp.blobs)).toEqual([])
    expect(testApp.db.select().from(blobDeletions).all()).toEqual([])
  })

  it('answers not found, rather than failing mid-response, when the bytes are missing', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await createLead(testApp, authorization, 'a@example.com')
    const attachmentId = await upload(testApp, authorization, id, 'gone')
    const [row] = testApp.db.select().from(leadAttachments).where(eq(leadAttachments.id, attachmentId)).all()
    await testApp.blobs.delete(row!.blobKey!)
    const res = await download(testApp, authorization, id, attachmentId)
    expect(res.status).toBe(404)
  })

  it('holds a queued message’s files in the store and moves them to the lead it is assigned to', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const leadId = await createLead(testApp, authorization, 'a@example.com')
    const outcome = await fileInbound(
      testApp.db,
      testApp.blobs,
      queuedMail([{ filename: 'cv.txt', contentType: 'text/plain', content: Buffer.from('held bytes') }]),
      DEFAULT_ATTACHMENT_QUOTA,
    )
    expect(outcome).toMatchObject({ status: 'filed', leadId: null })
    const [message] = testApp.db.select().from(leadMessages).all()
    const [held] = testApp.db.select().from(heldAttachments).all()
    expect(held?.data).toBeNull()
    expect(await read(testApp.blobs, held!.blobKey!)).toBe('held bytes')
    const file = await getHeldAttachment(testApp.db, testApp.blobs, message!.id, held!.id)
    expect(file === undefined ? undefined : (await buffer(file.body)).toString()).toBe('held bytes')

    const assigned = await assignUnmatched(testApp.db, testApp.blobs, message!.id, leadId, 'system', DEFAULT_ATTACHMENT_QUOTA)
    expect(assigned.ok).toBe(true)
    await drainBlobDeletions(testApp.db, testApp.blobs)
    expect(testApp.db.select().from(heldAttachments).all()).toEqual([])
    const [onLead] = testApp.db.select().from(leadAttachments).where(eq(leadAttachments.leadId, leadId)).all()
    expect(onLead?.filename).toBe('cv.txt')
    expect(await keys(testApp.blobs)).toEqual([onLead!.blobKey])
    const res = await download(testApp, authorization, leadId, onLead!.id)
    expect(await res.text()).toBe('held bytes')
  })
})

function legacyAttachment(testApp: TestApp, leadId: number, data: Buffer, sha256: string): number {
  const [row] = testApp.db
    .insert(leadAttachments)
    .values({ leadId, filename: 'old.txt', contentType: 'text/plain', size: data.byteLength, sha256, actor: 'system' })
    .returning({ id: leadAttachments.id })
    .all()
  testApp.db.insert(leadAttachmentBlobs).values({ attachmentId: row!.id, data }).run()
  return row!.id
}

describe('the move out of SQLite', () => {
  it('serves rows from before the move, then carries their bytes into the store', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const leadId = await createLead(testApp, authorization, 'a@example.com')
    const data = Buffer.from('from an older release')
    const attachmentId = legacyAttachment(testApp, leadId, data, createHash('sha256').update(data).digest('hex'))
    const outcome = await fileInbound(testApp.db, testApp.blobs, queuedMail([]), DEFAULT_ATTACHMENT_QUOTA)
    expect(outcome.status).toBe('filed')
    const [message] = testApp.db.select().from(leadMessages).all()
    testApp.db
      .insert(heldAttachments)
      .values({ messageId: message!.id, filename: 'held.txt', contentType: 'text/plain', size: 4, data: Buffer.from('held') })
      .run()

    expect(await (await download(testApp, authorization, leadId, attachmentId)).text()).toBe('from an older release')

    expect(await moveLegacyBlobs(testApp.db, testApp.blobs)).toBe(2)
    expect(testApp.db.select().from(leadAttachmentBlobs).all()).toEqual([])
    const [row] = testApp.db.select().from(leadAttachments).all()
    expect(await read(testApp.blobs, row!.blobKey!)).toBe('from an older release')
    const [held] = testApp.db.select().from(heldAttachments).all()
    expect(held?.data).toBeNull()
    expect(await read(testApp.blobs, held!.blobKey!)).toBe('held')
    expect(await (await download(testApp, authorization, leadId, attachmentId)).text()).toBe('from an older release')
    // Nothing left to move: a second run is a no-op.
    expect(await moveLegacyBlobs(testApp.db, testApp.blobs)).toBe(0)
  })

  it('leaves a file whose bytes do not match their digest where it is', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const leadId = await createLead(testApp, authorization, 'a@example.com')
    legacyAttachment(testApp, leadId, Buffer.from('corrupt'), '0'.repeat(64))
    expect(await moveLegacyBlobs(testApp.db, testApp.blobs)).toBe(0)
    expect(testApp.db.select().from(leadAttachmentBlobs).all()).toHaveLength(1)
    expect(await keys(testApp.blobs)).toEqual([])
  })
})

describe('the orphan sweep', () => {
  it('deletes old bytes no row names, and keeps named or recent ones', async () => {
    const testApp = createTestApp()
    const authorization = await setupAdmin(testApp)
    const id = await createLead(testApp, authorization, 'a@example.com')
    await upload(testApp, authorization, id, 'named')
    const [named] = testApp.db.select().from(leadAttachments).all()
    const orphan = newBlobKey()
    const recent = newBlobKey()
    await testApp.blobs.put(orphan, Buffer.from('orphan'))
    await testApp.blobs.put(recent, Buffer.from('mid-upload'))
    const later = new Date(Date.now() + ORPHAN_GRACE_MS + 1000)
    // Only the orphan is old by `later`: the recent one is re-dated to then.
    utimesSync(join(testApp.blobs.root, recent.slice(0, 2), recent), later, later)

    expect(await sweepOrphanBlobs(testApp.db, testApp.blobs, later)).toBe(1)
    expect(await keys(testApp.blobs)).toEqual([named!.blobKey, recent].toSorted())
  })
})
