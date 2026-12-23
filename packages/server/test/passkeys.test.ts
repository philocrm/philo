import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createTestApp,
  setupAdmin,
  type TestApp,
} from './support/app.ts'
import { assert, newFakePasskey, register, type FakePasskey } from './support/authenticator.ts'

// Passkeys — ADR-0039, roadmap 18.3.

afterEach(async () => {
  await cleanupTestApps()
})

const ORIGIN = new URL(TEST_PUBLIC_BASE_URL).origin

function json(authorization: string | undefined, method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', ...(authorization === undefined ? {} : { authorization }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
    body: new URLSearchParams(fields).toString(),
  }
}

function params(): Record<string, string> {
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')
  return {
    response_type: 'code',
    client_id: FIRST_PARTY_CLIENT_ID,
    redirect_uri: `${TEST_APP_URL}/auth/callback`,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'openid operator',
    state: 's',
  }
}

async function addPasskey(testApp: TestApp, authorization: string, key: FakePasskey) {
  const started = await testApp.app.request(
    '/api/v1/account/passkeys/options',
    json(authorization, 'POST', { currentPassword: ADMIN_PASSWORD }),
  )
  expect(started.status).toBe(200)
  const { options } = (await started.json()) as { options: { challenge: string; rp: { id: string } } }
  const added = await testApp.app.request(
    '/api/v1/account/passkeys',
    json(authorization, 'POST', { name: 'Laptop', response: register(key, options, ORIGIN) }),
  )
  expect(added.status).toBe(201)
  return (await added.json()) as { passkey: { id: number; name: string }; recoveryCodes: string[] | null }
}

async function signInWith(testApp: TestApp, key: FakePasskey, extra: Record<string, string> = {}) {
  const fields = params()
  const optionsRes = await testApp.app.request(
    '/oauth/passkey/options',
    json(undefined, 'POST', { client_id: FIRST_PARTY_CLIENT_ID, ticket: extra['ticket'] ?? '' }),
  )
  expect(optionsRes.status).toBe(200)
  const { challengeId, options } = (await optionsRes.json()) as {
    challengeId: string
    options: { challenge: string; rpId: string }
  }
  const answer = JSON.stringify(assert(key, options, ORIGIN))
  const send = () =>
    testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ...extra, passkey: answer, challenge_id: challengeId, approve: '1' }),
    )
  return { first: await send(), again: send }
}

describe('passkeys', () => {
  it('adds one with the password, and hands out recovery codes with the first', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const first = await addPasskey(testApp, admin, newFakePasskey())
    expect(first.passkey.name).toBe('Laptop')
    expect(first.recoveryCodes).toHaveLength(10)
    const second = await addPasskey(testApp, admin, newFakePasskey())
    expect(second.recoveryCodes).toBeNull()

    const list = await testApp.app.request('/api/v1/account/passkeys', json(admin, 'GET'))
    expect(((await list.json()) as { passkeys: unknown[] }).passkeys).toHaveLength(2)
    const status = await testApp.app.request('/api/v1/account/second-factor', json(admin, 'GET'))
    expect(await status.json()).toMatchObject({ secondFactor: { totp: false, passkeys: 2 } })
  })

  it('signs in with a passkey alone when the device checks who holds it, once per challenge', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const key = newFakePasskey()
    await addPasskey(testApp, admin, key)
    const page = await (await testApp.app.request(`/oauth/authorize?${new URLSearchParams(params())}`)).text()
    expect(page).toContain('Sign in with a passkey')

    const { first, again } = await signInWith(testApp, key)
    expect(first.status).toBe(302)
    expect(first.headers.get('location')).toContain('code=')
    expect((await again()).status).toBe(401)
  })

  it('signs in with a post-quantum passkey, which is offered first (ADR-0045)', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const started = await testApp.app.request(
      '/api/v1/account/passkeys/options',
      json(admin, 'POST', { currentPassword: ADMIN_PASSWORD }),
    )
    const { options } = (await started.json()) as { options: { pubKeyCredParams: { alg: number }[] } }
    expect(options.pubKeyCredParams.map((one) => one.alg)).toEqual([-49, -50, -48, -7, -8, -257])
    // ML-DSA-87 has the largest answer, so it also shows the sign-in form's size limit has room.
    for (const algorithm of [-49, -50] as const) {
      const key = newFakePasskey(true, algorithm)
      await addPasskey(testApp, admin, key)
      const { first } = await signInWith(testApp, key)
      expect(first.status).toBe(302)
      expect(first.headers.get('location')).toContain('code=')
    }
  })

  it('refuses a passkey alone when the device did not check who holds it', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const key = newFakePasskey(false)
    await addPasskey(testApp, admin, key)
    expect((await signInWith(testApp, key)).first.status).toBe(401)
  })

  it('serves as the second step after the password', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const key = newFakePasskey(false)
    await addPasskey(testApp, admin, key)

    const fields = params()
    const res = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, approve: '1' }),
    )
    const page = await res.text()
    expect(page).toContain('Use a passkey')
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!
    const { first } = await signInWith(testApp, key, { ticket })
    expect(first.status).toBe(302)
  })

  it('keeps the last passkey while two-step sign-in is required', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const { passkey } = await addPasskey(testApp, admin, newFakePasskey())
    const required = await testApp.app.request(
      '/api/v1/settings/security',
      json(admin, 'PATCH', { requireSecondFactor: true }),
    )
    expect(required.status).toBe(200)
    const removed = await testApp.app.request(`/api/v1/account/passkeys/${passkey.id}`, json(admin, 'DELETE'))
    expect(removed.status).toBe(409)
  })
})
