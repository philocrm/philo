import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootServer, loadConfig, type BootedServer, type ChangeEvent } from '../src/boot.ts'
import { closeDatabase, openConfiguredDatabase, type Db } from '../src/db/index.ts'
import { intakeForms } from '../src/db/schema.ts'
import { openConfiguredBlobStore } from '../src/blobs/open.ts'
import { tenantUrlsOf, type Config } from '../src/config.ts'
import { SingleTenantProvider, type PhiloTenantContext } from '../src/tenancy/single-tenant.ts'
import { cleanupTestApps, openTestDatabase, settle, testDatabaseEnv } from './support/app.ts'

const dataDirs: string[] = []
const dbs: Db[] = []

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  for (const db of dbs.splice(0)) await closeDatabase(db)
  await cleanupTestApps()
  for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function formKeyOf(db: Db): Promise<string> {
  const [form] = await db.select({ formKey: intakeForms.formKey }).from(intakeForms).limit(1)
  return form!.formKey
}

async function submit(server: BootedServer, host: string, formKey: string): Promise<Response> {
  return server.app.request(`http://${host}/api/intake/${formKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `someone@${host}` }),
  })
}

describe('bootServer', () => {
  it('hands back the change feed, so an embedding entrypoint can listen in process', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'philo-boot-'))
    dataDirs.push(dataDir)
    const config = loadConfig(await testDatabaseEnv(dataDir))
    const server = await bootServer(config)
    const events: ChangeEvent[] = []
    const stop = server.changes.listen((event) => events.push(event))

    // The seeded form, read through a second connection: the booted one is not exposed.
    const db = await openConfiguredDatabase(config)
    dbs.push(db)
    const [form] = await db.select({ formKey: intakeForms.formKey }).from(intakeForms).limit(1)

    const res = await server.app.request(`/api/intake/${form!.formKey}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dana@example.com' }),
    })
    expect(res.status).toBe(201)
    expect(events.map((event) => event.type)).toEqual(['lead.created'])

    stop()
    expect(server.changes).not.toHaveProperty('publish')
  })

  describe('with a tenancy provider (ADR-0030)', () => {
    function tempDir(): string {
      const dir = mkdtempSync(join(tmpdir(), 'philo-boot-'))
      dataDirs.push(dir)
      return dir
    }

    /**
     * Two businesses on two databases, routed by host. Only the first is known
     * at boot; the second is met on its first request, as a hosted provider's
     * new signup would be.
     */
    async function twoTenantBoot() {
      const config = loadConfig(await testDatabaseEnv(tempDir()))
      const otherDir = tempDir()
      const other = await openTestDatabase(otherDir)
      let acme: PhiloTenantContext | undefined
      let globex: PhiloTenantContext | undefined
      const server = await bootServer(config, {
        tenancy: async ({ db, blobs }) => {
          acme = {
            ...(
              await SingleTenantProvider.open(db, blobs, {
                dataDir: undefined,
                urls: tenantUrlsOf(config),
              })
            ).context,
            tenantId: 'acme',
          }
          const otherBlobs = openConfiguredBlobStore({
            dataDir: otherDir,
            storage: { kind: 'fs' },
          })
          globex = {
            ...(
              await SingleTenantProvider.open(other.db, otherBlobs, {
                dataDir: undefined,
                urls: tenantUrlsOf(config),
              })
            ).context,
            tenantId: 'globex',
          }
          const byHost: Record<string, PhiloTenantContext> = {
            'acme.example.com': acme,
            'globex.example.com': globex,
          }
          return {
            resolve: (request) => (request.kind === 'http' ? byHost[request.host] : undefined),
            tenants: () => [acme!],
            resolveByReplyDomain: async () => undefined,
          }
        },
      })
      return { server, acme: acme!, globex: globex! }
    }

    it("answers each host from its own business's database, and 404s a host it does not know", async () => {
      const { server, acme, globex } = await twoTenantBoot()

      expect((await submit(server, 'acme.example.com', await formKeyOf(acme.db))).status).toBe(201)
      expect((await submit(server, 'globex.example.com', await formKeyOf(globex.db))).status).toBe(201)
      // Acme's form key means nothing to Globex.
      expect((await submit(server, 'globex.example.com', await formKeyOf(acme.db))).status).toBe(404)
      expect((await submit(server, 'nobody.example.com', await formKeyOf(acme.db))).status).toBe(404)
    })

    it('starts a business it first meets on a request, so its changes reach listeners', async () => {
      const { server, globex } = await twoTenantBoot()
      const events: ChangeEvent[] = []
      server.changes.listen((event) => events.push(event))

      expect((await submit(server, 'globex.example.com', await formKeyOf(globex.db))).status).toBe(201)
      await settle(globex.db)

      expect(events.map((event) => event.type)).toEqual(['lead.created'])
    })

    it('refuses an external IdP alongside a provider: each business signs in with the built-in one', async () => {
      const config = loadConfig(await testDatabaseEnv(tempDir()))
      const withIdp = {
        ...config,
        externalIdp: {} as NonNullable<Config['externalIdp']>,
      }
      await expect(
        bootServer(withIdp, {
          tenancy: () => Promise.reject(new Error('not reached')),
        }),
      ).rejects.toThrow(/PHILO_OIDC_ISSUER/)
    })
  })
})
