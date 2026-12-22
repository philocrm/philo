import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import type { BlobStore, StoredBlob } from '@philo/contracts'
import { AwsClient } from 'aws4fetch'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { BLOB_DIRNAME, FsBlobStore, newBlobKey } from '../src/blobs/fs-store.ts'
import { parseListing, S3BlobStore, type S3StoreConfig } from '../src/blobs/s3-store.ts'
import { ORPHAN_GRACE_MS, sweepOrphanBlobs } from '../src/blobs/upkeep.ts'
import { leadAttachments } from '../src/db/schema.ts'
import { cleanupTestApps, createTestApp, setupAdmin } from './support/app.ts'
import { FAKE_S3_KEY_ID, FAKE_S3_SECRET, startFakeS3, type FakeS3 } from './support/fake-s3.ts'

const dirs: string[] = []
let fake: FakeS3

beforeAll(async () => {
  fake = await startFakeS3({ pageSize: 2 })
})

afterAll(async () => {
  await fake.close()
})

afterEach(async () => {
  await cleanupTestApps()
  fake.objects.clear()
  fake.requests.length = 0
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeConfig(overrides: Partial<S3StoreConfig> = {}): S3StoreConfig {
  return {
    bucket: fake.bucket,
    region: 'us-east-1',
    endpoint: fake.endpoint,
    pathStyle: true,
    accessKeyId: FAKE_S3_KEY_ID,
    secretAccessKey: FAKE_S3_SECRET,
    prefix: '',
    ...overrides,
  }
}

/**
 * A real S3-compatible service, when CI provides one (a MinIO container): it
 * checks the signatures and conditional writes the fake only imitates.
 */
const real = process.env.PHILO_TEST_S3_ENDPOINT
let realPrefix = ''

function realConfig(): S3StoreConfig {
  return {
    bucket: process.env.PHILO_TEST_S3_BUCKET ?? 'philo-test',
    region: process.env.PHILO_TEST_S3_REGION ?? 'us-east-1',
    endpoint: real!,
    pathStyle: true,
    accessKeyId: process.env.PHILO_TEST_S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.PHILO_TEST_S3_SECRET_ACCESS_KEY ?? '',
    prefix: realPrefix,
  }
}

async function read(store: BlobStore, key: string): Promise<string | undefined> {
  const body = await store.get(key)
  return body === undefined ? undefined : (await buffer(body)).toString()
}

async function keys(store: BlobStore): Promise<string[]> {
  const listed: string[] = []
  for await (const blob of store.list()) listed.push(blob.key)
  return listed.toSorted()
}

const stores: [string, () => BlobStore][] = [
  [
    'the filesystem store',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'philo-blobs-'))
      dirs.push(dir)
      return new FsBlobStore(join(dir, BLOB_DIRNAME))
    },
  ],
  ['the S3 store', () => new S3BlobStore(fakeConfig())],
]
if (real !== undefined) {
  stores.push([
    'the S3 store on a real service',
    () => {
      // A prefix per test keeps runs apart in one shared bucket.
      realPrefix = `run-${newBlobKey()}/`
      return new S3BlobStore(realConfig())
    },
  ])
  beforeAll(async () => {
    const config = realConfig()
    const client = new AwsClient({ ...config, service: 's3', retries: 0 })
    const res = await client.fetch(`${config.endpoint}/${config.bucket}`, { method: 'PUT' })
    // 409: the bucket is already there, from an earlier run.
    if (!res.ok && res.status !== 409) throw new Error(`could not create the test bucket: ${res.status}`)
    await res.body?.cancel()
  })
}

