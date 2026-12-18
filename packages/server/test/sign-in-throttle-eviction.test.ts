import { afterEach, describe, expect, it, vi } from 'vitest'
import { FIRST_PARTY_CLIENT_ID, firstPartyRedirectUri } from '../src/oauth/first-party.ts'
import {
  LOGIN_BASE_DELAY_MS,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_FREE_ATTEMPTS,
  LOGIN_MAX_DELAY_MS,
} from '../src/auth/routes.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createTestApp,
  setupAdmin,
  withServer,
  type TestApp,
} from './support/app.ts'

/**
 * More distinct emails than the sign-in tracker's cap (1024 live windows).
 * Past that cap the oldest window is discarded even while it is still inside
 * its interval, which is what these tests refuse to allow.
 */
const FLOOD_EMAILS = 1100

const FULL_PASSWORD = 'not-the-right-one'
const SHORT_PASSWORD = 'too-short'
const CHALLENGE = 'a'.repeat(43)

interface DelayCapture {
  ms: number | null
  held: boolean
  release: () => void
}

const observed = vi.hoisted(() => ({
  realVerify: false,
  verifies: 0,
  hashes: 0,
  capture: null as DelayCapture | null,
}))

vi.mock('../src/auth/rate-limit.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/rate-limit.ts')>()
  return {
    ...actual,
    waitOut: (ms: number, signal: AbortSignal) => {
      const capture = observed.capture
      if (capture === null) return Promise.resolve(!signal.aborted)
      capture.ms = ms
      if (ms <= 0) return Promise.resolve(!signal.aborted)
      capture.held = true
      return new Promise<boolean>((resolve) => {
        const onAbort = () => {
          capture.held = false
          resolve(false)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        capture.release = () => {
          signal.removeEventListener('abort', onAbort)
          capture.held = false
          resolve(!signal.aborted)
        }
      })
    },
  }
})

vi.mock('../src/auth/password.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/password.ts')>()
  return {
    ...actual,
    hashPassword: async (password: string) => {
      observed.hashes += 1
      return actual.hashPassword(password)
    },
    verifyPassword: async (passwordHash: string, password: string) => {
      observed.verifies += 1
      if (!observed.realVerify) return false
      return actual.verifyPassword(passwordHash, password)
    },
  }
})

afterEach(async () => {
  observed.realVerify = false
  observed.verifies = 0
  observed.hashes = 0
  observed.capture = null
  await cleanupTestApps()
})

async function tunedApp(trustProxy = false): Promise<TestApp> {
  return await createTestApp({
    trustProxy,
    authTuning: {
      throttle: {
        windowMs: LOGIN_FAILURE_WINDOW_MS,
        freeAttempts: LOGIN_FREE_ATTEMPTS,
        baseDelayMs: LOGIN_BASE_DELAY_MS,
        maxDelayMs: LOGIN_MAX_DELAY_MS,
      },
    },
  })
}

function authorizeFields(email: string, password: string, extra: Record<string, string> = {}): string {
  return new URLSearchParams({
    response_type: 'code',
    client_id: FIRST_PARTY_CLIENT_ID,
    redirect_uri: firstPartyRedirectUri(TEST_APP_URL),
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    scope: 'openid operator',
    state: 'state',
    email,
    password,
    ...extra,
  }).toString()
}

function authorizeInit(email: string, password: string, extra: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
    body: authorizeFields(email, password, extra),
  }
}

/** Documentation address (RFC 5737), never a network that belongs to someone. */
function documentationAddress(host: number): string {
  return `203.0.113.${host}`
}

/**
 * Runs one request with the throttle delay observed.
 *
 * A positive delay is held until the assertions have seen that the password
 * hash has not started, then released. That fails a fix which computes a wait
 * and then hashes without awaiting it, and a fix which drops the live window
 * and therefore waits zero.
 */
async function withDelay(run: () => Promise<Response>): Promise<{ ms: number; response: Response }> {
  const capture: DelayCapture = { ms: null, held: false, release: () => {} }
  observed.capture = capture
  const verifiesBefore = observed.verifies
  const hashesBefore = observed.hashes
  const pending = run()
  try {
    await vi.waitFor(() => {
      if (capture.ms === null) throw new Error('the request never reached the throttle delay')
    })
    if (capture.ms === null) throw new Error('the request never reached the throttle delay')
    const ms = capture.ms
    if (ms >= LOGIN_BASE_DELAY_MS) {
      expect(capture.held, 'password work must wait out the throttle delay').toBe(true)
      expect(observed.verifies, 'password verify started before the throttle delay').toBe(verifiesBefore)
      expect(observed.hashes, 'password hash started before the throttle delay').toBe(hashesBefore)
    }
    capture.release()
    return { ms, response: await pending }
  } finally {
    capture.release()
    observed.capture = null
    await pending.catch(() => undefined)
  }
}

async function expectDelayed(run: () => Promise<Response>): Promise<Response> {
  const { ms, response } = await withDelay(run)
  expect(ms, `response status ${response.status}`).toBeGreaterThanOrEqual(LOGIN_BASE_DELAY_MS)
  return response
}

async function drain(response: Response): Promise<void> {
  await response.body?.cancel()
}

async function floodSignIns(testApp: TestApp): Promise<void> {
  for (let i = 0; i < FLOOD_EMAILS; i += 1) {
    const res = await testApp.app.request(
      '/oauth/authorize',
      authorizeInit(`flood-${i}@example.com`, SHORT_PASSWORD),
    )
    expect(res.status).toBe(401)
    await drain(res)
  }
}

