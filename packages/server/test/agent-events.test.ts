import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordAgentEvent, recordTimedEvents, pruneAgentEvents } from '../src/agent-events/log.ts'
import {
  MAX_SUBSCRIPTIONS_PER_USER,
  startAgentEvents,
  sweepAgentEvents,
  type AgentEventDeps,
  type SendOutcome,
} from '../src/agent-events/subscriptions.ts'
import { createApiKey, revokeApiKey } from '../src/auth/api-keys.ts'
import { agentEvents, agentEventSubscriptions, apiKeys, leads, refreshTokens, accessTokens, stages, users } from '../src/db/schema.ts'
import { writeTimezone } from '../src/settings/zone.ts'
import { agentAuth, cleanupTestApps, createPerson, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

const DAY = 24 * 60 * 60 * 1000
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`
const URL_A = 'https://hooks.example.com/a'

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

interface Sent {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  raw: string
}

/** A callback that echoes challenges and answers events with `answers`, then 200s. */
function callback(answers: SendOutcome[] = []) {
  const sent: Sent[] = []
  const send = async (url: string, headers: Record<string, string>, raw: string): Promise<SendOutcome> => {
    const body = JSON.parse(raw) as Record<string, unknown>
    sent.push({ url, headers, body, raw })
    if (body['type'] === 'verification') return { status: 200, body: JSON.stringify({ challenge: body['challenge'] }) }
    return answers.shift() ?? { status: 200, body: '' }
  }
  return { sent, send, events: () => sent.filter((one) => 'eventId' in one.body) }
}

type Api = (path: string, init?: RequestInit) => Promise<Response>

async function harness(hook = callback(), retryDelaysMs: number[] = [1, 1]) {
  const tuning = { send: hook.send, retryDelaysMs }
  const testApp = await createTestApp({ agentEventTuning: tuning })
  const deps: AgentEventDeps = { tenant: testApp.tenant, tuning }
  const stop = startAgentEvents(deps)
  const authorization = await setupAdmin(testApp)
  const as =
    (auth: string): Api =>
    async (path, init = {}) =>
      testApp.app.request(`/api/v1${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: auth } })
  const [admin] = await testApp.db.select().from(users).limit(1)
  const { key, record } = await createApiKey(testApp.tenant, admin!.id, 'Agent').then((made) => ({ key: made.key, record: made }))
  return { testApp, deps, stop, hook, admin: as(authorization), agent: as(`Bearer ${key}`), as, adminId: admin!.id, record }
}

type Harness = Awaited<ReturnType<typeof harness>>

async function submit(testApp: TestApp, email: string): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost({ email }))
  expect(res.status).toBe(201)
  const [row] = await testApp.db.select({ id: leads.id }).from(leads).where(eq(leads.email, email))
  return row!.id
}

interface Page {
  events: { eventId: string; name: string; data: Record<string, unknown>; cursor: number }[]
  cursor: number
  truncated: boolean
  hasMore: boolean
}

async function read(api: Api, name: string, after?: number, args: Record<string, unknown> = {}, limit?: number): Promise<Page> {
  const params = new URLSearchParams({ name, arguments: JSON.stringify(args) })
  if (after !== undefined) params.set('after', String(after))
  if (limit !== undefined) params.set('limit', String(limit))
  const res = await api(`/agent-events?${params}`)
  expect(res.status).toBe(200)
  return (await res.json()) as Page
}

const until = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBeTruthy(), { timeout: 5_000, interval: 5 })

const subscribeBody = (over: Record<string, unknown> = {}) => ({ name: 'lead.created', arguments: {}, url: URL_A, secret: SECRET, ...over })

