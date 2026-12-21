import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TenantSpec } from '@philo/contracts'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.ts'
import { newBlobKey } from '../src/blobs/fs-store.ts'
import type { Config } from '../src/config.ts'
import { closeDatabase } from '../src/db/index.ts'
import { DB_KIND } from '../src/db/kind.ts'
import { intakeForms, leads } from '../src/db/schema.ts'
import { createTenantContext, type TenantBackends } from '../src/tenancy/context.ts'
import type { PhiloTenantContext } from '../src/tenancy/single-tenant.ts'
import { cleanupTestApps, createTestApp, settle } from './support/app.ts'
import { FAKE_S3_KEY_ID, FAKE_S3_SECRET, startFakeS3, type FakeS3 } from './support/fake-s3.ts'

/*
 * ADR-0030: a hosting module describes a tenant as plain data and the core
 * builds its context. These open tenants the way a hosted provider would.
 */

const dirs: string[] = []
const contexts: PhiloTenantContext[] = []
let fake: FakeS3

beforeAll(async () => {
  fake = await startFakeS3()
})

afterAll(async () => {
  await fake.close()
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await closeDatabase(ctx.db)
  await cleanupTestApps()
  fake.objects.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const URLS = {
  publicBaseUrl: 'https://acme.example.com',
  appUrl: 'https://acme.example.com',
  mcpUrl: 'https://acme.example.com/mcp',
}

/** The instance's backends: the test database on Postgres, a fresh data dir either way. */
async function backends(storage: Config['storage'] = { kind: 'fs' }): Promise<TenantBackends> {
  const dataDir = mkdtempSync(join(tmpdir(), 'philo-tenants-'))
  dirs.push(dataDir)
  if (DB_KIND !== 'postgres') return { config: { dataDir, database: { kind: 'sqlite' }, storage } }
  // A migrated database, as boot leaves it.
  const testApp = await createTestApp()
  return { config: { dataDir, database: { kind: 'postgres', url: testApp.env['PHILO_DATABASE_URL']! }, storage } }
}

async function open(spec: Omit<TenantSpec, 'urls'>, from: TenantBackends): Promise<PhiloTenantContext> {
  const ctx = await createTenantContext({ urls: URLS, ...spec }, from)
  contexts.push(ctx)
  return ctx
}

/** What S3 keeps of an SSE-C key. */
function md5(key: string): string {
  return createHash('md5').update(Buffer.from(key, 'base64')).digest('base64')
}

async function submitLead(ctx: PhiloTenantContext, email: string): Promise<number> {
  const [form] = await ctx.db.select({ formKey: intakeForms.formKey }).from(intakeForms).limit(1)
  const app = createApp({ tenant: ctx, trustProxy: false })
  const res = await app.request(`/api/intake/${form!.formKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  await settle(ctx.db)
  return res.status
}

describe('createTenantContext (ADR-0030)', () => {
  it('opens a new tenant with the defaults a new instance gets, ready to serve', async () => {
    const ctx = await open({ tenantId: 'acme' }, await backends())

    expect(ctx.tenantId).toBe('acme')
    expect(ctx.urls).toEqual(URLS)
    expect(ctx.keys.vapid.keys.publicKey).toEqual(expect.any(String))
    expect(await submitLead(ctx, 'dana@example.com')).toBe(201)
    expect(await ctx.db.select({ email: leads.email }).from(leads)).toEqual([{ email: 'dana@example.com' }])
  })

  it("keeps two tenants' rows apart", async () => {
    const from = await backends()
    const acme = await open({ tenantId: 'acme' }, from)
    const globex = await open({ tenantId: 'globex' }, from)

    expect(await submitLead(acme, 'a@example.com')).toBe(201)
    expect(await submitLead(globex, 'g@example.com')).toBe(201)

    expect(await acme.db.select({ email: leads.email }).from(leads)).toEqual([{ email: 'a@example.com' }])
    expect(await globex.db.select({ email: leads.email }).from(leads)).toEqual([{ email: 'g@example.com' }])
  })

  it('gives a reopened tenant the same keys', async () => {
    const from = await backends()
    const first = await open({ tenantId: 'acme' }, from)
    const keys = first.keys
    await closeDatabase(first.db)
    contexts.splice(contexts.indexOf(first), 1)

    const again = await open({ tenantId: 'acme' }, from)
    expect(again.keys.vapid.keys).toEqual(keys.vapid.keys)
  })

  it.runIf(DB_KIND === 'sqlite')("keeps each tenant's SQLite file and files under the data dir", async () => {
    const from = await backends()
    const ctx = await open({ tenantId: 'acme' }, from)
    await ctx.blobs.put(newBlobKey(), new Uint8Array([1]))

    const tenantDir = join(from.config.dataDir, 'tenants', 'acme')
    expect(existsSync(join(tenantDir, 'philo.db'))).toBe(true)
    expect(existsSync(join(tenantDir, 'files'))).toBe(true)
  })

  it("puts a tenant's files under its prefix within the instance's bucket", async () => {
    const from = await backends({
      kind: 's3',
      bucket: fake.bucket,
      region: 'us-east-1',
      endpoint: fake.endpoint,
      pathStyle: true,
      accessKeyId: FAKE_S3_KEY_ID,
      secretAccessKey: FAKE_S3_SECRET,
      prefix: 'philo/',
    })
    const ctx = await open({ tenantId: 'acme' }, from)
    const key = newBlobKey()
    await ctx.blobs.put(key, new Uint8Array([1]))

    expect([...fake.objects.keys()]).toEqual([`philo/tenants/acme/${key}`])
  })

  it("writes a tenant's files with its own key, over the instance's", async () => {
    const instanceKey = Buffer.alloc(32, 1).toString('base64')
    const tenantKey = Buffer.alloc(32, 2).toString('base64')
    const from = await backends({
      kind: 's3',
      bucket: fake.bucket,
      region: 'us-east-1',
      endpoint: fake.endpoint,
      pathStyle: true,
      accessKeyId: FAKE_S3_KEY_ID,
      secretAccessKey: FAKE_S3_SECRET,
      prefix: '',
      encryptionKey: instanceKey,
    })
    const own = await open({ tenantId: 'acme', files: { encryptionKey: tenantKey } }, from)
    const inherited = await open({ tenantId: 'globex' }, from)
    await own.blobs.put(newBlobKey(), new Uint8Array([1]))
    await inherited.blobs.put(newBlobKey(), new Uint8Array([1]))

    const byTenant = Object.fromEntries([...fake.objects].map(([name, object]) => [name.split('/')[1], object.keyMd5]))
    expect(byTenant).toEqual({ acme: md5(tenantKey), globex: md5(instanceKey) })
  })

  it('refuses a tenant encryption key without S3', async () => {
    const key = Buffer.alloc(32, 1).toString('base64')
    await expect(open({ tenantId: 'acme', files: { encryptionKey: key } }, await backends())).rejects.toThrow(/PHILO_STORAGE=s3/)
  })

  it('refuses a tenant id or file prefix that could leave its place', async () => {
    const from = await backends()
    await expect(open({ tenantId: '../acme' }, from)).rejects.toThrow(/tenant id/)
    await expect(open({ tenantId: '' }, from)).rejects.toThrow(/tenant id/)
    await expect(open({ tenantId: 'acme', files: { prefix: '../other/' } }, from)).rejects.toThrow(/file prefix/)
    await expect(open({ tenantId: 'acme', files: { prefix: '/abs/' } }, from)).rejects.toThrow(/file prefix/)
    await expect(open({ tenantId: 'acme', files: { prefix: 'no-slash' } }, from)).rejects.toThrow(/file prefix/)
  })
})