describe('sign-in throttle windows survive a flood of other emails', () => {
  it('still waits before checking a password from the same address', async () => {
    const testApp = await tunedApp()
    await setupAdmin(testApp)

    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
      const verifiesBefore = observed.verifies
      const { ms, response } = await withDelay(async () =>
        testApp.app.request('/oauth/authorize', authorizeInit(ADMIN_EMAIL, FULL_PASSWORD)),
      )
      expect(ms).toBe(0)
      expect(response.status).toBe(401)
      expect(observed.verifies).toBe(verifiesBefore + 1)
      await drain(response)
    }

    const firstPaid = await expectDelayed(async () =>
      testApp.app.request('/oauth/authorize', authorizeInit(ADMIN_EMAIL, FULL_PASSWORD)),
    )
    expect(firstPaid.status).toBe(401)
    await drain(firstPaid)

    for (let i = 0; i < FLOOD_EMAILS; i += 1) {
      const filler = await testApp.app.request(
        '/oauth/authorize',
        authorizeInit(`flood-${i}@example.com`, SHORT_PASSWORD),
      )
      expect(filler.status).toBe(401)
      await drain(filler)
      if ((i + 1) % 4 !== 0) continue
      const guess = await expectDelayed(async () =>
        testApp.app.request('/oauth/authorize', authorizeInit(ADMIN_EMAIL, FULL_PASSWORD)),
      )
      expect(guess.status).toBe(401)
      await drain(guess)
    }
  }, 120_000)

  it('still waits before checking one email when each guess comes from a new address', async () => {
    const testApp = await tunedApp(true)
    await setupAdmin(testApp)

    await withServer(testApp, async (baseUrl) => {
      const post = (host: number, email: string, password: string) =>
        fetch(`${baseUrl}/oauth/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            origin: TEST_PUBLIC_BASE_URL,
            'x-forwarded-for': documentationAddress(host),
          },
          body: authorizeFields(email, password),
        })

      for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
        const { ms, response } = await withDelay(async () => post(i + 1, ADMIN_EMAIL, FULL_PASSWORD))
        expect(ms).toBe(0)
        expect(response.status).toBe(401)
        await drain(response)
      }

      for (let i = 0; i < FLOOD_EMAILS; i += 1) {
        const filler = await post(20, `flood-${i}@example.com`, SHORT_PASSWORD)
        expect(filler.status).toBe(401)
        await drain(filler)
      }

      observed.realVerify = true
      const signedIn = await expectDelayed(async () => post(21, ADMIN_EMAIL, ADMIN_PASSWORD))
      expect(signedIn.status).toBe(302)
      expect(signedIn.headers.get('location')).toContain('code=')
    })
  }, 120_000)

  it('still waits before hashing a new password on setup or an invite link', async () => {
    const testApp = await tunedApp()

    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
      const { ms, response } = await withDelay(async () =>
        testApp.app.request(
          '/oauth/authorize',
          authorizeInit(`owner-${i}@example.com`, SHORT_PASSWORD, { setup: '1' }),
        ),
      )
      expect(ms).toBe(0)
      expect(response.status).toBe(400)
    }
    const setupPaid = await expectDelayed(async () =>
      testApp.app.request(
        '/oauth/authorize',
        authorizeInit('owner@example.com', SHORT_PASSWORD, { setup: '1' }),
      ),
    )
    expect(setupPaid.status).toBe(400)

    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
      const { ms, response } = await withDelay(async () =>
        testApp.app.request('/oauth/link/not-a-token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
          body: new URLSearchParams({ password: SHORT_PASSWORD }).toString(),
        }),
      )
      expect(ms).toBe(0)
      expect(response.status).toBe(410)
    }

    // Registration refuses over a TokenBucket instead of waiting on FailureThrottle.
    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
      const response = await testApp.app.request('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
      expect(response.status).toBe(400)
    }
    const registerRefused = await testApp.app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(registerRefused.status).toBe(429)

    await floodSignIns(testApp)

    const missed: string[] = []
    const probe = async (name: string, run: () => Promise<Response>, assert: (response: Response) => void) => {
      try {
        const response = await expectDelayed(run)
        assert(response)
      } catch (error) {
        missed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    await probe(
      'setup',
      async () =>
        testApp.app.request(
          '/oauth/authorize',
          authorizeInit('owner@example.com', FULL_PASSWORD, { setup: '1' }),
        ),
      (response) => {
        expect(response.status).toBe(302)
      },
    )
    await probe(
      'link',
      async () =>
        testApp.app.request('/oauth/link/not-a-token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
          body: new URLSearchParams({ password: FULL_PASSWORD }).toString(),
        }),
      (response) => {
        expect(response.status).toBe(410)
      },
    )
    // The registration budget is independent of the sign-in throttle windows.
    const stillRefused = await testApp.app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(stillRefused.status).toBe(429)
    expect(missed).toEqual([])
  }, 120_000)

  it('still waits before checking the current password on the account', async () => {
    const testApp = await tunedApp()
    const auth = await setupAdmin(testApp)
    const body = { currentPassword: FULL_PASSWORD, newPassword: 'another-long-password' }

    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i += 1) {
      const { ms, response } = await withDelay(async () =>
        testApp.app.request('/api/v1/account/password', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: auth },
          body: JSON.stringify(body),
        }),
      )
      expect(ms).toBe(0)
      expect(response.status).toBe(400)
    }

    await floodSignIns(testApp)

    const again = await expectDelayed(async () =>
      testApp.app.request('/api/v1/account/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(body),
      }),
    )
    expect(again.status).toBe(400)
    expect(await again.json()).toEqual({ error: 'wrong_password' })
  }, 120_000)
})
