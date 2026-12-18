import { execFileSync } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import dns from 'node:dns'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desc } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { leads, pushSubscriptions } from '../src/db/schema.ts'
import { HONEYPOT_FIELD } from '../src/intake/payload.ts'
import { loadOrCreateVapidKeys } from '../src/push/keys.ts'
import { sendNewLeadPush, type PushDeps } from '../src/push/service.ts'
import { listSubscriptions } from '../src/push/subscriptions.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

/**
 * What the sink answers with. The caller who filed the lead must not see it:
 * the push response stays on the server that was contacted.
 */
const SINK_BODY = 'philo-ssrf-sink'

/**
 * A documentation address (RFC 5737). A single-address lookup of the rebinding
 * name answers with this, which is not loopback, private, or link-local. The
 * connection lookup (`{ all: true }`, which Node uses for happy eyeballs)
 * lists a loopback address first, so the documentation address is never dialed.
 */
const DOCUMENTATION_ADDRESS = '192.0.2.1'

const REBIND_HOST = 'rebind.example'
const RESOLVED_LOOPBACK_HOST = 'internal.example'

interface PushKeys {
  p256dh: string
  auth: string
}

interface Outbound {
  method: string | undefined
  url: string | undefined
  host: string | undefined
  /** True when the request carries a VAPID Authorization header. The header value is not kept. */
  vapidAuthorization: boolean
  bodyBytes: number
}

interface Sink {
  hits: Outbound[]
  /** IPv4 loopback listener. Also receives 0.0.0.0 and IPv4-mapped loopback. */
  v4Port: number
  /** Second loopback address, for a name that resolves there. */
  altPort: number
  /** IPv6 loopback listener. */
  v6Port: number
}

const tempDirs: string[] = []
let tlsMaterial: { key: Buffer; cert: Buffer } | undefined
let previousTlsReject: string | undefined

const originalLookup = dns.lookup
const originalPromiseLookup = dns.promises.lookup.bind(dns.promises)

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'philo-ssrf-cert-'))
  tempDirs.push(dir)
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=localhost'],
    { stdio: 'ignore' },
  )
  tlsMaterial = { key: readFileSync(keyPath), cert: readFileSync(certPath) }
  // web-push verifies the certificate. This sink's certificate is generated
  // here and is not in the trust store; without this the POST dies in the
  // handshake and the test never sees it. Node reads the variable when the
  // connection is made (lib/internal/options.js getAllowUnauthorized).
  previousTlsReject = process.env['NODE_TLS_REJECT_UNAUTHORIZED']
  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0'
})

afterEach(async () => {
  await cleanupTestApps()
  dns.lookup = originalLookup
  dns.promises.lookup = originalPromiseLookup
})

afterAll(() => {
  if (previousTlsReject === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED']
  else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = previousTlsReject
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function browserKeys(): PushKeys {
  const curve = createECDH('prime256v1')
  curve.generateKeys()
  return {
    p256dh: curve.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

function authed(authorization: string, body: unknown): RequestInit {
  return { ...jsonPost(body), headers: { ...jsonPost(body).headers, authorization } }
}

function pushDeps(testApp: TestApp): PushDeps {
  return {
    tenant: testApp.tenant,
    appUrl: TEST_APP_URL,
    vapidKeys: loadOrCreateVapidKeys(testApp.dataDir).keys,
  }
}

async function store(testApp: TestApp, userId: number, endpoint: string, keys: PushKeys): Promise<void> {
  await testApp.db.insert(pushSubscriptions).values({ userId, endpoint, p256dh: keys.p256dh, auth: keys.auth })
}

async function openSink(): Promise<Sink & { close: () => Promise<void> }> {
  const hits: Outbound[] = []
  const v4 = await listen('127.0.0.1', hits)
  const alt = await listen('127.0.0.2', hits)
  const v6 = await listen('::1', hits)
  return {
    hits,
    v4Port: v4.port,
    altPort: alt.port,
    v6Port: v6.port,
    close: () => Promise.all([v4.close(), alt.close(), v6.close()]).then(() => undefined),
  }
}

async function listen(host: string, hits: Outbound[]): Promise<{ port: number; close: () => Promise<void> }> {
  if (tlsMaterial === undefined) throw new Error('tls material was not generated')
  const server = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, (req, res) => {
    record(req, res, hits)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, host, () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error(`sink did not bind on ${host}`)
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      }),
  }
}

function record(req: IncomingMessage, res: ServerResponse, hits: Outbound[]): void {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const authorization = req.headers.authorization
    hits.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      vapidAuthorization: typeof authorization === 'string' && authorization.startsWith('vapid t='),
      bodyBytes: Buffer.concat(chunks).length,
    })
    res.writeHead(201, { 'content-type': 'text/plain' })
    res.end(SINK_BODY)
  })
}

