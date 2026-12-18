import { createHash, randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from '../src/auth/password.ts'
import type { AuthTuning } from '../src/auth/routes.ts'
import { accountLinks, authorizationCodes, users } from '../src/db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import { issueTokens } from '../src/oauth/tokens.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createPerson,
  createTestApp,
  operatorAuth,
  setupAdmin,
  withServer,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/**
 * The per-account delay is what stops a stolen bearer token from guessing the
 * password. `waitOut()` returns false when the caller disconnects, and every check
 * below must then stop before it verifies a password or writes anything.
 * Disconnecting during the delay is the whole attack: the guess must not land,
 * and the attempt must stay on the books so the next guess still waits.
 *
 * The sign-in dialog already bails out after the delay. These tests hold it to
 * that, and hold the other delayed writes to the same rule.
 */

const BASE_DELAY_MS = 1_000
/** Long enough that the handler is inside the delay, and short of the delay itself. */
const ABORT_DURING_DELAY_MS = 250
/** Past the full delay plus a hash, so a check that ignores the disconnect has committed. */
const WAIT_FOR_LEFTOVER_WORK_MS = BASE_DELAY_MS + 500
/** Two counted attempts: base, then double. A reset, or a disconnect that never arrived, stays at base. */
const COUNTED_DELAY_MS = BASE_DELAY_MS * 2

const NEXT_PASSWORD = 'placeholder-next-password'
const TAKEN_OVER_EMAIL = 'taken-over@example.com'
const REDIRECT_URI = `${TEST_APP_URL}/auth/callback`

const SLOW_THROTTLE: AuthTuning = {
  throttle: {
    freeAttempts: 0,
    baseDelayMs: BASE_DELAY_MS,
    maxDelayMs: 30_000,
    windowMs: 15 * 60 * 1000,
  },
}

function jsonInit(method: string, body: unknown, authorization?: string): RequestInit {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (authorization !== undefined) headers.authorization = authorization
  return { method, headers, body: JSON.stringify(body) }
}

function formInit(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
    body: new URLSearchParams(fields).toString(),
  }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function authorizeFields(challenge: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: 'code',
    client_id: FIRST_PARTY_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'openid operator',
    state: 'pwa-state',
    ...extra,
  }
}

