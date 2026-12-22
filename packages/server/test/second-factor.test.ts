import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { base32Encode, matchTotp, totpCode, totpStep } from '../src/auth/totp.ts'
import { totpFactors } from '../src/db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import { hashPassword } from '../src/auth/password.ts'
import { users } from '../src/db/schema.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createTestApp,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// Two-step sign-in — ADR-0039, roadmap 18.3.

afterEach(async () => {
  await cleanupTestApps()
})

const REDIRECT_URI = `${TEST_APP_URL}/auth/callback`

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
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'openid operator',
    state: 's',
  }
}

function json(authorization: string, method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

function ticketOf(page: string): string {
  const match = /name="ticket" value="([^"]+)"/.exec(page)
  if (match === null) throw new Error('no ticket on the page')
  return match[1]!
}

const nowCode = (secret: string, offset = 0) => totpCode(secret, totpStep(new Date()) + offset)

/** Turns the app on for the signed-in account; returns its secret and recovery codes. */
async function enroll(testApp: TestApp, authorization: string, password = ADMIN_PASSWORD) {
  const started = await testApp.app.request(
    '/api/v1/account/second-factor/totp',
    json(authorization, 'POST', { currentPassword: password }),
  )
  expect(started.status).toBe(201)
  const { totp } = (await started.json()) as { totp: { secret: string; uri: string; qrSvg: string } }
  expect(totp.uri).toMatch(/^otpauth:\/\/totp\//)
  expect(totp.qrSvg).toContain('<svg')
  const confirmed = await testApp.app.request(
    '/api/v1/account/second-factor/totp/confirm',
    json(authorization, 'POST', { code: nowCode(totp.secret) }),
  )
  expect(confirmed.status).toBe(200)
  const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] }
  // The confirming code is spent; later tests sign in with the next step's code.
  return { secret: totp.secret, recoveryCodes }
}

async function passwordStep(testApp: TestApp, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  const fields = params()
  const res = await testApp.app.request('/oauth/authorize', form({ ...fields, email, password, approve: '1' }))
  return { res, fields }
}

describe('TOTP', () => {
  it('matches the RFC 6238 test vectors', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'))
    expect(totpCode(secret, Math.floor(59 / 30))).toBe('287082')
    expect(totpCode(secret, Math.floor(1_111_111_109 / 30))).toBe('081804')
  })

  it('allows one step of drift and refuses a step already used', () => {
    const secret = base32Encode(randomBytes(20))
    const now = new Date()
    const step = totpStep(now)
    expect(matchTotp(secret, totpCode(secret, step - 1), now, null)).toBe(step - 1)
    expect(matchTotp(secret, totpCode(secret, step - 2), now, null)).toBeUndefined()
    expect(matchTotp(secret, totpCode(secret, step), now, step)).toBeUndefined()
  })
})

describe('two-step sign-in', () => {
  it('asks for a code after the password, and a code works once', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const { secret } = await enroll(testApp, admin)

    const { res, fields } = await passwordStep(testApp)
    expect(res.status).toBe(200)
    const page = await res.text()
    expect(page).toContain('Two-step sign-in')
    const ticket = ticketOf(page)

    const wrong = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket, code: '000000', approve: '1' }),
    )
    expect(wrong.status).toBe(401)

    const code = nowCode(secret, 1)
    const right = await testApp.app.request('/oauth/authorize', form({ ...fields, ticket, code, approve: '1' }))
    expect(right.status).toBe(302)
    expect(right.headers.get('location')).toContain('code=')

    const again = await testApp.app.request('/oauth/authorize', form({ ...fields, ticket, code, approve: '1' }))
    expect(again.status).toBe(401)
  })

  it('takes a recovery code once, and refuses a ticket for another request', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const { recoveryCodes } = await enroll(testApp, admin)
    expect(recoveryCodes).toHaveLength(10)

    const { res, fields } = await passwordStep(testApp)
    const ticket = ticketOf(await res.text())
    const forged = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket: `${ticket}x`, code: recoveryCodes[0]!, approve: '1' }),
    )
    expect(forged.status).toBe(401)
    const used = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket, code: recoveryCodes[0]!.toUpperCase(), approve: '1' }),
    )
    expect(used.status).toBe(302)
    const twice = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket, code: recoveryCodes[0]!, approve: '1' }),
    )
    expect(twice.status).toBe(401)

    const status = await testApp.app.request('/api/v1/account/second-factor', json(admin, 'GET'))
    expect(await status.json()).toEqual({
      secondFactor: { totp: true, passkeys: 0, recoveryCodesLeft: 9, required: false },
    })
  })

  it('makes everyone set it up once an admin requires it', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const refused = await testApp.app.request(
      '/api/v1/settings/security',
      json(admin, 'PATCH', { requireSecondFactor: true }),
    )
    expect(refused.status).toBe(409)
    await enroll(testApp, admin)
    const set = await testApp.app.request(
      '/api/v1/settings/security',
      json(admin, 'PATCH', { requireSecondFactor: true }),
    )
    expect(set.status).toBe(200)

    await testApp.db.insert(users).values({
      email: 'sam@example.com',
      name: 'Sam',
      passwordHash: await hashPassword(ADMIN_PASSWORD),
      role: 'user',
    })
    const { res, fields } = await passwordStep(testApp, 'sam@example.com')
    const page = await res.text()
    expect(page).toContain('Set up two-step sign-in')
    const secret = /<code>([A-Z2-7]{32})<\/code>/.exec(page)![1]!
    const enrolled = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket: ticketOf(page), code: nowCode(secret), approve: '1' }),
    )
    const codesPage = await enrolled.text()
    expect(codesPage).toContain('Save your recovery codes')
    const done = await testApp.app.request(
      '/oauth/authorize',
      form({ ...fields, ticket: ticketOf(codesPage), approve: '1' }),
    )
    expect(done.status).toBe(302)
  })

  it('lets an admin turn off a person’s second factor', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await enroll(testApp, admin)
    const [row] = await testApp.db.select({ id: users.id }).from(users)
    const people = await testApp.app.request('/api/v1/users', json(admin, 'GET'))
    expect(((await people.json()) as { secondFactorIds: number[] }).secondFactorIds).toEqual([row!.id])

    const reset = await testApp.app.request(`/api/v1/users/${row!.id}/second-factor`, json(admin, 'DELETE'))
    expect(reset.status).toBe(204)
    expect(await testApp.db.select().from(totpFactors)).toEqual([])
    const { res } = await passwordStep(testApp)
    expect(res.status).toBe(302)
    expect(await operatorAuth(testApp, row!.id)).toMatch(/^Bearer /)
  })
})