describe.each(stores)('%s', (_name, makeStore) => {
  it('stores, lists, reads and deletes bytes', async () => {
    const store = makeStore()
    const key = newBlobKey()
    await store.put(key, Buffer.from('hello'))
    expect(await read(store, key)).toBe('hello')
    expect(await keys(store)).toEqual([key])
    const listed: StoredBlob[] = []
    for await (const blob of store.list()) listed.push(blob)
    expect(listed).toHaveLength(1)
    expect(Math.abs(listed[0]!.storedAt.getTime() - Date.now())).toBeLessThan(60_000)
    await store.delete(key)
    expect(await read(store, key)).toBeUndefined()
    expect(await keys(store)).toEqual([])
  })

  it('never replaces bytes already stored under a key', async () => {
    const store = makeStore()
    const key = newBlobKey()
    await store.put(key, Buffer.from('first'))
    await expect(store.put(key, Buffer.from('second'))).rejects.toThrow()
    expect(await read(store, key)).toBe('first')
  })

  it('treats a missing key as absent, and deleting it as done', async () => {
    const store = makeStore()
    expect(await store.get(newBlobKey())).toBeUndefined()
    await expect(store.delete(newBlobKey())).resolves.toBeUndefined()
  })

  it('refuses a key that is not one it made', async () => {
    const store = makeStore()
    await expect(store.put('../escape', Buffer.from('x'))).rejects.toThrow('invalid blob key')
    await expect(store.get('A'.repeat(32))).rejects.toThrow('invalid blob key')
  })

  it('lists every key across pages', async () => {
    const store = makeStore()
    const stored = Array.from({ length: 5 }, () => newBlobKey())
    for (const key of stored) await store.put(key, Buffer.from(key))
    expect(await keys(store)).toEqual(stored.toSorted())
  })
})

describe('the S3 store', () => {
  it('signs every request and keeps objects under its prefix', async () => {
    const store = new S3BlobStore(fakeConfig({ prefix: 'tenant-a/files/' }))
    const key = newBlobKey()
    await store.put(key, Buffer.from('x'))
    expect([...fake.objects.keys()]).toEqual([`tenant-a/files/${key}`])
    expect(await keys(store)).toEqual([key])
    for (const request of fake.requests) {
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=TESTKEYID\/\d{8}\/us-east-1\/s3\//)
      expect(request.headers['x-amz-content-sha256']).toBeDefined()
    }
    expect(fake.requests[0]).toMatchObject({ method: 'PUT', path: `/${fake.bucket}/tenant-a/files/${key}` })
    expect(fake.requests[0]!.headers['if-none-match']).toBe('*')
  })

  it('lists only blob keys under its own prefix', async () => {
    const store = new S3BlobStore(fakeConfig({ prefix: 'mine/' }))
    const key = newBlobKey()
    await store.put(key, Buffer.from('x'))
    const now = new Date()
    fake.objects.set(`other/${newBlobKey()}`, { data: Buffer.from('y'), modified: now })
    fake.objects.set('mine/README.txt', { data: Buffer.from('z'), modified: now })
    fake.objects.set(`mine/nested/${newBlobKey()}`, { data: Buffer.from('z'), modified: now })
    expect(await keys(store)).toEqual([key])
  })

  it('retries a passing server error', async () => {
    const store = new S3BlobStore(fakeConfig())
    const key = newBlobKey()
    fake.failNext(503, 2)
    await store.put(key, Buffer.from('after a hiccup'))
    expect(await read(store, key)).toBe('after a hiccup')
  })

  it('names the error code, and never the credentials, when S3 refuses', async () => {
    const store = new S3BlobStore(fakeConfig({ secretAccessKey: 'wrong-secret', accessKeyId: 'OTHERKEY' }))
    const error = await store.put(newBlobKey(), Buffer.from('x')).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('s3 PUT answered 403 AccessDenied')
    expect((error as Error).message).not.toContain('wrong-secret')
    await expect(keys(store)).rejects.toThrow('s3 LIST answered 403 AccessDenied')
  })

  it('addresses the bucket in the host name unless path style is on', async () => {
    const store = new S3BlobStore(fakeConfig({ endpoint: 'https://s3.example.com', pathStyle: false }))
    const url = (store as unknown as { objectUrl(key: string): string }).objectUrl('0'.repeat(32))
    expect(url).toBe(`https://${fake.bucket}.s3.example.com/${'0'.repeat(32)}`)
  })

  it('reads a listing page, decoding escaped text', () => {
    const listing = parseListing(
      '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a&amp;b</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents><Contents><Key>no-date</Key></Contents><NextContinuationToken>t&#43;1</NextContinuationToken></ListBucketResult>',
    )
    expect(listing).toEqual({ objects: [{ key: 'a&b', storedAt: new Date('2026-01-02T03:04:05.000Z'), size: 0 }], next: 't+1' })
    expect(parseListing('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>').next).toBeUndefined()
  })
})