/** Close the socket while the server is inside its delay. A finished response means the delay never held. */
async function disconnectDuringDelay(url: string, init: RequestInit): Promise<void> {
  const controller = new AbortController()
  let settled = false
  const pending = fetch(url, { ...init, signal: controller.signal }).then(
    (response) => {
      settled = true
      throw new Error(`request finished with ${response.status} before the delay elapsed`)
    },
    (error: unknown) => {
      settled = true
      if (error instanceof Error && error.name === 'AbortError') return
      throw error
    },
  )
  await new Promise((resolve) => setTimeout(resolve, ABORT_DURING_DELAY_MS))
  if (!settled) controller.abort()
  await pending
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The next attempt on a key that was counted and not reset waits out the doubled delay. */
async function expectStillDelayed(run: () => Promise<Response>): Promise<Response> {
  const started = performance.now()
  const response = await run()
  expect(performance.now() - started).toBeGreaterThan(COUNTED_DELAY_MS - 200)
  return response
}

async function storedAccount(testApp: TestApp, userId: number): Promise<{ email: string; passwordHash: string }> {
  const [row] = await testApp.db
    .select({ email: users.email, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
  if (row === undefined) throw new Error('account missing')
  return row
}

async function codeCount(testApp: TestApp): Promise<number> {
  return (await testApp.db.select({ codeHash: authorizationCodes.codeHash }).from(authorizationCodes)).length
}

describe('cancelled delay must not check or change an account password', () => {
  it('does not apply an email change when the caller disconnects during the delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })
    const authorization = await setupAdmin(testApp)
    const userId = (await testApp.db.select({ id: users.id }).from(users))[0]!.id

    await withServer(testApp, async (baseUrl) => {
      await disconnectDuringDelay(
        `${baseUrl}/api/v1/account`,
        jsonInit('PATCH', { email: TAKEN_OVER_EMAIL, currentPassword: ADMIN_PASSWORD }, authorization),
      )
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)

      expect((await storedAccount(testApp, userId)).email).toBe(ADMIN_EMAIL)

      const probe = await expectStillDelayed(() =>
        fetch(
          `${baseUrl}/api/v1/account`,
          jsonInit('PATCH', { email: 'other@example.com', currentPassword: 'placeholder-wrong-password' }, authorization),
        ),
      )
      expect(probe.status).toBe(400)
      expect((await storedAccount(testApp, userId)).email).toBe(ADMIN_EMAIL)
    })
  }, 20_000)

  it('does not change the password or drop other sessions when the caller disconnects during the delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })
    const authorization = await setupAdmin(testApp)
    const userId = (await testApp.db.select({ id: users.id }).from(users))[0]!.id
    const elsewhere = await issueTokens(
      testApp.tenant,
      { clientId: FIRST_PARTY_CLIENT_ID, userId, resource: null, scope: 'openid operator' },
      new Date(Date.now() - 5000),
    )
    const hashBefore = (await storedAccount(testApp, userId)).passwordHash

    await withServer(testApp, async (baseUrl) => {
      await disconnectDuringDelay(
        `${baseUrl}/api/v1/account/password`,
        jsonInit('POST', { currentPassword: ADMIN_PASSWORD, newPassword: NEXT_PASSWORD }, authorization),
      )
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)

      const thisSession = await fetch(`${baseUrl}/api/v1/account`, { headers: { authorization } })
      expect(thisSession.status).toBe(200)
      const otherSession = await fetch(`${baseUrl}/api/v1/account`, {
        headers: { authorization: `Bearer ${elsewhere.accessToken}` },
      })
      expect(otherSession.status).toBe(200)
      const stored = await storedAccount(testApp, userId)
      expect(stored.passwordHash === hashBefore).toBe(true)
      expect(await verifyPassword(stored.passwordHash, ADMIN_PASSWORD)).toBe(true)
      expect(await verifyPassword(stored.passwordHash, NEXT_PASSWORD)).toBe(false)

      const probe = await expectStillDelayed(() =>
        fetch(
          `${baseUrl}/api/v1/account/password`,
          jsonInit('POST', { currentPassword: 'placeholder-wrong-password', newPassword: NEXT_PASSWORD }, authorization),
        ),
      )
      expect(probe.status).toBe(400)
      expect((await storedAccount(testApp, userId)).passwordHash === hashBefore).toBe(true)
    })
  }, 20_000)

  it('does not sign anyone in when the caller disconnects during the sign-in delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })
    await setupAdmin(testApp)

    await withServer(testApp, async (baseUrl) => {
      const before = await codeCount(testApp)
      await disconnectDuringDelay(
        `${baseUrl}/oauth/authorize`,
        formInit({
          ...authorizeFields(pkce().challenge),
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
          approve: '1',
        }),
      )
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)
      expect(await codeCount(testApp)).toBe(before)

      const started = performance.now()
      const probe = await fetch(
        `${baseUrl}/oauth/authorize`,
        formInit({
          ...authorizeFields(pkce().challenge),
          email: ADMIN_EMAIL,
          password: 'placeholder-wrong-password',
          approve: '1',
        }),
      )
      expect(performance.now() - started).toBeGreaterThan(COUNTED_DELAY_MS - 200)
      expect(probe.status).toBe(401)
      expect(await codeCount(testApp)).toBe(before)
    })
  }, 20_000)

  it('does not create the first account when the caller disconnects during the setup delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })

    await withServer(testApp, async (baseUrl) => {
      await disconnectDuringDelay(
        `${baseUrl}/oauth/authorize`,
        formInit({
          ...authorizeFields(pkce().challenge),
          setup: '1',
          name: 'Owner',
          email: 'owner@example.com',
          password: ADMIN_PASSWORD,
          approve: '1',
        }),
      )
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)
      expect(await testApp.db.select({ id: users.id }).from(users)).toHaveLength(0)

      const probe = await expectStillDelayed(() =>
        fetch(
          `${baseUrl}/oauth/authorize`,
          formInit({
            ...authorizeFields(pkce().challenge),
            setup: '1',
            name: 'Owner',
            email: 'owner@example.com',
            password: 'short',
            approve: '1',
          }),
        ),
      )
      // A short password is refused after the delay, and still creates nothing.
      expect(probe.status).toBe(400)
      expect(await testApp.db.select({ id: users.id }).from(users)).toHaveLength(0)
    })
  }, 20_000)

  // Registration has no delay to cut short: it refuses over a per-address budget,
  // and oauth-registration-delay.test.ts covers a hang-up before the insert.

  it('does not accept an invite when the caller disconnects during the delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })
    const admin = await setupAdmin(testApp)
    const created = await testApp.app.request(
      '/api/v1/users',
      jsonInit('POST', { email: 'sam@example.com', role: 'user' }, admin),
    )
    expect(created.status).toBe(201)
    const { user, inviteUrl } = (await created.json()) as { user: { id: number }; inviteUrl: string }
    const hashBefore = (await storedAccount(testApp, user.id)).passwordHash
    const linkPath = new URL(inviteUrl).pathname

    await withServer(testApp, async (baseUrl) => {
      await disconnectDuringDelay(
        `${baseUrl}${linkPath}`,
        formInit({ name: 'Sam', password: NEXT_PASSWORD }),
      )
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)

      const stored = await storedAccount(testApp, user.id)
      expect(stored.passwordHash === hashBefore).toBe(true)
      expect(await verifyPassword(stored.passwordHash, NEXT_PASSWORD)).toBe(false)
      const [link] = await testApp.db.select({ usedAt: accountLinks.usedAt }).from(accountLinks)
      expect(link?.usedAt).toBeNull()

      const probe = await expectStillDelayed(() =>
        fetch(`${baseUrl}${linkPath}`, formInit({ name: 'Sam', password: 'short' })),
      )
      expect(probe.status).toBe(400)
      expect((await storedAccount(testApp, user.id)).passwordHash === hashBefore).toBe(true)
      const [still] = await testApp.db.select({ usedAt: accountLinks.usedAt }).from(accountLinks)
      expect(still?.usedAt).toBeNull()
    })
  }, 20_000)

  it('does not reset a password or revoke sessions when the caller disconnects during the delay', async () => {
    const testApp = await createTestApp({ authTuning: SLOW_THROTTLE })
    const admin = await setupAdmin(testApp)
    const userId = await createPerson(testApp, { email: 'sam@example.com' })
    const currentHash = await hashPassword(ADMIN_PASSWORD)
    await testApp.db.update(users).set({ passwordHash: currentHash }).where(eq(users.id, userId))
    const issued = await testApp.app.request(`/api/v1/users/${userId}/reset-link`, jsonInit('POST', {}, admin))
    expect(issued.status).toBe(200)
    const { resetUrl } = (await issued.json()) as { resetUrl: string }
    const linkPath = new URL(resetUrl).pathname
    const session = await operatorAuth(testApp, userId)

    await withServer(testApp, async (baseUrl) => {
      await disconnectDuringDelay(`${baseUrl}${linkPath}`, formInit({ password: NEXT_PASSWORD }))
      await sleep(WAIT_FOR_LEFTOVER_WORK_MS)

      const stillIn = await fetch(`${baseUrl}/api/v1/account`, { headers: { authorization: session } })
      expect(stillIn.status).toBe(200)
      const stored = await storedAccount(testApp, userId)
      expect(stored.passwordHash === currentHash).toBe(true)
      expect(await verifyPassword(stored.passwordHash, ADMIN_PASSWORD)).toBe(true)
      expect(await verifyPassword(stored.passwordHash, NEXT_PASSWORD)).toBe(false)
      const [link] = await testApp.db
        .select({ usedAt: accountLinks.usedAt })
        .from(accountLinks)
        .where(eq(accountLinks.purpose, 'reset'))
      expect(link?.usedAt).toBeNull()

      const probe = await expectStillDelayed(() =>
        fetch(`${baseUrl}${linkPath}`, formInit({ password: 'short' })),
      )
      expect(probe.status).toBe(400)
      expect((await storedAccount(testApp, userId)).passwordHash === currentHash).toBe(true)
    })
  }, 20_000)
})