async function subscribe(api: Api, over: Record<string, unknown> = {}) {
  const res = await api('/agent-events/subscriptions', jsonPost(subscribeBody(over)))
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const list = async (api: Api) => (await (await api('/agent-events/subscriptions')).json()) as { subscriptions: { userId: number }[] }

const rowsOf = (h: Harness) => h.testApp.db.select().from(agentEventSubscriptions)
const logged = async (h: Harness, name: string) => (await h.testApp.db.select().from(agentEvents)).filter((row) => row.name === name)

describe('reading events — ADR-0042', () => {
  it('starts from now, then answers what happened since, with ids and no lead details', async () => {
    const h = await harness()
    await submit(h.testApp, 'before@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 1)
    const start = await read(h.agent, 'lead.created')
    expect(start.events).toEqual([])

    const leadId = await submit(h.testApp, 'after@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 2)
    const page = await read(h.agent, 'lead.created', start.cursor)
    expect(page.events).toHaveLength(1)
    expect(Object.keys(page.events[0]!.data).toSorted()).toEqual(['funnelId', 'leadId', 'stageId'])
    expect(page.events[0]!.data['leadId']).toBe(leadId)
    expect(JSON.stringify(page)).not.toContain('example.com')
    expect((await read(h.agent, 'lead.created', page.cursor)).events).toEqual([])
  })

  it("leaves out the reader's own changes unless asked, and says where a lead moved", async () => {
    const h = await harness()
    const leadId = await submit(h.testApp, 'move@example.com')
    const [first, second] = await h.testApp.db.select().from(stages).orderBy(stages.position)
    const { cursor } = await read(h.agent, 'lead.stage_changed')
    expect((await h.agent(`/leads/${leadId}/stage`, jsonPost({ stageId: second!.id }))).status).toBe(200)
    await until(async () => (await logged(h, 'lead.stage_changed')).length === 1)

    expect((await read(h.agent, 'lead.stage_changed', cursor)).events).toEqual([])
    const own = await read(h.agent, 'lead.stage_changed', cursor, { includeOwn: true })
    expect(own.events[0]!.data).toMatchObject({ leadId, stageId: second!.id, fromStageId: first!.id })
    expect((await read(h.admin, 'lead.stage_changed', cursor)).events).toHaveLength(1)
    expect((await read(h.admin, 'lead.stage_changed', cursor, { stageId: first!.id })).events).toEqual([])
    expect((await read(h.admin, 'lead.stage_changed', cursor, { funnelId: 999 })).events).toEqual([])
  })

  it('does not speak of a lead deleted or quarantined since', async () => {
    const h = await harness()
    const { cursor } = await read(h.agent, 'lead.created')
    const gone = await submit(h.testApp, 'gone@example.com')
    const spam = await submit(h.testApp, 'spam@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 2)
    await h.testApp.db.delete(leads).where(eq(leads.id, gone))
    await h.testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, spam))
    expect((await read(h.agent, 'lead.created', cursor)).events).toEqual([])
  })

  it('does not wake an agent for each row of an imported spreadsheet', async () => {
    const h = await harness()
    const { cursor } = await read(h.agent, 'lead.created')
    const res = await h.admin('/funnels/1/import', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: 'Email\nrow@example.com' })
    expect(res.status).toBe(201)
    const typed = await submit(h.testApp, 'form@example.com')
    await until(async () => (await logged(h, 'lead.created')).length > 0)
    expect((await read(h.agent, 'lead.created', cursor)).events.map((event) => event.data['leadId'])).toEqual([typed])
  })

  it('pages, and says when what a cursor pointed at is gone', async () => {
    const h = await harness()
    const { tenant } = h.testApp
    const leadId = await submit(h.testApp, 'page@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 1)
    const old = new Date(Date.now() - 8 * DAY)
    for (let i = 0; i < 3; i += 1) await recordAgentEvent(tenant, { name: 'lead.booked', leadId, funnelId: 1, actor: 'system' }, old)
    const start = (await logged(h, 'lead.booked'))[0]!.id
    for (let i = 0; i < 3; i += 1) await recordAgentEvent(tenant, { name: 'lead.booked', leadId, funnelId: 1, actor: 'system' })

    const first = await read(h.agent, 'lead.booked', start, {}, 2)
    expect(first).toMatchObject({ hasMore: true, truncated: false })
    expect(first.events).toHaveLength(2)
    expect((await read(h.agent, 'lead.booked', first.cursor)).events).toHaveLength(3)

    await pruneAgentEvents(tenant)
    const after = await read(h.agent, 'lead.booked', start)
    expect(after.truncated).toBe(true)
    expect(after.events).toHaveLength(3)
    // A cursor from after a backup that was since restored.
    expect(await read(h.agent, 'lead.booked', 1_000_000)).toMatchObject({ truncated: true, events: [], cursor: after.cursor })
  })

  it('keeps the newest event however old, so the position never goes back', async () => {
    const h = await harness()
    await recordAgentEvent(h.testApp.tenant, { name: 'lead.booked', leadId: 1, funnelId: 1, actor: 'system' }, new Date(0))
    const { cursor } = await read(h.agent, 'lead.booked')
    await pruneAgentEvents(h.testApp.tenant)
    expect((await read(h.agent, 'lead.booked')).cursor).toBe(cursor)
  })

  it.each([
    ['lead.created', { funnel: 1 }],
    ['lead.created', { days: 7 }],
    ['lead.went_quiet', { days: 5 }],
    ['lead.stage_changed', { stageId: 'x' }],
    ['lead.created', []],
  ])('refuses arguments %s does not take: %j', async (name, args) => {
    const h = await harness()
    const res = await h.agent(`/agent-events?name=${name}&arguments=${encodeURIComponent(JSON.stringify(args))}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_arguments' })
  })

  it('refuses an event it does not have', async () => {
    const h = await harness()
    expect((await h.agent('/agent-events?name=lead.deleted')).status).toBe(404)
  })
})

describe('events nobody causes', () => {
  it('reports a next step once, as it comes due on the business clock', async () => {
    const h = await harness()
    const { tenant, db } = h.testApp
    await writeTimezone(db, 'America/New_York')
    const timed = await submit(h.testApp, 'timed@example.com')
    const day = await submit(h.testApp, 'day@example.com')
    const past = await submit(h.testApp, 'past@example.com')
    await db.update(leads).set({ nextStepAt: '2026-06-02T09:30' }).where(eq(leads.id, timed))
    await db.update(leads).set({ nextStepAt: '2026-06-02' }).where(eq(leads.id, day))
    await db.update(leads).set({ nextStepAt: '2026-06-01' }).where(eq(leads.id, past))
    const due = async () => (await logged(h, 'lead.follow_up_due')).map((row) => row.leadId)

    // 07:59 in New York; the first pass only starts the clock.
    await recordTimedEvents(tenant, new Date('2026-06-02T11:59:00Z'))
    expect(await due()).toEqual([])
    await recordTimedEvents(tenant, new Date('2026-06-02T12:00:00Z'))
    expect(await due()).toEqual([day])
    await recordTimedEvents(tenant, new Date('2026-06-02T13:31:00Z'))
    await recordTimedEvents(tenant, new Date('2026-06-02T13:32:00Z'))
    expect(await due()).toEqual([day, timed])
  })

  it('reports a silence once per step, and not for a lead that was answered or is closed', async () => {
    const h = await harness()
    const { tenant, db } = h.testApp
    const now = Date.now()
    const start = new Date(now - 3 * DAY + 60_000)
    const quiet = await submit(h.testApp, 'quiet@example.com')
    const replied = await submit(h.testApp, 'replied@example.com')
    const closed = await submit(h.testApp, 'closed@example.com')
    const [terminal] = await db.select().from(stages).where(eq(stages.isTerminal, true)).limit(1)
    await db.update(leads).set({ stageEnteredAt: start })
    await db.update(leads).set({ lastReplyAt: new Date(now) }).where(eq(leads.id, replied))
    await db.update(leads).set({ currentStageId: terminal!.id }).where(eq(leads.id, closed))

    await recordTimedEvents(tenant, new Date(now))
    expect(await logged(h, 'lead.went_quiet')).toEqual([])
    await recordTimedEvents(tenant, new Date(now + 2 * 60_000))
    await recordTimedEvents(tenant, new Date(now + 3 * 60_000))
    const rows = await logged(h, 'lead.went_quiet')
    expect(rows.map((row) => [row.leadId, JSON.parse(row.data)])).toEqual([[quiet, { days: 3 }]])
    expect((await read(h.agent, 'lead.went_quiet', 0, { days: 3 })).events).toHaveLength(1)
    expect((await read(h.agent, 'lead.went_quiet', 0)).events).toEqual([])
  })
})

describe('webhook subscriptions', () => {
  it('challenges the URL, then posts each event signed with the client secret', async () => {
    const h = await harness()
    const made = await subscribe(h.agent)
    expect(made.status).toBe(200)
    expect(made.body).toMatchObject({ truncated: false })
    expect(made.body['deliveryStatus']).toBeUndefined()
    expect(h.hook.sent[0]!.body['type']).toBe('verification')

    const leadId = await submit(h.testApp, 'hook@example.com')
    await until(() => h.hook.events().length === 1)
    const { headers, body, raw, url } = h.hook.events()[0]!
    expect(url).toBe(URL_A)
    expect(body).toMatchObject({ name: 'lead.created', data: { leadId } })
    expect(typeof body['cursor']).toBe('string')
    expect(raw).not.toContain('hook@example.com')
    expect(headers['webhook-id']).toBe(body['eventId'])
    expect(headers['X-MCP-Subscription-Id']).toBe(made.body['id'])
    const signature = createHmac('sha256', Buffer.alloc(32, 7)).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${raw}`)
    expect(headers['webhook-signature']).toBe(`v1,${signature.digest('base64')}`)
  })

  it.each([
    [{ status: 200, body: '{"challenge":"wrong"}' }, 'challenge_failed'],
    [{ status: 200, body: 'ok' }, 'challenge_failed'],
    [{ status: 404, body: '' }, 'http_4xx'],
    [{ error: 'timeout' } as const, 'timeout'],
  ])('stores nothing when the challenge gets %j', async (answer, reason) => {
    const h = await harness({ ...callback(), send: async () => answer })
    const made = await subscribe(h.agent)
    expect(made).toEqual({ status: 422, body: { error: 'callback_failed', reason } })
    expect(await rowsOf(h)).toEqual([])
  })

  it('renews in place, whatever order the arguments come in, and signs with both secrets for a while', async () => {
    const h = await harness()
    const args = { funnelId: 1, stageId: 2 }
    const first = await subscribe(h.agent, { name: 'lead.stage_changed', arguments: args })
    const next = `whsec_${Buffer.alloc(24, 9).toString('base64')}`
    const again = await subscribe(h.agent, { name: 'lead.stage_changed', arguments: { stageId: 2, funnelId: 1 }, secret: next })
    expect(again.body['id']).toBe(first.body['id'])
    expect(again.body['deliveryStatus']).toMatchObject({ active: true, lastError: null })
    expect(await rowsOf(h)).toHaveLength(1)
    // One challenge: the URL was proven already.
    expect(h.hook.sent).toHaveLength(1)

    const leadId = await submit(h.testApp, 'rotate@example.com')
    await h.admin(`/leads/${leadId}/stage`, jsonPost({ stageId: 2 }))
    await until(() => h.hook.events().length === 1)
    expect(h.hook.events()[0]!.headers['webhook-signature']!.split(' ')).toHaveLength(2)
  })

  it('grants a day at most, also when asked for no expiry', async () => {
    const h = await harness()
    for (const [ttlMs, grant] of [[null, DAY], [undefined, DAY], [90 * DAY, DAY], [600_000, 600_000], [0, 60_000]] as const) {
      const { body } = await subscribe(h.agent, { ttlMs })
      expect(Math.abs(Date.parse(String(body['refreshBefore'])) - Date.now() - grant)).toBeLessThan(5_000)
    }
  })

  it.each([
    [{ name: 'lead.deleted' }, 404, 'unknown_event'],
    [{ arguments: { nope: 1 } }, 400, 'invalid_arguments'],
    [{ url: 'http://hooks.example.com/' }, 400, 'invalid_url'],
    [{ url: 'https://user:pass@hooks.example.com/' }, 400, 'invalid_url'],
    [{ url: 'https://hooks.example.com/#x' }, 400, 'invalid_url'],
    [{ secret: 'short' }, 400, 'invalid_secret'],
    [{ secret: `whsec_${Buffer.alloc(8).toString('base64')}` }, 400, 'invalid_secret'],
    [{ cursor: 'x' }, 400, 'invalid_request'],
    [{ ttlMs: -1 }, 400, 'invalid_request'],
  ])('refuses %j', async (over, status, error) => {
    const h = await harness()
    expect(await subscribe(h.agent, over)).toEqual({ status, body: { error } })
    expect(h.hook.sent).toEqual([])
  })

  it('never reaches a private or loopback address', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    for (const host of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '[::1]', 'localhost']) {
      const res = await testApp.app.request('/api/v1/agent-events/subscriptions', jsonPost(subscribeBody({ url: `https://${host}/` }), { authorization }))
      expect(await res.json()).toEqual({ error: 'callback_failed', reason: 'connection_refused' })
    }
  })

  it('retries under one id, then holds the event until the client renews', async () => {
    const hook = callback([{ status: 500, body: '' }, { error: 'timeout' }, { status: 503, body: '' }])
    const h = await harness(hook)
    await subscribe(h.agent)
    await submit(h.testApp, 'one@example.com')
    await until(async () => (await rowsOf(h))[0]?.suspendedAt !== null)
    expect(new Set(hook.events().map((one) => one.headers['webhook-id'])).size).toBe(1)
    expect(hook.events()).toHaveLength(3)
    await submit(h.testApp, 'two@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 2)
    expect(hook.events()).toHaveLength(3)

    const renewed = await subscribe(h.agent)
    expect(renewed.body['deliveryStatus']).toMatchObject({ active: false, lastError: 'http_5xx' })
    await until(() => hook.events().length === 5)
    const ids = hook.events().map((one) => (one.body['data'] as { leadId: number }).leadId)
    expect(ids[3]).toBe(ids[0])
    expect(ids[4]).toBeGreaterThan(ids[3]!)
    await until(async () => (await rowsOf(h))[0]?.lastError === null)
  })

  it('resumes after a restart from the last event accepted', async () => {
    const h = await harness()
    await subscribe(h.agent)
    await submit(h.testApp, 'first@example.com')
    await until(() => h.hook.events().length === 1)
    h.stop()
    // Stored, with nothing listening to send it.
    await recordAgentEvent(h.testApp.tenant, { name: 'lead.created', leadId: 1, funnelId: 1, actor: 'system' })
    expect(h.hook.events()).toHaveLength(1)
    await sweepAgentEvents(h.deps)
    await until(() => h.hook.events().length === 2)
  })

  it('starts from a cursor the client kept', async () => {
    const h = await harness()
    const { cursor } = await read(h.agent, 'lead.created')
    await submit(h.testApp, 'kept@example.com')
    await until(async () => (await logged(h, 'lead.created')).length === 1)
    expect((await subscribe(h.agent, { cursor })).body).toMatchObject({ truncated: false, cursor })
    await until(() => h.hook.events().length === 1)
    // Nothing older than the client wants.
    await h.testApp.db.update(agentEvents).set({ occurredAt: new Date(Date.now() - DAY) })
    expect((await subscribe(h.agent, { url: 'https://hooks.example.com/b', cursor, maxAgeMs: 1_000 })).body).toMatchObject({ truncated: true })
  })

  it('ends on 410, on unsubscribe, and past its time', async () => {
    const h = await harness(callback([{ status: 410, body: '' }]))
    await subscribe(h.agent)
    await submit(h.testApp, 'gone@example.com')
    await until(async () => (await rowsOf(h)).length === 0)

    await subscribe(h.agent)
    const end = () => h.agent('/agent-events/subscriptions/end', jsonPost({ name: 'lead.created', url: URL_A }))
    expect((await end()).status).toBe(204)
    expect((await end()).status).toBe(204)
    expect(await rowsOf(h)).toEqual([])

    await subscribe(h.agent)
    await sweepAgentEvents(h.deps, new Date(Date.now() + 2 * DAY))
    expect(await rowsOf(h)).toEqual([])
  })

  it('ends when the API key is revoked, telling the callback', async () => {
    const h = await harness()
    await subscribe(h.agent)
    const [key] = await h.testApp.db.select().from(apiKeys)
    await revokeApiKey(h.testApp.tenant, key!.id, h.adminId)
    await submit(h.testApp, 'revoked@example.com')
    await until(async () => (await rowsOf(h)).length === 0)
    await until(() => h.hook.sent.at(-1)!.body['type'] === 'terminated')
    expect(h.hook.events()).toEqual([])
  })

  it('ends when the person is deactivated or disconnects the client', async () => {
    const h = await harness()
    const person = await createPerson(h.testApp, { email: 'user@example.com', role: 'user' })
    const { authorization } = await agentAuth(h.testApp, person)
    expect((await subscribe(h.as(authorization))).status).toBe(200)
    await submit(h.testApp, 'held@example.com')
    await until(() => h.hook.events().length === 1)
    await h.testApp.db.delete(refreshTokens)
    await h.testApp.db.delete(accessTokens)
    await submit(h.testApp, 'unheld@example.com')
    await until(async () => (await rowsOf(h)).length === 0)
    expect(h.hook.events()).toHaveLength(1)

    const again = await agentAuth(h.testApp, person)
    expect((await subscribe(h.as(again.authorization))).status).toBe(200)
    await h.testApp.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, person))
    await submit(h.testApp, 'disabled@example.com')
    await until(async () => (await rowsOf(h)).length === 0)
    expect(h.hook.events()).toHaveLength(1)
  })

  it("lists without secrets: everyone's to an admin, their own to a user, who can end only theirs", async () => {
    const h = await harness()
    const made = await subscribe(h.agent)
    const person = await createPerson(h.testApp, { email: 'user@example.com', role: 'user' })
    const user = h.as((await agentAuth(h.testApp, person)).authorization)
    await subscribe(user)
    expect((await list(h.admin)).subscriptions).toHaveLength(2)
    expect((await list(user)).subscriptions.map((one) => one.userId)).toEqual([person])
    expect(JSON.stringify(await list(h.admin))).not.toContain('whsec_')
    expect((await user(`/agent-events/subscriptions/${String(made.body['id'])}`, { method: 'DELETE' })).status).toBe(404)
    expect((await h.admin(`/agent-events/subscriptions/${String(made.body['id'])}`, { method: 'DELETE' })).status).toBe(204)
  })

  it('stops at the limit per person, without calling out', async () => {
    const h = await harness()
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER; i += 1) {
      expect((await subscribe(h.agent, { url: `https://hooks.example.com/${i}` })).status).toBe(200)
    }
    const sent = h.hook.sent.length
    expect(await subscribe(h.agent, { url: 'https://hooks.example.com/more' })).toEqual({ status: 409, body: { error: 'too_many_subscriptions' } })
    expect(h.hook.sent).toHaveLength(sent)
  })
})
