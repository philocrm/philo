import { spawnSync } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import https from 'node:https'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { DB_KIND } from '../src/db/kind.ts'
import { leads, pushSubscriptions } from '../src/db/schema.ts'
import { HONEYPOT_FIELD } from '../src/intake/payload.ts'
import { VAPID_KEYS_FILENAME, type VapidKeys } from '../src/push/keys.ts'
import { createLeadPushHook } from '../src/push/service.ts'
import { listSubscriptions } from '../src/push/subscriptions.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  jsonPost,
  operatorAuth,
  rawRows,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

/**
 * The catcher listens on loopback, which the push destination check
 * (destination.ts) refuses by design. This file is about how many sends go
 * out, not where they may go — push-ssrf.test.ts covers that — so it opens
 * the destination check for the catcher.
 */
vi.mock('../src/push/destination.ts', async () => ({
  isRefusedHost: () => false,
  resolvesOnlyToPublicAddresses: () => Promise.resolve(true),
  PUSH_AGENT: new (await import('node:https')).Agent(),
}))

/**
 * Bounds a signed-in user must not be able to exceed. One account's browsers,
 * the whole instance, and how many of those browsers one new lead may contact
 * at the same time. Past either storage bound the route refuses and leaves the
 * table untouched; the send path still reaches every stored row, but never
 * with more than the concurrency bound open at once.
 */
const MAX_SUBSCRIPTIONS_PER_ACCOUNT = 10
const MAX_SUBSCRIPTIONS = 50
const MAX_CONCURRENT_PUSH_SENDS = 4

/** How long the catcher holds a push POST open, so overlap is visible. */
const HOLD_MS = 300

const PUSH_SUBSCRIPTIONS = '/api/v1/push/subscriptions'

afterEach(async () => {
  await cleanupTestApps()
})

function subscriptionKeys(): { p256dh: string; auth: string } {
  // Uncompressed P-256 point and a 16-byte auth secret: the lengths
  // `web-push` encrypts before it opens a socket (encryption-helper.js).
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') }
}

function subscriptionBody(endpoint: string, keys: { p256dh: string; auth: string } = subscriptionKeys()) {
  return { endpoint, keys }
}

function authed(authorization: string, body: unknown): RequestInit {
  return { ...jsonPost(body), headers: { ...jsonPost(body).headers, authorization } }
}

/** The account that can add devices, and an admin so the instance has one. */
async function signedInUser(testApp: TestApp, email = 'user@example.com'): Promise<{ authorization: string; userId: number }> {
  await setupAdmin(testApp)
  const userId = await createPerson(testApp, { email, role: 'user' })
  return { authorization: await operatorAuth(testApp, userId), userId }
}

async function postSubscription(
  testApp: TestApp,
  authorization: string,
  endpoint: string,
  keys?: { p256dh: string; auth: string },
): Promise<Response> {
  return testApp.app.request(PUSH_SUBSCRIPTIONS, authed(authorization, subscriptionBody(endpoint, keys)))
}

async function storedEndpoints(testApp: TestApp): Promise<string[]> {
  return (await listSubscriptions(testApp.db)).map((row) => row.endpoint)
}

/**
 * Highest id the database has handed out for this table, including rows that
 * were inserted and then removed. Neither SQLite's AUTOINCREMENT nor a
 * Postgres identity reuses a deleted id, so a refusal that inserted first
 * shows up here even after the row is gone.
 */
async function subscriptionIdCeiling(testApp: TestApp): Promise<number> {
  const query =
    DB_KIND === 'postgres'
      ? sql`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS seq FROM push_subscriptions_id_seq`
      : sql`SELECT seq FROM sqlite_sequence WHERE name = 'push_subscriptions'`
  const [row] = await rawRows<{ seq: number | string }>(testApp.db, query)
  return Number(row?.seq ?? 0)
}

function endpointFor(host: string, index: number): string {
  return `https://${host}/device/${index}`
}

