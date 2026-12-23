import { desc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebPushError } from 'web-push'
import { leads, pushSubscriptions, users } from '../src/db/schema.ts'
import { alertVisitorMessage, startChatAlerts } from '../src/chat/alerts.ts'
import { HONEYPOT_FIELD } from '../src/intake/payload.ts'
import {
  createLeadPushHook,
  resetSubscriptionsForNewKeys,
  sendNewLeadPush,
  sendPushToUsers,
  type SendPush,
} from '../src/push/service.ts'
import { listSubscriptions } from '../src/push/subscriptions.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

const PUSH_BASE = '/api/v1/push'

const ENDPOINT = 'https://push.example.com/subscription/abc123'
const SUBSCRIPTION = { endpoint: ENDPOINT, keys: { p256dh: 'BNc-public-key', auth: 'auth-secret' } }

function authed(authorization: string, body: unknown, method: 'POST' | 'DELETE' = 'POST'): RequestInit {
  return { ...jsonPost(body), method, headers: { ...jsonPost(body).headers, authorization } }
}

/** A sender that records instead of reaching a push service. */
function recordingPush(failWith?: (endpoint: string) => unknown) {
  const sent: { endpoint: string; payload: unknown }[] = []
  const send: SendPush = async (subscription, payload) => {
    const failure = failWith?.(subscription.endpoint)
    if (failure !== undefined) throw failure
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as unknown })
  }
  return { sent, send }
}

/** The production wiring, with the push service swapped for a recorder. */
function deps(testApp: TestApp, send: SendPush) {
  return {
    tenant: testApp.tenant,
    vapidKeys: { publicKey: testApp.vapidPublicKey, privateKey: 'private' },
    send,
  }
}

async function storeSubscription(testApp: TestApp, userId: number, endpoint: string): Promise<void> {
  await testApp.db
    .insert(pushSubscriptions)
    .values({ userId, endpoint, p256dh: 'BNc-public-key', auth: 'auth-secret' })
}

/**
 * A lead in the pipeline. Intake is the only way one is created — there is no
 * REST create — and it answers `{ ok: true }`, so the id comes from the row.
 */