interface ResolvedHost {
  /** What `dns.lookup` returns when `all` is not set. */
  single: { address: string; family: number }
  /** What `dns.lookup` returns when `all` is set, in the order the connection tries them. */
  all: dns.LookupAddress[]
}

/**
 * Answers getaddrinfo for the names this file owns. The callback lookup and
 * `dns.promises.lookup` both use `hosts`; every other name goes to the real
 * resolver. Node connects through `dns.lookup` (`lib/net.js` lookupAndConnect),
 * with `{ all: true }` when happy eyeballs is on, so the dial uses this table.
 */
function answerFrom(hosts: Record<string, ResolvedHost>): void {
  const fromTable = (
    hostname: string,
    all: boolean,
  ): { address: string; family: number } | dns.LookupAddress[] | undefined => {
    const row = hosts[hostname]
    if (row === undefined) return undefined
    return all ? row.all : row.single
  }

  dns.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    let all = false
    let cb = callback
    if (typeof options === 'function') {
      cb = options
    } else if (typeof options === 'object' && options !== null && 'all' in options) {
      all = options.all === true
    }
    const found = fromTable(hostname, all)
    if (found === undefined || typeof cb !== 'function') {
      return originalLookup(hostname, options as never, callback as never)
    }
    if (Array.isArray(found)) cb(null, found)
    else cb(null, found.address, found.family)
    return undefined
  }) as typeof dns.lookup

  dns.promises.lookup = ((hostname: string, options?: unknown) => {
    const all = typeof options === 'object' && options !== null && 'all' in options && options.all === true
    const found = fromTable(hostname, all)
    if (found === undefined) return originalPromiseLookup(hostname, options as never)
    return Promise.resolve(found)
  }) as typeof dns.promises.lookup
}