async function fillAccount(
  testApp: TestApp,
  authorization: string,
  host: string,
  count: number,
): Promise<string[]> {
  const endpoints: string[] = []
  for (let index = 0; index < count; index += 1) {
    const endpoint = endpointFor(host, index)
    const res = await postSubscription(testApp, authorization, endpoint)
    expect(res.status, endpoint).toBe(201)
    endpoints.push(endpoint)
  }
  return endpoints
}

describe('POST /api/v1/push/subscriptions storage bounds', () => {
  it('refuses a new endpoint once the account is at its cap, and stores nothing for that request', async () => {
    const testApp = await createTestApp()
    const { authorization, userId } = await signedInUser(testApp)
    const kept = await fillAccount(testApp, authorization, 'push.example.com', MAX_SUBSCRIPTIONS_PER_ACCOUNT)

    const extra = 'https://push.example.com/device/extra'
    const res = await postSubscription(testApp, authorization, extra)

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'too_many_subscriptions' })
    expect((await storedEndpoints(testApp)).toSorted()).toEqual(kept.toSorted())
    expect(await subscriptionIdCeiling(testApp)).toBe(MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    const owners = await testApp.db.select({ userId: pushSubscriptions.userId }).from(pushSubscriptions)
    expect(owners.every((row) => row.userId === userId)).toBe(true)
  })

  it('still replaces the keys of an endpoint the account already stored', async () => {
    const testApp = await createTestApp()
    const { authorization } = await signedInUser(testApp)
    const kept = await fillAccount(testApp, authorization, 'push.example.com', MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    const existing = kept[0]
    if (existing === undefined) throw new Error('cap fill stored nothing')
    const rotated = subscriptionKeys()

    const res = await postSubscription(testApp, authorization, existing, rotated)

    expect(res.status).toBe(201)
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    expect(await storedEndpoints(testApp)).toContain(existing)
    const [row] = (await testApp.db
      .select({ p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth })
      .from(pushSubscriptions))
      .filter((candidate) => candidate.p256dh === rotated.p256dh)
    expect(row).toMatchObject(rotated)

    const extra = await postSubscription(testApp, authorization, 'https://push.example.com/device/extra')
    expect(extra.status).toBe(409)
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS_PER_ACCOUNT)
  })

  it('lets another account subscribe while the first is at its own cap', async () => {
    const testApp = await createTestApp()
    const first = await signedInUser(testApp, 'first@example.com')
    await fillAccount(testApp, first.authorization, 'first.example.com', MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    const refused = await postSubscription(testApp, first.authorization, 'https://first.example.com/device/extra')
    expect(refused.status).toBe(409)
    const secondId = await createPerson(testApp, { email: 'second@example.com', role: 'user' })
    const secondAuth = await operatorAuth(testApp, secondId)

    const res = await postSubscription(testApp, secondAuth, 'https://second.example.com/device/0')

    expect(res.status).toBe(201)
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS_PER_ACCOUNT + 1)
    const [owned] = (await testApp.db
      .select({ userId: pushSubscriptions.userId })
      .from(pushSubscriptions))
      .filter((row) => row.userId === secondId)
    expect(owned?.userId).toBe(secondId)
  })

  it('refuses a new endpoint once the instance is full, even for an account under its own cap', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const accounts = Math.ceil(MAX_SUBSCRIPTIONS / MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    let firstAuthorization = ''
    for (let account = 0; account < accounts; account += 1) {
      const userId = await createPerson(testApp, { email: `person-${account}@example.com`, role: 'user' })
      const authorization = await operatorAuth(testApp, userId)
      if (account === 0) firstAuthorization = authorization
      const room = Math.min(MAX_SUBSCRIPTIONS_PER_ACCOUNT, MAX_SUBSCRIPTIONS - account * MAX_SUBSCRIPTIONS_PER_ACCOUNT)
      await fillAccount(testApp, authorization, `person-${account}.example.com`, room)
    }
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS)
    const rotated = subscriptionKeys()
    const replaced = await postSubscription(
      testApp,
      firstAuthorization,
      endpointFor('person-0.example.com', 0),
      rotated,
    )
    expect(replaced.status).toBe(201)
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS)
    const outsiderId = await createPerson(testApp, { email: 'outsider@example.com', role: 'user' })
    const outsider = await operatorAuth(testApp, outsiderId)
    const extra = 'https://outsider.example.com/device/0'
    const ceiling = await subscriptionIdCeiling(testApp)

    const res = await postSubscription(testApp, outsider, extra)

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'too_many_subscriptions' })
    expect(await storedEndpoints(testApp)).not.toContain(extra)
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS)
    expect(await subscriptionIdCeiling(testApp)).toBe(ceiling)
    const ownedByOutsider = (await testApp.db
      .select({ userId: pushSubscriptions.userId })
      .from(pushSubscriptions))
      .filter((row) => row.userId === outsiderId)
    expect(ownedByOutsider).toEqual([])
  })

  it('does not let a burst of parallel posts land more rows than the account cap', async () => {
    const testApp = await createTestApp()
    const { authorization } = await signedInUser(testApp)
    const endpoints = Array.from({ length: MAX_SUBSCRIPTIONS_PER_ACCOUNT * 3 }, (_, index) =>
      endpointFor('burst.example.com', index),
    )

    const responses = await Promise.all(endpoints.map((endpoint) => postSubscription(testApp, authorization, endpoint)))
    const statuses = responses.map((response) => response.status).toSorted()

    expect(statuses).toEqual([
      ...Array.from({ length: MAX_SUBSCRIPTIONS_PER_ACCOUNT }, () => 201),
      ...Array.from({ length: endpoints.length - MAX_SUBSCRIPTIONS_PER_ACCOUNT }, () => 409),
    ])
    expect(await storedEndpoints(testApp)).toHaveLength(MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    expect(await subscriptionIdCeiling(testApp)).toBe(MAX_SUBSCRIPTIONS_PER_ACCOUNT)
    for (const response of responses) {
      if (response.status === 409) expect(await response.json()).toEqual({ error: 'too_many_subscriptions' })
    }
  })
})

