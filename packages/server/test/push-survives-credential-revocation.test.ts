import { desc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leads, pushSubscriptions, users } from '../src/db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import { issueTokens } from '../src/oauth/tokens.ts'
import { createLeadPushHook, type SendPush } from '../src/push/service.ts'
import {
  cleanupTestApps,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/**
 * A stolen bearer can register a push endpoint. Changing the password, or
 * finishing a reset link, revokes that bearer. These tests require the same
 * write to drop that account's push subscriptions, so a later public intake
 * is not delivered to the endpoint the stolen bearer registered.
 *
 * A colleague's subscription is a different account and must keep receiving
 * the lead. A device registered again after the change, with a bearer that
 * still works, must keep working too.
 */

const CURRENT_PASSWORD = 'a-brand-new-long-password'
const REPLACEMENT_PASSWORD = 'another-long-password'
const RESET_PASSWORD = 'the-reset-password!'

const ATTACKER = 'https://push.example.com/attacker'
const OWN_DEVICE = 'https://push.example.com/own-device'
const COLLEAGUE = 'https://push.example.com/colleague'
const RENEWED = 'https://push.example.com/renewed'
const KEYS = { p256dh: 'BNc-public-key', auth: 'auth-secret' }

interface RecordedPush {
  endpoint: string
  payload: unknown
}

function recordingPush(): { sent: RecordedPush[]; send: SendPush } {
  const sent: RecordedPush[] = []
  const send: SendPush = async (subscription, payload) => {
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as unknown })
  }
  return { sent, send }
}

/** Production lead-push hook, with the outbound push service replaced by `send`. */
async function appWithPush(send: SendPush): Promise<TestApp> {
  let testApp: TestApp
  const hook = createLeadPushHook({
    get tenant() {
      return testApp.tenant
    },
    appUrl: TEST_APP_URL,
    vapidKeys: { publicKey: 'test-public-key', privateKey: 'test-private-key' },
    send,
  })
  testApp = await createTestApp({ onLeadCreated: hook })
  return testApp
}

function as(authorization: string, init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization } }
}

function json(method: string, body: unknown, authorization: string): RequestInit {
  return as(authorization, { ...jsonPost(body), method })
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
    body: new URLSearchParams(fields).toString(),
  }
}

function pathOf(url: string): string {
  const parsed = new URL(url)
  expect(parsed.origin).toBe(TEST_PUBLIC_BASE_URL)
  return parsed.pathname
}

async function endpointsFor(testApp: TestApp, userId: number): Promise<string[]> {
  return (await testApp.db
    .select({ endpoint: pushSubscriptions.endpoint })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId)))
    .map((row) => row.endpoint)
    .toSorted()
}

async function subscribe(testApp: TestApp, authorization: string, endpoint: string): Promise<number> {
  const res = await testApp.app.request(
    '/api/v1/push/subscriptions',
    json('POST', { endpoint, keys: KEYS }, authorization),
  )
  expect(res.status).toBe(201)
  return res.status
}

/** The seeded form's display name is what intake stores as the lead's source. */
async function submitLead(
  testApp: TestApp,
  contact: { name: string; email: string; phone: string },
): Promise<void> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost(contact))
  expect(res.status).toBe(201)
}

function notification(name: string, email: string, phone: string): { title: string; body: string } {
  return { title: `New lead: ${name}`, body: `${email} · ${phone} · Default` }
}

async function waitForDelivery(sent: RecordedPush[], from: number, endpoints: string[]): Promise<RecordedPush[]> {
  let arrived: RecordedPush[] = []
  await vi.waitFor(() => {
    arrived = sent.slice(from)
    expect(arrived.map((entry) => entry.endpoint).toSorted()).toEqual([...endpoints].toSorted())
  })
  return arrived
}

/**
 * An account with a known password, a bearer issued earlier (the stolen one),
 * and the bearer the account uses to change its password.
 */
async function accountWithStolenBearer(testApp: TestApp, admin: string, email: string) {
  const invited = await testApp.app.request('/api/v1/users', json('POST', { email, role: 'user' }, admin))
  expect(invited.status).toBe(201)
  const { user, inviteUrl } = (await invited.json()) as { user: { id: number }; inviteUrl: string }
  expect((await testApp.app.request(pathOf(inviteUrl), form({ name: 'Sam', password: CURRENT_PASSWORD }))).status).toBe(302)

  const stolen = await issueTokens(
    testApp.tenant,
    { clientId: FIRST_PARTY_CLIENT_ID, userId: user.id, resource: null, scope: 'openid operator' },
    new Date(Date.now() - 5000),
  )
  const stolenBearer = `Bearer ${stolen.accessToken}`
  const currentBearer = await operatorAuth(testApp, user.id)
  return { userId: user.id, stolenBearer, currentBearer }
}

