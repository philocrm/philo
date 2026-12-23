import { desc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads, pushSubscriptions, users } from '../src/db/schema.ts'
import {
  dueFollowUps,
  formatNextStepAt,
  renderDigestEmail,
  runDigestIfOwed,
  sendDigest,
  type DigestDeps,
} from '../src/digest/service.ts'
import type { SendPush } from '../src/push/service.ts'
import { localClock, readDigestLastSent, writeTimezone } from '../src/settings/zone.ts'
import {
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  recordingSender,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

// ADR-0017's daily digest: due follow-ups by email and push, once a day.

afterEach(async () => {
  await cleanupTestApps()
})

const DAY_MS = 86_400_000
const day = (days: number) => localClock('UTC', new Date(Date.now() + days * DAY_MS)).today

async function submit(testApp: TestApp, name: string, nextStepAt: string | null, note: string | null = null): Promise<number> {
  const res = await testApp.app.request(
    `/api/intake/${defaultFormKey(testApp)}`,
    jsonPost({ name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` }),
  )
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const [row] = await testApp.db.select({ id: leads.id }).from(leads).orderBy(desc(leads.id)).limit(1)
  await testApp.db.update(leads).set({ nextStepAt, nextStepNote: note }).where(eq(leads.id, row!.id))
  return row!.id
}

function recordingPush() {
  const sent: { endpoint: string; payload: { notification: Record<string, string> } }[] = []
  const send: SendPush = async (subscription, payload) => {
    sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) as never })
  }
  return { sent, send }
}

function digestDeps(testApp: TestApp, sender = recordingSender(), push = recordingPush()): DigestDeps & {
  sender: ReturnType<typeof recordingSender>
  pushes: ReturnType<typeof recordingPush>
} {
  return {
    tenant: testApp.tenant,
    createSender: sender.factory,
    push: { tenant: testApp.tenant, vapidKeys: { publicKey: testApp.vapidPublicKey, privateKey: 'private' }, send: push.send },
    sender,
    pushes: push,
  }
}

async function subscribe(testApp: TestApp, userId: number, endpoint: string) {
  await testApp.db.insert(pushSubscriptions).values({ userId, endpoint, p256dh: 'BNc-public-key', auth: 'auth-secret' })
}

describe('what is due', () => {
  it('lists due, non-spam steps overdue first, and counts the overdue ones', async () => {
    const testApp = await createTestApp()
    await submit(testApp, 'Today', day(0))
    await submit(testApp, 'Late', day(-3))
    await submit(testApp, 'Later', day(2))
    await submit(testApp, 'None', null)
    const spam = await submit(testApp, 'Spam', day(-1))
    await testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, spam))

    const due = await dueFollowUps(testApp.db, localClock('UTC'))
    expect(due.items.map((item) => item.name)).toEqual(['Late', 'Today'])
    expect(due.total).toBe(2)
    expect(due.overdue).toBe(1)
    expect(due.items[0]?.overdue).toBe(true)
  })
})

describe('the email', () => {
  it('escapes what came from a lead and links each one and the list', () => {
    const { subject, html } = renderDigestEmail(
      {
        items: [
          { id: 4, name: '<b>Dana</b>', email: null, phone: null, funnelName: 'Drivers', stageName: 'New', at: '2026-12-08T14:00', note: 'Call & <ask>', overdue: true },
        ],
        total: 3,
        overdue: 1,
      },
      'https://philo.example.com/',
      'Example Co',
    )
    expect(subject).toBe('3 follow-ups due (1 overdue) · Example Co')
    expect(html).toContain('&lt;b&gt;Dana&lt;/b&gt;')
    expect(html).toContain('Call &amp; &lt;ask&gt;')
    expect(html).not.toContain('<b>Dana')
    expect(html).toContain('href="https://philo.example.com/leads/4"')
    expect(html).toContain('href="https://philo.example.com/follow-ups"')
    expect(html).toContain('And 2 more.')
    expect(html).toContain('overdue')
  })

  it('speaks the recipient’s own language — ADR-0040', () => {
    const { subject, html } = renderDigestEmail(
      {
        items: [
          { id: 4, name: null, email: null, phone: null, funnelName: 'Drivers', stageName: 'New', at: '2026-12-08', note: null, overdue: true },
        ],
        total: 1,
        overdue: 1,
      },
      'https://philo.example.com/',
      '',
      'es',
    )
    expect(subject).toBe('1 seguimiento pendiente (1 atrasado)')
    expect(html).toContain('Prospecto 4')
    expect(html).toContain('Abrir la lista de seguimientos')
    expect(formatNextStepAt('2026-12-08', 'es')).toBe('mar, 8 dic')
  })

  it('formats the stored wall-clock value as written', () => {
    expect(formatNextStepAt('2026-12-08')).toBe('Tue, Dec 8')
    expect(formatNextStepAt('2026-12-08T14:05')).toBe('Tue, Dec 8, 2:05 PM')
  })
})

describe('sending', () => {
  it('emails and pushes every user with access, one message each, and skips anyone who opted out', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    const colleague = await createPerson(testApp, { email: 'sam@example.com', role: 'user' })
    const optedOut = await createPerson(testApp, { email: 'pat@example.com', role: 'user' })
    const disabled = await createPerson(testApp, { email: 'gone@example.com', role: 'user' })
    await testApp.db.update(users).set({ followUpDigest: false }).where(eq(users.id, optedOut))
    await testApp.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, disabled))
    await subscribe(testApp, colleague, 'https://push.example.com/sam')
    await subscribe(testApp, optedOut, 'https://push.example.com/pat')
    await submit(testApp, 'Dana', day(-1), 'Call back about start date')

    const deps = digestDeps(testApp)
    const outcome = await sendDigest(deps)

    expect(outcome.due).toBe(1)
    expect(deps.sender.sent.map((email) => email.to)).toEqual([['admin@example.com'], ['sam@example.com']])
    expect(deps.sender.sent[0]?.subject).toBe('1 follow-up due (1 overdue) · Example Co')
    expect(deps.sender.sent[0]?.html).toContain('Call back about start date')
    expect(deps.pushes.sent.map((push) => push.endpoint)).toEqual(['https://push.example.com/sam'])
    expect(deps.pushes.sent[0]?.payload.notification).toMatchObject({
      title: '1 follow-up due (1 overdue)',
      body: 'Open Philo to see them.',
      navigate: `${TEST_APP_URL}/follow-ups`,
      tag: 'philo-follow-ups',
    })
  })

  it('sends nothing on a day with nothing due', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    await submit(testApp, 'Later', day(3))

    const deps = digestDeps(testApp)
    expect((await sendDigest(deps)).due).toBe(0)
    expect(deps.sender.sent).toEqual([])
  })

  it('one refused email does not cost the others theirs', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    await createPerson(testApp, { email: 'sam@example.com', role: 'user' })
    await submit(testApp, 'Dana', day(0))

    const deps = digestDeps(testApp, recordingSender({ failOn: (email) => email.to.includes('admin@example.com') }))
    const outcome = await sendDigest(deps)
    expect(outcome.emailed).toBe(1)
    expect(deps.sender.sent.map((email) => email.to)).toEqual([['sam@example.com']])
  })
})

describe('once a day, at the digest hour', () => {
  it('waits for the hour, sends once, and does not send again that day', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    await writeTimezone(testApp.db, 'UTC')
    const today = localClock('UTC').today
    await submit(testApp, 'Dana', today)
    const deps = digestDeps(testApp)

    const early = new Date(`${today}T07:59:00Z`)
    const atHour = new Date(`${today}T08:00:00Z`)
    const later = new Date(`${today}T15:00:00Z`)
    expect(await runDigestIfOwed(deps, early)).toBeUndefined()
    expect(deps.sender.sent).toHaveLength(0)

    expect((await runDigestIfOwed(deps, atHour))?.due).toBe(1)
    expect(deps.sender.sent).toHaveLength(1)
    expect(await readDigestLastSent(testApp.db)).toBe(today)

    expect(await runDigestIfOwed(deps, later)).toBeUndefined()
    expect(deps.sender.sent).toHaveLength(1)
  })

  it('makes up a missed hour later the same day', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    const today = localClock('UTC').today
    await submit(testApp, 'Dana', today)
    const deps = digestDeps(testApp)

    expect((await runDigestIfOwed(deps, new Date(`${today}T22:30:00Z`)))?.due).toBe(1)
  })
})

describe('settings', () => {
  it('the digest hour is admin-set, 0 to 23, default 8', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const patch = (body: unknown) =>
      testApp.app.request('/api/v1/settings/schedule', {
        method: 'PATCH',
        headers: { authorization: admin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    let res = await testApp.app.request('/api/v1/settings/schedule', { headers: { authorization: admin } })
    expect(await res.json()).toEqual({ settings: { timezone: 'UTC', digestHour: 8 } })
    res = await patch({ digestHour: 24 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_digest_hour' })
    res = await patch({ digestHour: 6, timezone: 'America/Chicago' })
    expect(await res.json()).toEqual({ settings: { timezone: 'America/Chicago', digestHour: 6 } })
    // Neither is written when one is refused.
    res = await patch({ digestHour: 7, timezone: 'Nowhere/Else' })
    expect(res.status).toBe(400)
    res = await testApp.app.request('/api/v1/settings/schedule', { headers: { authorization: admin } })
    expect(await res.json()).toEqual({ settings: { timezone: 'America/Chicago', digestHour: 6 } })
  })

  it('each person turns their own digest off from their account', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const userId = await createPerson(testApp, { email: 'sam@example.com', role: 'user' })
    const authorization = await operatorAuth(testApp, userId)
    const patch = (body: unknown) =>
      testApp.app.request('/api/v1/account', {
        method: 'PATCH',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    let res = await testApp.app.request('/api/v1/account', { headers: { authorization } })
    expect(((await res.json()) as { account: { followUpDigest: boolean } }).account.followUpDigest).toBe(true)
    res = await patch({ followUpDigest: 'no' })
    expect(res.status).toBe(400)
    res = await patch({ followUpDigest: false })
    expect(((await res.json()) as { account: { followUpDigest: boolean } }).account.followUpDigest).toBe(false)
    const [row] = await testApp.db.select({ on: users.followUpDigest }).from(users).where(eq(users.id, userId))
    expect(row?.on).toBe(false)
  })
})