describe('the S3 store with a customer-provided key (SSE-C, ADR-0030)', () => {
  const key = Buffer.alloc(32, 1).toString('base64')
  const otherKey = Buffer.alloc(32, 2).toString('base64')

  it('writes and reads every object with its key, and sends it on nothing else', async () => {
    const store = new S3BlobStore(fakeConfig({ encryptionKey: key }))
    const blobKey = newBlobKey()
    await store.put(blobKey, Buffer.from('secret'))
    expect(await read(store, blobKey)).toBe('secret')
    expect(await keys(store)).toEqual([blobKey])
    await store.delete(blobKey)

    const sent = fake.requests.map((request) => [
      request.method,
      request.headers['x-amz-server-side-encryption-customer-algorithm'],
    ])
    expect(sent).toEqual([
      ['PUT', 'AES256'],
      ['GET', 'AES256'],
      ['GET', undefined], // the listing
      ['DELETE', undefined],
    ])
  })

  it("cannot read an object without the key it was written with", async () => {
    const blobKey = newBlobKey()
    await new S3BlobStore(fakeConfig({ encryptionKey: key })).put(blobKey, Buffer.from('secret'))

    await expect(new S3BlobStore(fakeConfig({ encryptionKey: otherKey })).get(blobKey)).rejects.toThrow(/400/)
    await expect(new S3BlobStore(fakeConfig()).get(blobKey)).rejects.toThrow(/400/)
  })

  it('refuses a key that is not 32 bytes of base64', () => {
    expect(() => new S3BlobStore(fakeConfig({ encryptionKey: Buffer.alloc(31).toString('base64') }))).toThrow(/32 bytes/)
    expect(() => new S3BlobStore(fakeConfig({ encryptionKey: 'x'.repeat(44) }))).toThrow(/32 bytes/)
  })

  it.runIf(real !== undefined)('round-trips through a real service', async () => {
    realPrefix = `run-${newBlobKey()}/`
    const store = new S3BlobStore({ ...realConfig(), encryptionKey: key })
    const blobKey = newBlobKey()
    await store.put(blobKey, Buffer.from('secret'))
    expect(await read(store, blobKey)).toBe('secret')
    await store.delete(blobKey)
  })
})

describe('an app storing files in S3', () => {
  it('uploads, downloads, deletes and sweeps through the bucket', async () => {
    const blobs = new S3BlobStore(fakeConfig({ prefix: 'files/' }))
    const testApp = await createTestApp({ blobStore: blobs })
    const authorization = await setupAdmin(testApp)
    const created = await testApp.app.request('/api/v1/leads', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com' }),
    })
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    const uploaded = await testApp.app.request(`/api/v1/leads/${leadId}/attachments?filename=note.txt`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'text/plain' },
      body: 'kept in the bucket',
    })
    expect(uploaded.status).toBe(201)
    const [row] = await testApp.db.select().from(leadAttachments)
    expect(fake.objects.get(`files/${row!.blobKey}`)?.data.toString()).toBe('kept in the bucket')

    const downloaded = await testApp.app.request(`/api/v1/leads/${leadId}/attachments/${row!.id}`, {
      headers: { authorization },
    })
    expect(await downloaded.text()).toBe('kept in the bucket')

    const orphan = newBlobKey()
    await blobs.put(orphan, Buffer.from('left behind'))
    expect(await sweepOrphanBlobs(testApp.tenant, new Date(Date.now() + ORPHAN_GRACE_MS + 1000))).toBe(1)
    expect(await keys(blobs)).toEqual([row!.blobKey])

    const removed = await testApp.app.request(`/api/v1/leads/${leadId}/attachments/${row!.id}`, {
      method: 'DELETE',
      headers: { authorization },
    })
    expect(removed.status).toBeLessThan(300)
    await expect.poll(() => keys(blobs)).toEqual([])
  })
})