async function submitLead(testApp: TestApp, body: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost(body))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status} ${await res.text()}`)
  const [row] = await testApp.db
    .select({ id: leads.id })
    .from(leads)
    .orderBy(desc(leads.id))
    .limit(1)
  if (row === undefined) throw new Error('intake created no lead')
  return row.id
}

describe('GET /api/v1/push/key', () => {
  it('hands back the generated VAPID public key', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(PUSH_BASE + '/key', { headers: { authorization } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ publicKey: testApp.vapidPublicKey })
  })

  it('is behind the session like everything else under the API prefix', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)

    const res = await testApp.app.request(PUSH_BASE + '/key')

    expect(res.status).toBe(401)
  })
})

describe('POST /api/v1/push/subscriptions', () => {
  it('stores the subscription against the signed-in user', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, SUBSCRIPTION))

    expect(res.status).toBe(201)
    expect(await listSubscriptions(testApp.db)).toEqual([
      { id: expect.any(Number), endpoint: ENDPOINT, p256dh: 'BNc-public-key', auth: 'auth-secret' },
    ])
  })

  // A browser hands back the same endpoint when permission is re-granted, with
  // rotated keys. A second row would push the same lead to one device twice.
  it('replaces the keys on a re-subscribe rather than storing a second row', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, SUBSCRIPTION))

    const rotated = { endpoint: ENDPOINT, keys: { p256dh: 'BNc-rotated', auth: 'auth-rotated' } }
    const res = await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, rotated))

    expect(res.status).toBe(201)
    expect(await listSubscriptions(testApp.db)).toEqual([
      { id: expect.any(Number), endpoint: ENDPOINT, p256dh: 'BNc-rotated', auth: 'auth-rotated' },
    ])
  })

  it('refuses a subscription it could never send to', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(
      PUSH_BASE + '/subscriptions',
      authed(authorization, { endpoint: 'http://push.example.com/abc', keys: SUBSCRIPTION.keys }),
    )

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_subscription' })
    expect(await listSubscriptions(testApp.db)).toEqual([])
  })

  it('needs a session', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)

    const res = await testApp.app.request(PUSH_BASE + '/subscriptions', jsonPost(SUBSCRIPTION))

    expect(res.status).toBe(401)
    expect(await listSubscriptions(testApp.db)).toEqual([])
  })
})

describe('DELETE /api/v1/push/subscriptions', () => {
  it('forgets the endpoint', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, SUBSCRIPTION))

    const res = await testApp.app.request(
      PUSH_BASE + '/subscriptions',
      authed(authorization, { endpoint: ENDPOINT }, 'DELETE'),
    )

    expect(res.status).toBe(200)
    expect(await listSubscriptions(testApp.db)).toEqual([])
  })

  // A browser that dropped its subscription while the app was closed is
  // reporting the truth, not making a mistake.
  it('is idempotent for an endpoint that was never stored', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(
      PUSH_BASE + '/subscriptions',
      authed(authorization, { endpoint: ENDPOINT }, 'DELETE'),
    )

    expect(res.status).toBe(200)
  })

  it('refuses a body with no endpoint in it', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, {}, 'DELETE'))

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_subscription' })
  })
})

describe('sendNewLeadPush', () => {
  async function seeded(): Promise<{ testApp: TestApp; leadId: number }> {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const leadId = await submitLead(testApp, { name: 'Dana Rivers', email: 'dana@example.com' })
    return { testApp, leadId }
  }

  it('sends the declarative payload to every subscribed browser', async () => {
    const { testApp, leadId } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    await storeSubscription(testApp, 1, 'https://push.example.com/subscription/second')
    const push = recordingPush()

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect(push.sent).toHaveLength(2)
    expect(push.sent[0]?.payload).toEqual({
      web_push: 8030,
      mutable: true,
      notification: {
        title: 'New lead',
        body: 'Open Philo to see the details.',
        navigate: `${TEST_APP_URL}/leads/${leadId}`,
        tag: `philo-lead-${leadId}`,
        data: { details: expect.stringMatching(/^[\w-]{43}$/) },
      },
    })
    expect(JSON.stringify(push.sent)).not.toMatch(/Dana|Rivers|dana@example/)
  })

  describe('the words, fetched by the device that woke (ADR-0046)', () => {
    async function pushed() {
      const { testApp, leadId } = await seeded()
      await storeSubscription(testApp, 1, ENDPOINT)
      await storeSubscription(testApp, 1, 'https://push.example.com/subscription/second')
      const push = recordingPush()
      await sendNewLeadPush(deps(testApp, push.send), leadId)
      const tokens = push.sent.map(
        (entry) => (entry.payload as { notification: { data: { details: string } } }).notification.data.details,
      )
      const fetchWords = (token: unknown) => testApp.app.request('/api/push/alert', jsonPost({ token }))
      return { testApp, leadId, tokens, fetchWords }
    }

    it('go to each device once, without a sign-in', async () => {
      const { tokens, fetchWords } = await pushed()
      expect(new Set(tokens).size).toBe(2)
      for (const token of tokens) {
        const res = await fetchWords(token)
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toBe('no-store')
        // Intake stamps the form name as the source — see intake/routes.ts.
        expect(await res.json()).toEqual({ title: 'New lead: Dana Rivers', body: 'dana@example.com · Default' })
        expect((await fetchWords(token)).status).toBe(404)
      }
    })

    it('are refused for a token nobody was given, or none', async () => {
      const { fetchWords } = await pushed()
      expect((await fetchWords('x'.repeat(43))).status).toBe(404)
      expect((await fetchWords(7)).status).toBe(400)
    })

    it('are gone with the lead, the device or the push itself', async () => {
      const deleted = await pushed()
      await deleted.testApp.db.delete(leads).where(eq(leads.id, deleted.leadId))
      expect((await deleted.fetchWords(deleted.tokens[0])).status).toBe(404)

      const removed = await pushed()
      await removed.testApp.db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, ENDPOINT))
      expect((await removed.fetchWords(removed.tokens[0])).status).toBe(404)
      expect((await removed.fetchWords(removed.tokens[1])).status).toBe(200)

      const late = await pushed()
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 60 * 60 * 1000)
      try {
        expect((await late.fetchWords(late.tokens[0])).status).toBe(404)
      } finally {
        vi.mocked(Date.now).mockRestore()
      }
    })
  })

  it('sends no lead’s words in any other alert either', async () => {
    const { testApp } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush()
    const stop = startChatAlerts({ tenant: testApp.tenant, push: deps(testApp, push.send) })
    await alertVisitorMessage(testApp.tenant, 1, 'My number is 555-0100', true)
    stop()
    const notification = { title: 'Follow-ups due', body: 'Dana Rivers', navigate: TEST_APP_URL, tag: 't' }
    const alert = { title: 'Follow-ups due', body: 'Open Philo to see them.' }
    await sendPushToUsers(deps(testApp, push.send), new Set([1]), { notification, alert }, 'digest')
    // Nothing to fetch when the push says it all.
    await sendPushToUsers(deps(testApp, push.send), new Set([1]), { notification: { ...notification, ...alert }, alert }, 'plain')

    expect(JSON.stringify(push.sent)).not.toMatch(/555-0100|Dana/)
    expect(push.sent.map((entry) => (entry.payload as { mutable?: boolean }).mutable)).toEqual([true, true, undefined])
  })

  it('reaches only the devices of accounts that have access — ADR-0012', async () => {
    const { testApp, leadId } = await seeded()
    const worker = await createPerson(testApp, { email: 'worker@example.com', role: 'user' })
    const gone = await createPerson(testApp, { email: 'gone@example.com', role: 'user' })
    await testApp.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, gone))
    const none = await createPerson(testApp, { email: 'none@example.com', role: null })
    await storeSubscription(testApp, worker, 'https://push.example.com/subscription/worker')
    await storeSubscription(testApp, gone, 'https://push.example.com/subscription/gone')
    await storeSubscription(testApp, none, 'https://push.example.com/subscription/none')
    const push = recordingPush()

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect(push.sent.map((entry) => entry.endpoint)).toEqual(['https://push.example.com/subscription/worker'])
  })

  it('deletes the devices of an externally-managed account whose confirmation lapsed — ADR-0012', async () => {
    const { testApp, leadId } = await seeded()
    const lapsed = await createPerson(testApp, { email: 'lapsed@example.com', role: 'user' })
    const day = 24 * 60 * 60 * 1000
    await testApp.db.update(users).set({ roleConfirmedAt: new Date() }).where(eq(users.id, 1))
    await testApp.db.update(users).set({ roleConfirmedAt: new Date(Date.now() - 31 * day) }).where(eq(users.id, lapsed))
    const disabled = await createPerson(testApp, { email: 'disabled@example.com', role: 'user' })
    await testApp.db.update(users).set({ roleConfirmedAt: new Date(), disabledAt: new Date() }).where(eq(users.id, disabled))
    await storeSubscription(testApp, 1, ENDPOINT)
    await storeSubscription(testApp, lapsed, 'https://push.example.com/subscription/lapsed')
    await storeSubscription(testApp, disabled, 'https://push.example.com/subscription/disabled')
    const push = recordingPush()

    await sendNewLeadPush({ ...deps(testApp, push.send), access: { rolesFromIdp: true } }, leadId)

    expect(push.sent.map((entry) => entry.endpoint)).toEqual([ENDPOINT])
    // Only the lapse sweeps: deactivation deletes its own devices, at deactivation.
    expect((await listSubscriptions(testApp.db)).map((row) => row.endpoint).toSorted()).toEqual(
      [ENDPOINT, 'https://push.example.com/subscription/disabled'].toSorted(),
    )
  })

  it('sweeps nothing when roles live on the account', async () => {
    const { testApp, leadId } = await seeded()
    await testApp.db.update(users).set({ roleConfirmedAt: new Date(0) }).where(eq(users.id, 1))
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush()

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect(push.sent.map((entry) => entry.endpoint)).toEqual([ENDPOINT])
    expect(await listSubscriptions(testApp.db)).toHaveLength(1)
  })

  it('does nothing when nobody has subscribed', async () => {
    const { testApp, leadId } = await seeded()
    const push = recordingPush()

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect(push.sent).toEqual([])
  })

  it.each([404, 410])('prunes a subscription the push service answers %d for', async (status) => {
    const { testApp, leadId } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const live = 'https://push.example.com/subscription/live'
    await storeSubscription(testApp, 1, live)
    const push = recordingPush((endpoint) =>
      endpoint === ENDPOINT ? new WebPushError('gone', status, {}, '', endpoint) : undefined,
    )

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    // The dead row is gone, and the healthy one still got its notification.
    expect((await listSubscriptions(testApp.db)).map((row) => row.endpoint)).toEqual([live])
    expect(push.sent.map((entry) => entry.endpoint)).toEqual([live])
  })

  // A 429 or a 500 is the push service having a bad moment, not a subscription
  // that has gone away — dropping the row would lose a working device.
  it.each([429, 500, 503])('keeps a subscription after a %d', async (status) => {
    const { testApp, leadId } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush(() => new WebPushError('busy', status, {}, '', ENDPOINT))

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect((await listSubscriptions(testApp.db)).map((row) => row.endpoint)).toEqual([ENDPOINT])
  })

  it('keeps a subscription after a network failure with no status at all', async () => {
    const { testApp, leadId } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush(() => new Error('socket hang up'))

    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect((await listSubscriptions(testApp.db)).map((row) => row.endpoint)).toEqual([ENDPOINT])
  })

  it('never rejects, so a failing push cannot reach the caller', async () => {
    const { testApp, leadId } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush(() => new Error('boom'))

    await expect(sendNewLeadPush(deps(testApp, push.send), leadId)).resolves.toBeUndefined()
  })

  it('says nothing about a lead that no longer exists', async () => {
    const { testApp } = await seeded()
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush()

    await sendNewLeadPush(deps(testApp, push.send), 9_999)

    expect(push.sent).toEqual([])
  })
})

describe('the lead pipeline', () => {
  it('pushes a lead submitted through an intake form', async () => {
    const push = recordingPush()
    let testApp: TestApp
    // The hook needs the app's own db, which only exists once the app is built.
    const hook = (lead: { id: number }) => {
      void sendNewLeadPush(deps(testApp, push.send), lead.id)
    }
    testApp = await createTestApp({ onLeadCreated: hook })
    const authorization = await setupAdmin(testApp)
    await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, SUBSCRIPTION))

    const res = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Dana Rivers', email: 'dana@example.com' }),
    )
    expect(res.status).toBe(201)
    await vi.waitFor(() => expect(push.sent).toHaveLength(1))

    expect(push.sent[0]?.payload).toMatchObject({
      notification: { title: 'New lead' },
    })
  })

  // DESIGN.md (Intake endpoint): a quarantined lead sends no notification at all.
  it('pushes nothing for a lead filed as spam', async () => {
    const push = recordingPush()
    const seen: number[] = []
    const testApp = await createTestApp({ onLeadCreated: (lead) => seen.push(lead.id) })
    const authorization = await setupAdmin(testApp)
    await testApp.app.request(PUSH_BASE + '/subscriptions', authed(authorization, SUBSCRIPTION))

    const res = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      // The honeypot is what files a submission as spam — see intake/payload.ts.
      jsonPost({ name: 'Bot', email: 'bot@example.com', [HONEYPOT_FIELD]: 'gotcha' }),
    )

    expect(res.status).toBe(201)
    // The hook is never fired, which is what withholds the push.
    expect(seen).toEqual([])
    expect(push.sent).toEqual([])
  })

  it('refuses to push a lead still sitting in quarantine, whatever fires the hook', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await storeSubscription(testApp, 1, ENDPOINT)
    const leadId = await submitLead(testApp, {
      name: 'Bot',
      email: 'bot@example.com',
      [HONEYPOT_FIELD]: 'gotcha',
    })
    const push = recordingPush()

    // Fired by hand: the guard has to hold even if a caller gets this wrong.
    await sendNewLeadPush(deps(testApp, push.send), leadId)

    expect(push.sent).toEqual([])
  })
})

describe('resetSubscriptionsForNewKeys', () => {
  const KEYS = { publicKey: 'public', privateKey: 'private' }

  it('keeps every subscription when the stored pair was reused', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await storeSubscription(testApp, 1, ENDPOINT)

    expect(await resetSubscriptionsForNewKeys(testApp.tenant, { keys: KEYS, generated: false })).toBe(0)
    expect(await listSubscriptions(testApp.db)).toHaveLength(1)
  })

  /**
   * The one path in this feature that deletes rows. A subscription made with
   * the old pair answers 403 rather than the 404/410 that prunes one, so
   * leaving it would mean pushing at a dead endpoint on every lead, forever.
   */
  it('drops every subscription when the pair was regenerated', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await storeSubscription(testApp, 1, ENDPOINT)
    await storeSubscription(testApp, 1, 'https://push.example.com/subscription/second')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(await resetSubscriptionsForNewKeys(testApp.tenant, { keys: KEYS, generated: true })).toBe(2)

    expect(await listSubscriptions(testApp.db)).toEqual([])
    // Never silently: the operator has to re-subscribe, and nothing else says so.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 push subscription(s) were dropped'))
  })

  it('says nothing on a genuine first boot, where there is nothing to drop', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(await resetSubscriptionsForNewKeys(testApp.tenant, { keys: KEYS, generated: true })).toBe(0)

    expect(warn).not.toHaveBeenCalled()
  })
})

describe('createLeadPushHook', () => {
  it('sends without the caller waiting on it', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const leadId = await submitLead(testApp, { name: 'Dana', email: 'dana@example.com' })
    await storeSubscription(testApp, 1, ENDPOINT)
    const push = recordingPush()

    const hook = createLeadPushHook(deps(testApp, push.send))
    expect(hook({ id: leadId, formId: null, isSpam: false })).toBeUndefined()

    await vi.waitFor(() => expect(push.sent).toHaveLength(1))
  })
})
