import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import { eq, ne } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LOGIN_BASE_DELAY_MS,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_FREE_ATTEMPTS,
  LOGIN_MAX_DELAY_MS,
} from '../src/auth/routes.ts'
import { oauthClients, users } from '../src/db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import { MAX_REGISTERED_CLIENTS } from '../src/oauth/clients.ts'
import { issueTokens } from '../src/oauth/tokens.ts'
import { ADMIN_EMAIL, cleanupTestApps, createTestApp, setupAdmin, withServer, type TestApp } from './support/app.ts'

/**
 * Production registration brake, not the shrunk delays other route tests use.
 * `FailureThrottle` waits at most `LOGIN_MAX_DELAY_MS` and then the request
 * still runs; these tests require a refusal instead, including when many
 * requests from one address are in flight together.
 */
const PRODUCTION_THROTTLE = {
  freeAttempts: LOGIN_FREE_ATTEMPTS,
  baseDelayMs: LOGIN_BASE_DELAY_MS,
  maxDelayMs: LOGIN_MAX_DELAY_MS,
  windowMs: LOGIN_FAILURE_WINDOW_MS,
}

/** Public addresses. The listener is loopback, so `trustProxy` takes these from `X-Forwarded-For`. */
const OPERATOR = '203.0.113.20'
const ATTACKER = '203.0.113.10'

const OPERATOR_REDIRECT = 'https://operator.example/callback'
const ATTACKER_REDIRECT = 'https://attacker.example/callback'

afterEach(async () => {
  await cleanupTestApps()
})

async function dynamicClients(testApp: TestApp) {
  return await testApp.db.select().from(oauthClients).where(ne(oauthClients.clientId, FIRST_PARTY_CLIENT_ID))
}

function registrationBody(name: string, redirectUri: string): string {
  return JSON.stringify({
    redirect_uris: [redirectUri],
    client_name: name,
    token_endpoint_auth_method: 'none',
  })
}

async function registerAt(
  baseUrl: string,
  name: string,
  redirectUri: string,
  address: string,
): Promise<{ status: number; clientId?: string }> {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': address,
    },
    body: registrationBody(name, redirectUri),
  })
  const text = await res.text()
  if (res.status !== 201) return { status: res.status }
  const body = JSON.parse(text) as { client_id?: string }
  return body.client_id === undefined ? { status: res.status } : { status: res.status, clientId: body.client_id }
}

/**
 * Sends a complete registration, then hangs up shortly after. The body is
 * already on the wire; only the connection goes away.
 */
function postAndHangUp(baseUrl: string, hangUpAfterMs: number): Promise<{ status: number | null }> {
  const body = registrationBody('abandoned', ATTACKER_REDIRECT)
  return new Promise((resolve) => {
    const url = new URL('/oauth/register', baseUrl)
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode ?? null }))
      },
    )
    req.on('error', () => resolve({ status: null }))
    req.end(body)
    setTimeout(() => req.destroy(), hangUpAfterMs)
  })
}

describe('dynamic client registration budget', () => {
  it('does not insert a second client when the caller hangs up after spending the address budget', async () => {
    // Capacity is one: the first registration spends it and inserts. The next
    // call from the same peer is refused (or cancelled if a token were still
    // available and the socket went away before the write). Either way the
    // table must still hold only the first client. Both calls share the socket
    // peer, which is the budget key when the proxy header is not trusted.
    const testApp = await createTestApp({
      authTuning: {
        throttle: { freeAttempts: 1, baseDelayMs: 5_000, maxDelayMs: 5_000, windowMs: 60_000 },
      },
    })

    await withServer(testApp, async (baseUrl) => {
      const kept = await registerAt(baseUrl, 'Pending connector', OPERATOR_REDIRECT, OPERATOR)
      expect(kept.status).toBe(201)
      expect(kept.clientId).toBeTruthy()

      await postAndHangUp(baseUrl, 200)

      expect((await dynamicClients(testApp)).map((row) => row.clientId)).toEqual([kept.clientId])
    })
  })

  it('refuses a concurrent burst from one address instead of inserting every request after the delay cap', async () => {
    const testApp = await createTestApp({ trustProxy: true, authTuning: { throttle: PRODUCTION_THROTTLE } })
    const burst = LOGIN_FREE_ATTEMPTS + 7

    await withServer(testApp, async (baseUrl) => {
      const results = await Promise.all(
        Array.from({ length: burst }, (_, index) =>
          registerAt(baseUrl, `burst-${index}`, ATTACKER_REDIRECT, ATTACKER),
        ),
      )

      const created = results.filter((result) => result.status === 201)
      expect(created.length).toBeLessThanOrEqual(LOGIN_FREE_ATTEMPTS)
      expect(results.some((result) => result.status !== 201)).toBe(true)
      expect(await dynamicClients(testApp)).toHaveLength(created.length)
      // A refusal must not be a delayed success: every accepted id is one of the responses.
      expect(new Set((await dynamicClients(testApp)).map((row) => row.clientId))).toEqual(
        new Set(created.map((result) => result.clientId)),
      )
    })
  }, 15_000)

  it('does not delete a pending connector or a client that already holds a token when one address floods registration', async () => {
    const testApp = await createTestApp({ trustProxy: true, authTuning: { throttle: PRODUCTION_THROTTLE } })
    await setupAdmin(testApp)
    const [admin] = await testApp.db.select({ id: users.id }).from(users).where(eq(users.email, ADMIN_EMAIL))
    if (admin === undefined) throw new Error('operator account was not created')

    await withServer(testApp, async (baseUrl) => {
      const pending = await registerAt(baseUrl, 'Pending connector', OPERATOR_REDIRECT, OPERATOR)
      const connected = await registerAt(baseUrl, 'Connected connector', OPERATOR_REDIRECT, OPERATOR)
      expect(pending.status).toBe(201)
      expect(connected.status).toBe(201)
      if (pending.clientId === undefined || connected.clientId === undefined) {
        throw new Error('registration did not return a client id')
      }
      // A grant, not a secret: the row is what makes this client ineligible for eviction.
      await issueTokens(testApp.tenant, {
        clientId: connected.clientId,
        userId: admin.id,
        resource: null,
        scope: 'mcp',
      })

      const flood = await Promise.all(
        Array.from({ length: MAX_REGISTERED_CLIENTS }, (_, index) =>
          registerAt(baseUrl, `flood-${index}`, ATTACKER_REDIRECT, ATTACKER),
        ),
      )

      const attackerCreated = flood.filter((result) => result.status === 201)
      const floodRows = (await dynamicClients(testApp)).filter((row) => row.clientName?.startsWith('flood-'))
      const ids = (await testApp.db.select().from(oauthClients)).map((row) => row.clientId)
      // Soft, so a run reports the insert, the eviction, and the lost consent page together.
      expect.soft(attackerCreated.length).toBeLessThanOrEqual(LOGIN_FREE_ATTEMPTS)
      expect.soft(floodRows).toHaveLength(attackerCreated.length)
      expect.soft(floodRows.length).toBeLessThanOrEqual(LOGIN_FREE_ATTEMPTS)
      expect.soft(ids).toContain(FIRST_PARTY_CLIENT_ID)
      expect.soft(ids).toContain(pending.clientId)
      expect.soft(ids).toContain(connected.clientId)

      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const authorize = await fetch(
        `${baseUrl}/oauth/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: pending.clientId,
          redirect_uri: OPERATOR_REDIRECT,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'pending-connector',
        })}`,
      )
      expect(authorize.status).toBe(200)
      expect(await authorize.text()).toContain('Pending connector')
    })
  }, 20_000)
})