interface PushCatcher {
  origin: string
  /** Pathnames that received a POST, in arrival order. */
  seen: string[]
  requestPeak: number
  close(): Promise<void>
}

/**
 * An https push service that accepts the TLS handshake and answers 201 after
 * HOLD_MS. `requestPeak` is how many of those POSTs were open at once.
 */
async function startPushCatcher(): Promise<PushCatcher> {
  const dir = mkdtempSync(join(tmpdir(), 'philo-push-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  const generated = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1'],
    { encoding: 'utf8' },
  )
  if (generated.status !== 0) throw new Error(`openssl failed: ${generated.stderr}`)

  const seen: string[] = []
  let inFlight = 0
  let requestPeak = 0
  const sockets = new Set<{ destroy(): void }>()
  const server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
    inFlight += 1
    requestPeak = Math.max(requestPeak, inFlight)
    seen.push(req.url ?? '')
    setTimeout(() => {
      res.writeHead(201, { 'content-type': 'text/plain' })
      res.end('ok')
      inFlight -= 1
    }, HOLD_MS)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('push catcher has no port')

  return {
    origin: `https://127.0.0.1:${address.port}`,
    seen,
    get requestPeak() {
      return requestPeak
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      https.globalAgent.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function readVapidKeys(testApp: TestApp): VapidKeys {
  const parsed: unknown = JSON.parse(readFileSync(join(testApp.dataDir, VAPID_KEYS_FILENAME), 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) throw new Error('vapid keys file is not an object')
  const { publicKey, privateKey } = parsed as Record<string, unknown>
  if (typeof publicKey !== 'string' || typeof privateKey !== 'string') throw new Error('vapid keys file is incomplete')
  return { publicKey, privateKey }
}

/** Production push hook, pointed at this app's generated VAPID pair. */
async function appWithLeadPush(): Promise<TestApp> {
  const testApp = await createTestApp({
    onLeadCreated: (lead) => {
      createLeadPushHook({
        tenant: testApp.tenant,
        appUrl: TEST_APP_URL,
        vapidKeys: readVapidKeys(testApp),
      })(lead)
    },
  })
  return testApp
}

async function intakeUrlFromFunnelList(testApp: TestApp, authorization: string): Promise<string> {
  const res = await testApp.app.request('/api/v1/funnels', { headers: { authorization } })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { funnels: { forms: { intakeUrl: string }[] }[] }
  const intakeUrl = body.funnels[0]?.forms[0]?.intakeUrl
  if (intakeUrl === undefined) throw new Error('funnel list did not include an intake URL')
  return new URL(intakeUrl).pathname
}

async function waitForPosts(catcher: PushCatcher, count: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (catcher.seen.length < count) {
    if (Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('new-lead push fan-out', () => {
  async function withCatcher(run: (catcher: PushCatcher) => Promise<void>): Promise<void> {
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
    // The catcher's certificate is generated for this test. Production send
    // uses web-push's https.request, which verifies the chain unless this is set.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    const catcher = await startPushCatcher()
    try {
      await run(catcher)
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
      await catcher.close()
    }
  }

  it('opens a bounded number of sockets when intake accepts a lead', async () => {
    await withCatcher(async (catcher) => {
      const testApp = await appWithLeadPush()
      const { authorization } = await signedInUser(testApp)
      const keys = subscriptionKeys()
      const endpoints: string[] = []
      for (let index = 0; index < MAX_SUBSCRIPTIONS_PER_ACCOUNT; index += 1) {
        const endpoint = `${catcher.origin}/device/${index}`
        const res = await postSubscription(testApp, authorization, endpoint, keys)
        expect(res.status).toBe(201)
        endpoints.push(endpoint)
      }
      const intakePath = await intakeUrlFromFunnelList(testApp, authorization)

      const submitted = await testApp.app.request(
        intakePath,
        jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
      )
      expect(submitted.status).toBe(201)

      await waitForPosts(catcher, endpoints.length)
      // Hold long enough that every send started together is still open.
      await new Promise((resolve) => setTimeout(resolve, HOLD_MS))

      expect(catcher.seen.toSorted()).toEqual(endpoints.map((endpoint) => new URL(endpoint).pathname).toSorted())
      expect(catcher.requestPeak).toBeLessThanOrEqual(MAX_CONCURRENT_PUSH_SENDS)
    })
  }, 15_000)

  it('opens a bounded number of sockets when a quarantined lead is promoted', async () => {
    await withCatcher(async (catcher) => {
      const testApp = await appWithLeadPush()
      const { authorization } = await signedInUser(testApp)
      const intakePath = await intakeUrlFromFunnelList(testApp, authorization)
      const trapped = await testApp.app.request(
        intakePath,
        jsonPost({ email: 'bot@example.com', [HONEYPOT_FIELD]: 'filled' }),
      )
      expect(trapped.status).toBe(201)

      const keys = subscriptionKeys()
      const endpoints: string[] = []
      for (let index = 0; index < MAX_SUBSCRIPTIONS_PER_ACCOUNT; index += 1) {
        const endpoint = `${catcher.origin}/promoted/${index}`
        const res = await postSubscription(testApp, authorization, endpoint, keys)
        expect(res.status).toBe(201)
        endpoints.push(endpoint)
      }
      expect(catcher.seen).toEqual([])

      const [spam] = await testApp.db.select({ id: leads.id }).from(leads)
      if (spam === undefined) throw new Error('honeypot submission stored no lead')
      const promoted = await testApp.app.request(`/api/v1/leads/${spam.id}/not-spam`, {
        method: 'POST',
        headers: { authorization },
      })
      expect(promoted.status).toBe(200)

      await waitForPosts(catcher, endpoints.length)
      await new Promise((resolve) => setTimeout(resolve, HOLD_MS))

      expect(catcher.seen.toSorted()).toEqual(endpoints.map((endpoint) => new URL(endpoint).pathname).toSorted())
      expect(catcher.requestPeak).toBeLessThanOrEqual(MAX_CONCURRENT_PUSH_SENDS)
    })
  }, 15_000)
})