describe('push subscriptions and credential revocation', () => {
  it('drops the account devices when that account changes its password, then stops delivering leads to them', async () => {
    const push = recordingPush()
    const testApp = await appWithPush(push.send)
    const admin = await setupAdmin(testApp)
    const adminId = (await testApp.db.select({ id: users.id }).from(users))[0]!.id
    const { userId, stolenBearer, currentBearer } = await accountWithStolenBearer(testApp, admin, 'sam@example.com')

    // The stolen bearer is enough to point later leads at an endpoint it chose.
    expect((await testApp.app.request('/api/v1/leads', as(stolenBearer))).status).toBe(200)
    await subscribe(testApp, stolenBearer, ATTACKER)
    await subscribe(testApp, currentBearer, OWN_DEVICE)
    await subscribe(testApp, admin, COLLEAGUE)

    const first = { name: 'Dana Rivers', email: 'dana@example.com', phone: '555-0100' }
    await submitLead(testApp, first)
    const before = await waitForDelivery(push.sent, 0, [ATTACKER, OWN_DEVICE, COLLEAGUE])
    for (const entry of before) {
      expect(entry.payload).toMatchObject({ notification: notification(first.name, first.email, first.phone) })
    }

    const changed = await testApp.app.request(
      '/api/v1/account/password',
      json('POST', { currentPassword: CURRENT_PASSWORD, newPassword: REPLACEMENT_PASSWORD }, currentBearer),
    )
    expect(changed.status).toBe(204)
    // The stolen bearer is revoked with the password change. Its subscription must be too,
    // in that same write — not on the next send.
    const stolenAfter = (await testApp.app.request('/api/v1/leads', as(stolenBearer))).status
    const currentAfter = (await testApp.app.request('/api/v1/leads', as(currentBearer))).status
    const devicesAfterChange = await endpointsFor(testApp, userId)
    expect(await endpointsFor(testApp, adminId)).toEqual([COLLEAGUE])

    const mark = push.sent.length
    const second = { name: 'Riley Chen', email: 'riley@example.com', phone: '555-0199' }
    await submitLead(testApp, second)
    const stillStored = (await testApp.db
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions))
      .map((row) => row.endpoint)
    const after = await waitForDelivery(push.sent, mark, stillStored)
    const toAttacker = after.find((entry) => entry.endpoint === ATTACKER)
    expect({
      stolenBearer: stolenAfter,
      currentBearer: currentAfter,
      devicesAfterChange,
      secondLeadEndpoints: after.map((entry) => entry.endpoint).toSorted(),
      attackerNotification: toAttacker === undefined ? null : toAttacker.payload,
    }).toEqual({
      stolenBearer: 401,
      currentBearer: 200,
      devicesAfterChange: [],
      secondLeadEndpoints: [COLLEAGUE],
      attackerNotification: null,
    })

    // The session that changed the password can subscribe again. That new row is not the stolen one.
    await subscribe(testApp, currentBearer, RENEWED)
    const renewedAt = push.sent.length
    const third = { name: 'Avery Quinn', email: 'avery@example.com', phone: '555-0142' }
    await submitLead(testApp, third)
    const renewed = await waitForDelivery(push.sent, renewedAt, [COLLEAGUE, RENEWED])
    expect(renewed.map((entry) => entry.endpoint)).not.toContain(ATTACKER)
    expect(await testApp.db.select({ id: leads.id }).from(leads).orderBy(desc(leads.id))).toHaveLength(3)
  })

  it('drops the account devices when a reset link is completed, then stops delivering leads to them', async () => {
    const push = recordingPush()
    const testApp = await appWithPush(push.send)
    const admin = await setupAdmin(testApp)
    const adminId = (await testApp.db.select({ id: users.id }).from(users))[0]!.id
    const { userId, stolenBearer } = await accountWithStolenBearer(testApp, admin, 'sam@example.com')

    await subscribe(testApp, stolenBearer, ATTACKER)
    await subscribe(testApp, admin, COLLEAGUE)

    const first = { name: 'Dana Rivers', email: 'dana@example.com', phone: '555-0100' }
    await submitLead(testApp, first)
    const before = await waitForDelivery(push.sent, 0, [ATTACKER, COLLEAGUE])
    for (const entry of before) {
      expect(entry.payload).toMatchObject({ notification: notification(first.name, first.email, first.phone) })
    }

    const issued = await testApp.app.request(`/api/v1/users/${userId}/reset-link`, json('POST', {}, admin))
    expect(issued.status).toBe(200)
    const { resetUrl } = (await issued.json()) as { resetUrl: string }
    // Issuing the link changes nothing: the stolen bearer and its device still work.
    expect((await testApp.app.request('/api/v1/leads', as(stolenBearer))).status).toBe(200)
    expect(await endpointsFor(testApp, userId)).toEqual([ATTACKER])

    expect((await testApp.app.request(pathOf(resetUrl), form({ password: RESET_PASSWORD }))).status).toBe(302)
    const stolenAfter = (await testApp.app.request('/api/v1/leads', as(stolenBearer))).status
    const devicesAfterReset = await endpointsFor(testApp, userId)
    expect(await endpointsFor(testApp, adminId)).toEqual([COLLEAGUE])

    const mark = push.sent.length
    const second = { name: 'Riley Chen', email: 'riley@example.com', phone: '555-0199' }
    await submitLead(testApp, second)
    const stillStored = (await testApp.db
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions))
      .map((row) => row.endpoint)
    const after = await waitForDelivery(push.sent, mark, stillStored)
    const toAttacker = after.find((entry) => entry.endpoint === ATTACKER)
    expect({
      stolenBearer: stolenAfter,
      devicesAfterReset,
      secondLeadEndpoints: after.map((entry) => entry.endpoint).toSorted(),
      attackerNotification: toAttacker === undefined ? null : toAttacker.payload,
    }).toEqual({
      stolenBearer: 401,
      devicesAfterReset: [],
      secondLeadEndpoints: [COLLEAGUE],
      attackerNotification: null,
    })
  })
})