describe('push subscription SSRF', async () => {
  const keys = browserKeys()

  it('does not let a non-admin point a new lead at a loopback push endpoint', async () => {
    const sink = await openSink()
    try {
      // createLeadPushHook calls sendNewLeadPush and drops the promise. This
      // hook is that call, with the promise kept so the assertion can wait.
      const { testApp, settled } = await startApp()

      await setupAdmin(testApp)
      const authorization = await operatorAuth(testApp, await createPerson(testApp))
      // Settings are admin-only. This token is a signed-in non-admin.
      const settings = await testApp.app.request('/api/v1/settings/email', { headers: { authorization } })
      expect(settings.status).toBe(403)

      const funnels = await testApp.app.request('/api/v1/funnels', { headers: { authorization } })
      expect(funnels.status).toBe(200)
      const listed = (await funnels.json()) as { funnels: { forms: { intakeUrl: string }[] }[] }
      const intakeUrl = listed.funnels[0]?.forms[0]?.intakeUrl
      expect(intakeUrl).toEqual(expect.stringMatching(/\/api\/intake\/[^/]+$/))

      const endpoint = `https://127.0.0.1:${sink.v4Port}/internal/action?mutate=1`
      const subscribed = await testApp.app.request(
        '/api/v1/push/subscriptions',
        authed(authorization, { endpoint, keys }),
      )
      const intake = await testApp.app.request(
        new URL(intakeUrl ?? 'http://localhost/missing').pathname,
        jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
      )
      const intakeText = await intake.text()
      await settled()

      expect({
        subscriptionStatus: subscribed.status,
        stored: (await listSubscriptions(testApp.db)).map((row) => row.endpoint),
        intakeStatus: intake.status,
        intakeBody: intakeText,
        outbound: sink.hits,
      }).toEqual({
        subscriptionStatus: 400,
        stored: [],
        intakeStatus: 201,
        intakeBody: JSON.stringify({ ok: true }),
        outbound: [],
      })
    } finally {
      await sink.close()
    }
  })

  it('does not request a loopback endpoint that was already stored when a lead is accepted', async () => {
    const sink = await openSink()
    try {
      const { testApp, settled } = await startApp()
      await setupAdmin(testApp)
      const userId = await createPerson(testApp)
      const endpoints = [
        `https://127.0.0.1:${sink.v4Port}/stored?via=row`,
        `https://127.0.0.2:${sink.altPort}/other-loopback`,
        `https://localhost:${sink.v4Port}/by-name?loopback=1`,
        `https://[::1]:${sink.v6Port}/v6`,
        `https://[::ffff:127.0.0.1]:${sink.v4Port}/mapped`,
        `https://0.0.0.0:${sink.v4Port}/unspecified`,
      ]
      for (const endpoint of endpoints) await store(testApp, userId, endpoint, keys)

      const intake = await testApp.app.request(
        `/api/intake/${defaultFormKey(testApp)}`,
        jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
      )
      expect(intake.status).toBe(201)
      await settled()
      expect(sink.hits).toEqual([])
    } finally {
      await sink.close()
    }
  })

  it('does not request a stored loopback endpoint when a quarantined lead is promoted', async () => {
    const sink = await openSink()
    try {
      const { testApp, settled } = await startApp()
      const authorization = await setupAdmin(testApp)
      const userId = await createPerson(testApp)
      await store(testApp, userId, `https://127.0.0.1:${sink.v4Port}/promoted?mutate=1`, keys)

      const filed = await testApp.app.request(
        `/api/intake/${defaultFormKey(testApp)}`,
        jsonPost({ name: 'Bot', email: 'bot@example.com', [HONEYPOT_FIELD]: 'filled' }),
      )
      expect(filed.status).toBe(201)
      await settled()
      expect(sink.hits).toEqual([])

      const [lead] = await testApp.db.select({ id: leads.id }).from(leads).orderBy(desc(leads.id)).limit(1)
      if (lead === undefined) throw new Error('spam intake stored no lead')
      const promoted = await testApp.app.request(
        `/api/v1/leads/${lead.id}/not-spam`,
        jsonPost({}, { authorization }),
      )
      const promotedText = await promoted.text()
      await settled()

      expect(promoted.status).toBe(200)
      expect(promotedText).not.toContain(SINK_BODY)
      expect(sink.hits).toEqual([])
    } finally {
      await sink.close()
    }
  })

  it('refuses a hostname that resolves to a loopback address, including on send', async () => {
    answerFrom({
      [RESOLVED_LOOPBACK_HOST]: {
        single: { address: '127.0.0.2', family: 4 },
        all: [{ address: '127.0.0.2', family: 4 }],
      },
    })
    const sink = await openSink()
    try {
      const { testApp, settled } = await startApp()
      const authorization = await setupAdmin(testApp)
      const endpoint = `https://${RESOLVED_LOOPBACK_HOST}:${sink.altPort}/resolved`
      const subscribed = await testApp.app.request(
        '/api/v1/push/subscriptions',
        authed(authorization, { endpoint, keys }),
      )
      // A row saved ahead of the check — or accepted by a check that does not
      // resolve — must still not be dialed when the lead is pushed.
      if ((await listSubscriptions(testApp.db)).length === 0) await store(testApp, await createPerson(testApp), endpoint, keys)
      const intake = await testApp.app.request(
        `/api/intake/${defaultFormKey(testApp)}`,
        jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
      )
      expect(intake.status).toBe(201)
      await settled()
      expect({ subscriptionStatus: subscribed.status, outbound: sink.hits }).toEqual({
        subscriptionStatus: 400,
        outbound: [],
      })
    } finally {
      await sink.close()
    }
  })

  it('does not connect when a later lookup of the same hostname returns a loopback address', async () => {
    // A check that calls dns.lookup once, without `{ all: true }`, sees only
    // the documentation address. Node then looks the name up again with
    // `{ all: true }` and dials the first address (lib/net.js
    // lookupAndConnectMultiple). That answer is loopback and is listed first,
    // so the documentation address is never dialed.
    answerFrom({
      [REBIND_HOST]: {
        single: { address: DOCUMENTATION_ADDRESS, family: 4 },
        all: [
          { address: '127.0.0.1', family: 4 },
          { address: DOCUMENTATION_ADDRESS, family: 4 },
        ],
      },
    })
    const sink = await openSink()
    try {
      const { testApp, settled } = await startApp()
      const authorization = await setupAdmin(testApp)
      const endpoint = `https://${REBIND_HOST}:${sink.v4Port}/rebind?x=1`
      const subscribed = await testApp.app.request(
        '/api/v1/push/subscriptions',
        authed(authorization, { endpoint, keys }),
      )
      if ((await listSubscriptions(testApp.db)).length === 0) await store(testApp, await createPerson(testApp), endpoint, keys)
      const intake = await testApp.app.request(
        `/api/intake/${defaultFormKey(testApp)}`,
        jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
      )
      expect(intake.status).toBe(201)
      await settled()
      expect({ subscriptionStatus: subscribed.status, outbound: sink.hits }).toEqual({
        subscriptionStatus: 400,
        outbound: [],
      })
    } finally {
      await sink.close()
    }
  })

  it.each([
    ['loopback', 'https://127.0.0.1/push'],
    ['another loopback', 'https://127.255.255.254/push'],
    ['unspecified', 'https://0.0.0.0/push'],
    ['localhost', 'https://localhost/push'],
    ['ipv6 loopback', 'https://[::1]/push'],
    ['ipv4-mapped loopback', 'https://[::ffff:127.0.0.1]/push'],
    ['private 10/8', 'https://10.1.2.3/push'],
    ['private 172.16/12', 'https://172.16.0.1/push'],
    ['private 172.31/12', 'https://172.31.255.254/push'],
    ['private 192.168/16', 'https://192.168.1.10/push'],
    ['link-local', 'https://169.254.1.1/push'],
    ['metadata', 'https://169.254.169.254/latest/meta-data'],
    ['ipv4-mapped metadata', 'https://[::ffff:169.254.169.254]/latest/meta-data'],
    ['ipv4-mapped private', 'https://[::ffff:10.1.2.3]/push'],
    ['unique-local ipv6', 'https://[fd00::1]/push'],
    ['ipv6 link-local', 'https://[fe80::1]/push'],
  ])('refuses a %s endpoint before storing it', async (_label, endpoint) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request('/api/v1/push/subscriptions', authed(authorization, { endpoint, keys }))

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_subscription' })
    expect(await listSubscriptions(testApp.db)).toEqual([])
  })

  it('still stores a public https push endpoint', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const endpoint = 'https://push.example.com/wpush/v2/device'
    const res = await testApp.app.request('/api/v1/push/subscriptions', authed(authorization, { endpoint, keys }))
    expect(res.status).toBe(201)
    expect((await listSubscriptions(testApp.db)).map((row) => row.endpoint)).toEqual([endpoint])
  })
})

async function startApp(): Promise<{ testApp: TestApp; settled: () => Promise<void> }> {
  let pending: Promise<void> = Promise.resolve()
  let testApp!: TestApp
  testApp = await createTestApp({
    onLeadCreated: (lead) => {
      pending = sendNewLeadPush(pushDeps(testApp), lead.id)
    },
  })
  return { testApp, settled: () => pending }
}
