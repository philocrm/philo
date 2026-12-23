import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import { leadEvents, leadMessages, leads, stages } from '../src/db/schema.ts'
import type { BulkPreview, BulkResult } from '../src/leads/bulk.ts'
import {
  agentAuth,
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  settle,
  setupAdmin,
  type RecordingSender,
  type TestApp,
} from './support/app.ts'

// Bulk actions on the lead list — ADR-0042.

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

interface Setup {
  testApp: TestApp
  sender: RecordingSender
  admin: string
  user: string
  userId: number
  stageIds: number[]
  api: (method: string, path: string, body?: unknown, authorization?: string) => Promise<Response>
  add: (lead: Record<string, unknown>) => Promise<number>
  preview: (leadIds: unknown, action: unknown, authorization?: string) => Promise<BulkPreview>
  apply: (preview: BulkPreview, action: unknown, authorization?: string) => Promise<BulkResult>
}

async function setup(options: { email?: boolean } = {}): Promise<Setup> {
  const sender = recordingSender()
  const testApp = await createTestApp({ createEmailSender: sender.factory })
  const admin = await setupAdmin(testApp)
  const userId = await createPerson(testApp)
  const user = await operatorAuth(testApp, userId)
  if (options.email !== false) await configureEmail(testApp)
  const stageIds = (await testApp.db.select({ id: stages.id }).from(stages).orderBy(asc(stages.position))).map((row) => row.id)
  const api: Setup['api'] = async (method, path, body, authorization = user) =>
    await testApp.app.request(`/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  return {
    testApp,
    sender,
    admin,
    user,
    userId,
    stageIds,
    api,
    add: async (lead) => {
      const res = await api('POST', '/leads', lead)
      expect(res.status).toBe(201)
      return ((await res.json()) as { lead: { id: number } }).lead.id
    },
    preview: async (leadIds, action, authorization) => {
      const res = await api('POST', '/leads/bulk/preview', { leadIds, action }, authorization)
      expect(res.status).toBe(200)
      return ((await res.json()) as { preview: BulkPreview }).preview
    },
    apply: async (preview, action, authorization) => {
      const items = preview.items.filter((item) => item.hash !== null).map(({ leadId, hash }) => ({ leadId, hash }))
      const res = await api('POST', '/leads/bulk', { items, action }, authorization)
      expect(res.status).toBe(200)
      return (await res.json()) as BulkResult
    },
  }
}

async function stageOf(testApp: TestApp, id: number): Promise<number | undefined> {
  return (await testApp.db.select({ stage: leads.currentStageId }).from(leads).where(eq(leads.id, id)))[0]?.stage
}

const statuses = (result: BulkResult) => Object.fromEntries(result.results.map((one) => [one.leadId, one.status]))

describe('bulk move', () => {
  it('previews without changing anything, then moves each lead with its own timeline entry', async () => {
    const { testApp, stageIds, add, preview, apply, userId } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const b = await add({ name: 'Sam', email: 'sam@example.com' })
    const already = await add({ name: 'Kim', email: 'kim@example.com', stageId: stageIds[1] })
    const action = { type: 'move', stageId: stageIds[1] }

    const shown = await preview([a, b, already, 9999, a], action)
    expect(shown).toMatchObject({ ready: 2, skipped: 2, stage: { id: stageIds[1], isTerminal: false, startsSequence: false } })
    expect(shown.items.map((item) => item.skipped)).toEqual([null, null, 'unchanged', 'not_found'])
    expect(await stageOf(testApp, a)).toBe(stageIds[0])

    const seen: string[] = []
    testApp.tenant.feed.listen((event) => seen.push(`${event.type}:${event.data.lead?.id}`))
    const result = await apply(shown, action)
    expect(result.done).toBe(2)
    expect(await stageOf(testApp, a)).toBe(stageIds[1])
    expect(await stageOf(testApp, b)).toBe(stageIds[1])
    expect(seen).toEqual([`lead.stage_changed:${a}`, `lead.stage_changed:${b}`])
    const moves = await testApp.db.select().from(leadEvents).where(eq(leadEvents.type, 'stage_changed'))
    expect(moves.map((event) => [event.leadId, event.actor])).toEqual([
      [a, `user:${userId}`],
      [b, `user:${userId}`],
    ])
  })

  it('leaves a lead someone moved after the preview, and moves the rest', async () => {
    const { testApp, stageIds, api, add, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const b = await add({ name: 'Sam', email: 'sam@example.com' })
    const action = { type: 'move', stageId: stageIds[1] }
    const shown = await preview([a, b], action)
    await api('POST', `/leads/${a}/stage`, { stageId: stageIds[2] })
    expect(statuses(await apply(shown, action))).toEqual({ [a]: 'changed', [b]: 'done' })
    expect(await stageOf(testApp, a)).toBe(stageIds[2])
  })

  it('refuses a hash from a different action', async () => {
    const { testApp, stageIds, add, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const shown = await preview([a], { type: 'move', stageId: stageIds[1] })
    expect(statuses(await apply(shown, { type: 'move', stageId: stageIds[2] }))).toEqual({ [a]: 'changed' })
    expect(await stageOf(testApp, a)).toBe(stageIds[0])
  })

  it('closes with one answer for the field the stage asks for', async () => {
    const { stageIds, admin, api, add, preview, apply } = await setup()
    const funnels = (await (await api('GET', '/funnels')).json()) as { funnels: { id: number }[] }
    const funnel = funnels.funnels[0]!.id
    const made = await api(
      'POST',
      `/funnels/${funnel}/fields`,
      { key: 'close_reason', label: 'Close reason', type: 'select', options: [{ value: 'no_reply', label: 'No reply' }, { value: 'withdrew', label: 'Withdrew' }] },
      admin,
    )
    expect(made.status).toBe(201)
    const { fields } = (await (await api('GET', `/funnels/${funnel}/fields`)).json()) as { fields: { id: number }[] }
    const closed = stageIds.at(-1)!
    expect((await api('PATCH', `/stages/${closed}`, { askFieldId: fields[0]!.id }, admin)).status).toBe(200)
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const b = await add({ name: 'Sam', email: 'sam@example.com', fieldValues: { close_reason: 'withdrew' } })

    const bad = await api('POST', '/leads/bulk/preview', { leadIds: [a], action: { type: 'move', stageId: closed, answer: 'nope' } })
    expect([bad.status, await bad.json()]).toEqual([422, { error: 'invalid_answer' }])

    const action = { type: 'move', stageId: closed, answer: 'no_reply' }
    const shown = await preview([a, b], action)
    expect(shown.stage?.isTerminal).toBe(true)
    expect(shown.items.map((item) => item.replacesAnswer)).toEqual([false, true])
    expect((await apply(shown, action)).done).toBe(2)
    for (const id of [a, b]) {
      const { lead } = (await (await api('GET', `/leads/${id}`)).json()) as { lead: { fieldValues: unknown; stageId: number } }
      expect(lead).toMatchObject({ stageId: closed, fieldValues: { close_reason: 'no_reply' } })
    }
  })

  it("sends the stage's email only when asked, and says who gets none", async () => {
    const { sender, testApp, stageIds, admin, api, add, preview, apply } = await setup()
    await api('PATCH', `/settings/email/templates/stage_changed:${stageIds[1]}`, { subject: 'Hello {{lead.name}}', body: '<p>Hi {{lead.name}}</p>' }, admin)
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const b = await add({ name: 'Sam', phone: '555-0100' })
    const silent = await preview([a], { type: 'move', stageId: stageIds[1] })
    expect(silent.items[0]).toMatchObject({ email: null, emailSkipped: null })

    const action = { type: 'move', stageId: stageIds[1], sendEmail: true }
    const shown = await preview([a, b], action)
    expect(shown.items[0]?.email).toMatchObject({ to: 'dana@example.com', subject: 'Hello Dana', draft: false })
    expect(shown.items[1]).toMatchObject({ skipped: null, email: null, emailSkipped: 'no_email' })
    const result = await apply(shown, action)
    expect(result.results.map((one) => one.email)).toEqual(['sending', null])
    await settle(testApp.db)
    expect(sender.sent.map((mail) => mail.subject)).toEqual(['Hello Dana'])
  })
})

describe('bulk message', () => {
  const action = { type: 'message', subject: 'Hi {{lead.name}}', body: 'Are you still interested, {{lead.name}}?' }

  it('writes to each lead on its own, once per address', async () => {
    const { sender, testApp, add, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const b = await add({ name: 'Sam', email: 'sam@example.com' })
    const twin = await add({ name: 'Dana again', email: 'DANA@example.com' })
    const phone = await add({ name: 'Kim', phone: '555-0100' })
    const spam = await add({ name: 'Bot', email: 'bot@example.com' })
    await testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, spam))

    const shown = await preview([a, b, twin, phone, spam], action)
    expect(shown.items.map((item) => item.skipped)).toEqual([null, null, 'duplicate_email', 'no_email', 'spam'])
    expect(shown.items[0]?.email).toEqual({ to: 'dana@example.com', subject: 'Hi Dana', text: 'Are you still interested, Dana?', draft: false })
    expect(await testApp.db.select().from(leadMessages)).toEqual([])

    expect((await apply(shown, action)).done).toBe(2)
    await settle(testApp.db)
    expect(sender.sent.map((mail) => [mail.to, mail.subject])).toEqual([
      [['dana@example.com'], 'Hi Dana'],
      [['sam@example.com'], 'Hi Sam'],
    ])
  })

  it('sends nothing when the same preview is applied twice', async () => {
    const { testApp, add, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const shown = await preview([a], action)
    await apply(shown, action)
    expect(statuses(await apply(shown, action))).toEqual({ [a]: 'changed' })
    expect(await testApp.db.select().from(leadMessages)).toHaveLength(1)
  })

  it('runs one apply at a time', async () => {
    const { testApp, add, api, preview } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const shown = await preview([a], action)
    const items = shown.items.map(({ leadId, hash }) => ({ leadId, hash }))
    const both = await Promise.all([
      api('POST', '/leads/bulk', { items, action }),
      api('POST', '/leads/bulk', { items, action }),
    ])
    expect(both.some((res) => res.status === 200)).toBe(true)
    expect(await testApp.db.select().from(leadMessages)).toHaveLength(1)
  })

  it('leaves a lead whose email address changed after the preview', async () => {
    const { testApp, add, api, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const shown = await preview([a], action)
    await api('PATCH', `/leads/${a}`, { email: 'other@example.com' })
    expect(statuses(await apply(shown, action))).toEqual({ [a]: 'changed' })
    expect(await testApp.db.select().from(leadMessages)).toEqual([])
  })

  it("saves drafts when asked, and for an agent where the funnel holds agents' mail", async () => {
    const { testApp, sender, admin, userId, add, api, preview, apply } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const asked = { ...action, draft: true }
    const drafts = await preview([a], asked)
    expect(drafts.items[0]?.email?.draft).toBe(true)
    expect((await apply(drafts, asked)).results[0]?.email).toBe('draft')

    const { funnels } = (await (await api('GET', '/funnels')).json()) as { funnels: { id: number }[] }
    expect((await api('PATCH', `/funnels/${funnels[0]!.id}`, { approval: 'agents' }, admin)).status).toBe(200)
    const { authorization } = await agentAuth(testApp, userId)
    const shown = await preview([a], action, authorization)
    expect(shown.items[0]?.email?.draft).toBe(true)
    // A person's own preview of the same message says it will send, so its hash is not the agent's.
    expect((await preview([a], action)).items[0]?.hash).not.toBe(shown.items[0]?.hash)
    await apply(shown, action, authorization)
    await settle(testApp.db)
    expect(sender.sent).toEqual([])
    expect((await testApp.db.select().from(leadMessages)).map((row) => row.status)).toEqual(['draft', 'draft'])
  })

  it('says email is not set up instead of queueing', async () => {
    const { add, preview } = await setup({ email: false })
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    expect((await preview([a], action)).items[0]?.skipped).toBe('not_configured')
  })
})

describe('bulk requests', () => {
  it('refuses what it cannot read', async () => {
    const { api, add } = await setup()
    const a = await add({ name: 'Dana', email: 'dana@example.com' })
    const cases: [unknown, unknown, number, string][] = [
      [[], { type: 'move', stageId: 1 }, 400, 'invalid_request'],
      [['1'], { type: 'move', stageId: 1 }, 400, 'invalid_request'],
      [[a], { type: 'delete' }, 400, 'invalid_request'],
      [[a], { type: 'move', stageId: 9999 }, 422, 'invalid_stage'],
      [[a], { type: 'message', subject: ' ', body: 'x' }, 400, 'invalid_subject'],
      [[a], { type: 'message', subject: 'x', body: '' }, 400, 'invalid_body'],
      [[a], { type: 'message', subject: 'x', body: '{{#if' }, 400, 'invalid_template'],
      [Array.from({ length: 201 }, (_, index) => index + 1), { type: 'move', stageId: 1 }, 400, 'too_many_leads'],
    ]
    for (const [leadIds, action, status, error] of cases) {
      const res = await api('POST', '/leads/bulk/preview', { leadIds, action })
      expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, error])
    }
    const apply = await api('POST', '/leads/bulk', { items: [{ leadId: a }], action: { type: 'move', stageId: 1 } })
    expect(apply.status).toBe(400)
  })
})
