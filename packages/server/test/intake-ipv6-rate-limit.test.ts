import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leads, pushSubscriptions, users } from '../src/db/schema.ts'
import { createLeadEmailHook, type EmailDeps } from '../src/email/service.ts'
import { ChangeFeed } from '../src/events/feed.ts'
import { combineLeadCreatedHooks, type LeadCreatedHook } from '../src/notify.ts'
import { createLiveLeadHook, LiveFeed } from '../src/push/live.ts'
import { createLeadPushHook, type SendPush } from '../src/push/service.ts'
import {
  cleanupTestApps,
  configureEmail,
  createTestApp,
  defaultFormKey,
  recordingSender,
  setupAdmin,
  TEST_APP_URL,
  withServer,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/**
 * One token, and no refill during the test. Production is twenty, then about
 * ten a minute (`INTAKE_BURST` / `INTAKE_REFILL_PER_SECOND`); the bug is which
 * key that allowance is charged to, so the smaller bucket is the same check.
 */
const ONE_SUBMISSION = { rateLimit: { capacity: 1, refillPerSecond: 0 } }

/** Documentation-range addresses. `2001:db8:1:2::/64` is one subscriber block. */
const SAME_BLOCK = [
  '2001:db8:1:2::10',
  '2001:db8:1:2:aaaa:bbbb:cccc:dddd',
  // Same /64, written the way a proxy may forward it: leading zeros, no compression.
  '2001:0db8:0001:0002:0000:0000:0000:0020',
] as const
const OTHER_BLOCK = '2001:db8:9:9::10'
const IPV4 = '203.0.113.10'

function intakeUrl(formKey: string): string {
  return `/api/intake/${formKey}`
}

async function leadEmails(testApp: TestApp): Promise<string[]> {
  return (await testApp.db
    .select({ email: leads.email })
    .from(leads)
    .orderBy(asc(leads.id)))
    .map((row) => row.email ?? '')
}

/**
 * The production fan-out (`boot.ts`): email, push, and the in-app feed, each
 * isolated the way `combineLeadCreatedHooks` isolates them.
 */
function wireNotifications(testApp: TestApp, pushSend: SendPush, live: LiveFeed): {
  sender: ReturnType<typeof recordingSender>
  notify: LeadCreatedHook
} {
  const sender = recordingSender()
  const emailDeps: EmailDeps = {
    tenant: testApp.tenant,
    appUrl: TEST_APP_URL,
    createSender: sender.factory,
    retry: { maxAttempts: 1, jitterRatio: 0 },
  }
  const notify =
    combineLeadCreatedHooks(
      createLeadEmailHook(emailDeps),
      createLeadPushHook({
        tenant: testApp.tenant,
        appUrl: TEST_APP_URL,
        // Unused: `send` below is what delivers, so the real key pair is never read.
        vapidKeys: { publicKey: testApp.vapidPublicKey, privateKey: 'unused' },
        send: pushSend,
      }),
      createLiveLeadHook({ tenant: testApp.tenant, appUrl: TEST_APP_URL, feed: live }),
    ) ?? (() => {})
  return { sender, notify }
}

function recordingPush() {
  const sent: { endpoint: string }[] = []
  const send: SendPush = async (subscription) => {
    sent.push({ endpoint: subscription.endpoint })
  }
  return { sent, send }
}

describe('public intake shares one allowance across an IPv6 /64', () => {
  it('refuses a new address in the same block after the block has spent its burst', async () => {
    const changes = new ChangeFeed()
    const created: string[] = []
    changes.listen((event) => {
      if (event.type === 'lead.created') created.push(event.type)
    })
    const live = new LiveFeed()
    const inbox: string[] = []
    live.listen((notification) => inbox.push(notification.title))
    const push = recordingPush()

    const dispatch: { current?: LeadCreatedHook } = {}
    const testApp = await createTestApp({
      trustProxy: true,
      intakeTuning: ONE_SUBMISSION,
      changeFeed: changes,
      onLeadCreated: (lead) => dispatch.current?.(lead),
    })
    const wired = wireNotifications(testApp, push.send, live)
    dispatch.current = wired.notify

    await setupAdmin(testApp)
    await configureEmail(testApp)
    const [admin] = await testApp.db.select({ id: users.id }).from(users).limit(1)
    if (admin === undefined) throw new Error('setup created no account')
    await testApp.db
      .insert(pushSubscriptions)
      .values({
        userId: admin.id,
        endpoint: 'https://push.example.com/subscription/device',
        p256dh: 'BNc-public-key',
        auth: 'auth-secret',
      })

    const formKey = defaultFormKey(testApp)
    const submit = (baseUrl: string, address: string, email: string, formEncoded = false) =>
      fetch(`${baseUrl}${intakeUrl(formKey)}`, {
        method: 'POST',
        headers: {
          'content-type': formEncoded ? 'application/x-www-form-urlencoded' : 'application/json',
          'x-forwarded-for': address,
        },
        body: formEncoded ? `email=${encodeURIComponent(email)}` : JSON.stringify({ email, name: 'Applicant' }),
      })

    await withServer(testApp, async (baseUrl) => {
      const first = await submit(baseUrl, SAME_BLOCK[0], 'a@example.com')
      expect(first.status).toBe(201)
      expect(await leadEmails(testApp)).toEqual(['a@example.com'])

      // A second host id inside the same /64, and a third spelling of that block.
      const rotated = await submit(baseUrl, SAME_BLOCK[1], 'b@example.com')
      expect(rotated.status).toBe(429)
      expect(rotated.headers.get('Retry-After')).toBe('60')
      expect(await rotated.json()).toEqual({ error: 'too_many_requests', retryAfterSeconds: 60 })
      expect(await leadEmails(testApp)).toEqual(['a@example.com'])

      const spelledOut = await submit(baseUrl, SAME_BLOCK[2], 'c@example.com', true)
      expect(spelledOut.status).toBe(429)
      expect(await leadEmails(testApp)).toEqual(['a@example.com'])

      // A different subscriber block, and an IPv4 caller, still have their own.
      const otherBlock = await submit(baseUrl, OTHER_BLOCK, 'd@example.com')
      expect(otherBlock.status).toBe(201)
      const ipv4 = await submit(baseUrl, IPV4, 'e@example.com')
      expect(ipv4.status).toBe(201)
    })

    const accepted = ['a@example.com', 'd@example.com', 'e@example.com']
    expect(await leadEmails(testApp)).toEqual(accepted)
    expect(
      await testApp.db
        .select({ isSpam: leads.isSpam })
        .from(leads)
        .orderBy(asc(leads.id)),
    ).toEqual(accepted.map(() => ({ isSpam: false })))

    await vi.waitFor(() => {
      expect(wired.sender.sent.filter((email) => email.to.includes('admin@example.com'))).toHaveLength(accepted.length)
      expect(push.sent).toHaveLength(accepted.length)
    })
    expect(inbox).toHaveLength(accepted.length)
    expect(created).toHaveLength(accepted.length)
  })
})
