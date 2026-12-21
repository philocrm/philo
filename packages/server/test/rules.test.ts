import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leads, leadEvents, stages } from '../src/db/schema.ts'
import { ChangeFeed } from '../src/events/feed.ts'
import { onlyTenant } from '../src/tenancy/jobs.ts'
import { MAX_RULE_HOURS, MAX_RULES, startRuleRunner, sweepRules } from '../src/rules/service.ts'
import { stageRules } from '../src/db/schema.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// ADR-0014's last slice: stage-timer rules — created disabled, enabled against
// a preview's count, and run by a sweep that re-checks every move.

afterEach(async () => {
  await cleanupTestApps()
})

const HOUR = 3_600_000

interface Rule {
  id: number
  funnelId: number
  fromStageId: number
  toStageId: number
  condition: string
  hours: number
  enabled: boolean
  actor: string
}

interface Preview {
  total: number
  leads: { id: number; name: string | null; stageEnteredAt: string; lastContactAt: string | null }[]
}

async function request(method: string, body: unknown, authorization: string): Promise<RequestInit> {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

/** The default funnel and its stages, in board order. */
async function funnel(testApp: TestApp): Promise<{ id: number; stageIds: number[] }> {
  const rows = await testApp.db.select({ id: stages.id, funnelId: stages.pipelineId }).from(stages).orderBy(asc(stages.pipelineId), asc(stages.position))
  const id = rows[0]!.funnelId
  return { id, stageIds: rows.filter((r) => r.funnelId === id).map((r) => r.id) }
}

async function createRule(testApp: TestApp, auth: string, body: Record<string, unknown>, funnelId?: number) {
  const id = funnelId ?? (await funnel(testApp)).id
  const res = await testApp.app.request(`/api/v1/funnels/${id}/rules`, jsonPost(body, { authorization: auth }))
  return { status: res.status, body: (await res.json()) as { rule: Rule; error?: string } }
}

async function rule(testApp: TestApp, auth: string, body: Record<string, unknown> = {}): Promise<Rule> {
  const [a, b] = (await funnel(testApp)).stageIds
  const created = await createRule(testApp, auth, { fromStageId: a, toStageId: b, condition: 'time_in_stage', hours: 24, ...body })
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`)
  return created.body.rule
}

async function preview(testApp: TestApp, auth: string, r: Rule, draft?: Record<string, unknown>) {
  const res = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules/${r.id}/preview`, jsonPost(draft ?? {}, { authorization: auth }))
  return { status: res.status, body: (await res.json()) as Preview & { error?: string } }
}

async function enable(testApp: TestApp, auth: string, r: Rule, body: Record<string, unknown>) {
  const res = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules/${r.id}/enable`, jsonPost(body, { authorization: auth }))
  return { status: res.status, body: (await res.json()) as { rule: Rule; error?: string; count?: number } }
}

async function patch(testApp: TestApp, auth: string, r: Rule, body: Record<string, unknown>) {
  const res = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules/${r.id}`, await request('PATCH', body, auth))
  return { status: res.status, body: (await res.json()) as { rule: Rule; error?: string; count?: number } }
}

async function submit(testApp: TestApp, name: string): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost({ name, email: `${name.toLowerCase()}@example.com` }))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

/** Back-dates a lead: in its stage `hoursIn` hours, last contacted `contactHoursAgo` hours ago (null: never). */
async function age(testApp: TestApp, id: number, now: number, hoursIn: number, contactHoursAgo: number | null = null): Promise<void> {
  await testApp.db
    .update(leads)
    .set({
      stageEnteredAt: new Date(now - hoursIn * HOUR),
      lastContactAt: contactHoursAgo === null ? null : new Date(now - contactHoursAgo * HOUR),
    })
    .where(eq(leads.id, id))
}

async function stageOf(testApp: TestApp, id: number): Promise<number> {
  return (await testApp.db.select({ stageId: leads.currentStageId }).from(leads).where(eq(leads.id, id)))[0]!.stageId
}

/** A tenant whose change feed records what a sweep publishes, publishing nothing. */
function recorder(testApp: TestApp) {
  const calls: { type: string; leadId: number; actor: string; from: unknown }[] = []
  class Recording extends ChangeFeed {
    override async publishLead(...[, type, leadId, actor, from]: Parameters<ChangeFeed['publishLead']>): Promise<void> {
      calls.push({ type, leadId, actor, from })
    }
  }
  return { calls, tenant: { ...testApp.tenant, feed: new Recording() } }
}

describe('rule configuration', () => {
  it('creates rules disabled and lists them', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const r = await rule(testApp, auth)
    expect(r).toMatchObject({ condition: 'time_in_stage', hours: 24, enabled: false })
    expect(r.actor).toMatch(/^user:/)
    const res = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules`, { headers: { authorization: auth } })
    expect(((await res.json()) as { rules: Rule[] }).rules.map((x) => x.id)).toEqual([r.id])
  })

  it('refuses enabled on create — ADR-0014', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const [a, b] = (await funnel(testApp)).stageIds
    const created = await createRule(testApp, auth, { fromStageId: a, toStageId: b, condition: 'no_contact', hours: 1, enabled: true })
    expect(created.status).toBe(400)
    expect(created.body.error).toBe('invalid_enabled')
  })

  it.each([
    ['an unknown condition', { condition: 'idle' }, 'invalid_condition'],
    ['zero hours', { hours: 0 }, 'invalid_hours'],
    ['fractional hours', { hours: 1.5 }, 'invalid_hours'],
    ['too many hours', { hours: MAX_RULE_HOURS + 1 }, 'invalid_hours'],
    ['the same stage twice', { toStageId: 'same' }, 'invalid_stage'],
    ['a stage that does not exist', { toStageId: 999_999 }, 'invalid_stage'],
  ])('refuses %s', async (_label, override, error) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const [a, b] = (await funnel(testApp)).stageIds
    const body: Record<string, unknown> = { fromStageId: a, toStageId: b, condition: 'time_in_stage', hours: 24, ...override }
    if (body['toStageId'] === 'same') body['toStageId'] = a
    const created = await createRule(testApp, auth, body)
    expect(created.status).toBe(400)
    expect(created.body.error).toBe(error)
  })

  it('refuses a stage from another funnel', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const made = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Other' }, { authorization: auth }))
    expect(made.status).toBe(201)
    const other = await testApp.db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, ((await made.json()) as { funnel: { id: number } }).funnel.id))
    const [a] = (await funnel(testApp)).stageIds
    const created = await createRule(testApp, auth, { fromStageId: a, toStageId: other[0]!.id, condition: 'time_in_stage', hours: 1 })
    expect(created.body.error).toBe('invalid_stage')
  })

  it(`holds at most ${MAX_RULES} rules in a funnel`, async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    for (let i = 1; i <= MAX_RULES; i++) await rule(testApp, auth, { hours: i })
    const [a, b] = (await funnel(testApp)).stageIds
    const over = await createRule(testApp, auth, { fromStageId: a, toStageId: b, condition: 'time_in_stage', hours: 99 })
    expect(over.status).toBe(409)
    expect(over.body.error).toBe('too_many_rules')
  })

  it('lets a user read rules but not change them — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const r = await rule(testApp, admin)
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    const listed = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules`, { headers: { authorization: user } })
    expect(listed.status).toBe(200)
    expect((await createRule(testApp, user, { condition: 'time_in_stage' })).status).toBe(403)
    expect((await preview(testApp, user, r)).status).toBe(403)
    expect((await enable(testApp, user, r, { expectedCount: 0 })).status).toBe(403)
    expect((await patch(testApp, user, r, { hours: 2 })).status).toBe(403)
  })

  it('deletes a rule', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const r = await rule(testApp, auth)
    const res = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules/${r.id}`, await request('DELETE', undefined, auth))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ rules: [] })
    const again = await testApp.app.request(`/api/v1/funnels/${r.funnelId}/rules/${r.id}`, await request('DELETE', undefined, auth))
    expect(again.status).toBe(404)
  })

  it('keeps a stage a rule names from being deleted, and names the rule', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const r = await rule(testApp, auth)
    const res = await testApp.app.request(`/api/v1/stages/${r.toStageId}`, await request('DELETE', undefined, auth))
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'stage_in_use', rules: [r.id] })
  })
})

describe('preview and enable', () => {
  it('previews who would move, then enables against that count', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const old = await submit(testApp, 'Old')
    const fresh = await submit(testApp, 'Fresh')
    await age(testApp, old, now, 30)
    await age(testApp, fresh, now, 2)
    const r = await rule(testApp, auth)

    const shown = await preview(testApp, auth, r)
    expect(shown.status).toBe(200)
    expect(shown.body.total).toBe(1)
    expect(shown.body.leads.map((l) => l.name)).toEqual(['Old'])

    // A draft previews an edit without saving it.
    const drafted = await preview(testApp, auth, r, { hours: 1 })
    expect(drafted.body.total).toBe(2)
    expect((await preview(testApp, auth, r)).body.total).toBe(1)

    expect((await enable(testApp, auth, r, {})).body.error).toBe('expected_count_required')
    expect((await enable(testApp, auth, r, { expectedCount: -1 })).body.error).toBe('invalid_expected_count')
    const enabled = await enable(testApp, auth, r, { expectedCount: shown.body.total })
    expect(enabled.status).toBe(200)
    expect(enabled.body.rule.enabled).toBe(true)
  })

  it('refuses to enable when more leads would move than were shown', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const r = await rule(testApp, auth)
    const shown = await preview(testApp, auth, r)
    expect(shown.body.total).toBe(0)
    await age(testApp, await submit(testApp, 'Late'), now, 48)
    const refused = await enable(testApp, auth, r, { expectedCount: shown.body.total })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'preview_changed', count: 1 })
  })

  it('takes a count to change what a live rule tests, and none to turn it off', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    await age(testApp, await submit(testApp, 'Waiting'), now, 10)
    const r = await rule(testApp, auth)
    await enable(testApp, auth, r, { expectedCount: 0 })

    expect((await patch(testApp, auth, r, { hours: 5 })).body.error).toBe('expected_count_required')
    expect((await patch(testApp, auth, r, { hours: 5, expectedCount: 0 })).body).toEqual({ error: 'preview_changed', count: 1 })
    const edited = await patch(testApp, auth, r, { hours: 5, expectedCount: 1 })
    expect(edited.status).toBe(200)
    expect(edited.body.rule).toMatchObject({ hours: 5, enabled: true })

    expect((await patch(testApp, auth, r, { enabled: true })).body.error).toBe('invalid_enabled')
    const off = await patch(testApp, auth, r, { enabled: false })
    expect(off.body.rule.enabled).toBe(false)
    // A disabled rule edits freely.
    expect((await patch(testApp, auth, r, { hours: 1 })).status).toBe(200)
  })
})

describe('the sweep', () => {
  it('moves leads past time in stage, as the rule, and publishes it', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const old = await submit(testApp, 'Old')
    const fresh = await submit(testApp, 'Fresh')
    await age(testApp, old, now, 30)
    await age(testApp, fresh, now, 2)
    const r = await rule(testApp, auth)
    await enable(testApp, auth, r, { expectedCount: 1 })

    const { calls, tenant } = recorder(testApp)
    const result = await sweepRules(tenant, new Date(now))
    expect(result.moved).toEqual([{ leadId: old, ruleId: r.id }])
    expect(await stageOf(testApp, old)).toBe(r.toStageId)
    expect(await stageOf(testApp, fresh)).toBe(r.fromStageId)
    expect(calls).toEqual([{ type: 'lead.stage_changed', leadId: old, actor: `rule:${r.id}`, from: expect.objectContaining({ id: r.fromStageId }) }])

    const [event] = (await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, old))).filter((e) => e.type === 'stage_changed')
    expect(event!.actor).toBe(`rule:${r.id}`)
    expect(JSON.parse(String(event!.payload))).toMatchObject({ rule: r.id })

    // The move restarted the clock, so a second sweep does nothing.
    expect((await sweepRules(testApp.tenant, new Date(now))).moved).toEqual([])
  })

  it('leaves disabled rules and spam alone', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const lead = await submit(testApp, 'Quiet')
    await age(testApp, lead, now, 100)
    const r = await rule(testApp, auth)
    expect((await sweepRules(testApp.tenant, new Date(now))).moved).toEqual([])
    await enable(testApp, auth, r, { expectedCount: 1 })
    await testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, lead))
    expect((await sweepRules(testApp.tenant, new Date(now))).moved).toEqual([])
    expect(await stageOf(testApp, lead)).toBe(r.fromStageId)
  })

  it('measures no contact from the later of the last contact and the stage entry', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const brandNew = await submit(testApp, 'New') // never contacted, 1h in stage
    const stale = await submit(testApp, 'Stale') // never contacted, 60h in stage
    const recent = await submit(testApp, 'Recent') // 60h in stage, contacted 10h ago
    const lapsed = await submit(testApp, 'Lapsed') // 60h in stage, contacted 50h ago
    await age(testApp, brandNew, now, 1)
    await age(testApp, stale, now, 60)
    await age(testApp, recent, now, 60, 10)
    await age(testApp, lapsed, now, 60, 50)
    const r = await rule(testApp, auth, { condition: 'no_contact', hours: 48 })
    const shown = await preview(testApp, auth, r)
    expect(shown.body.leads.map((l) => l.name).toSorted()).toEqual(['Lapsed', 'Stale'])
    await enable(testApp, auth, r, { expectedCount: 2 })
    const moved = (await sweepRules(testApp.tenant, new Date(now))).moved.map((m) => m.leadId).toSorted()
    expect(moved).toEqual([stale, lapsed].toSorted())
  })

  it('lets the rule whose deadline passed first move the lead, the lower id breaking a tie', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const [a, b, c] = (await funnel(testApp)).stageIds
    const lead = await submit(testApp, 'Both')
    await age(testApp, lead, now, 50)
    const slow = await rule(testApp, auth, { fromStageId: a, toStageId: b, hours: 40 })
    const quick = await rule(testApp, auth, { fromStageId: a, toStageId: c, hours: 10 })
    await enable(testApp, auth, slow, { expectedCount: 1 })
    await enable(testApp, auth, quick, { expectedCount: 1 })
    expect((await sweepRules(testApp.tenant, new Date(now))).moved).toEqual([{ leadId: lead, ruleId: quick.id }])
    expect(await stageOf(testApp, lead)).toBe(c)

    const tied = await submit(testApp, 'Tied')
    await age(testApp, tied, now, 50)
    const twin = await rule(testApp, auth, { fromStageId: a, toStageId: b, hours: 10 })
    await enable(testApp, auth, twin, { expectedCount: 1 })
    expect((await sweepRules(testApp.tenant, new Date(now))).moved).toEqual([{ leadId: tied, ruleId: quick.id }])
  })

  it('skips a lead a person contacted in the meantime', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const lead = await submit(testApp, 'Called')
    await age(testApp, lead, now, 60)
    const r = await rule(testApp, auth, { condition: 'no_contact', hours: 48 })
    await enable(testApp, auth, r, { expectedCount: 1 })
    const note = await testApp.app.request(`/api/v1/leads/${lead}/notes`, jsonPost({ note: 'Rang them', contact: 'call' }, { authorization: auth }))
    expect(note.status).toBeLessThan(300)
    expect((await sweepRules(testApp.tenant, new Date())).moved).toEqual([])
    expect(await stageOf(testApp, lead)).toBe(r.fromStageId)
  })
})

describe('the sweep re-checks each move', () => {
  /** Two due leads, oldest first; `between` runs after the first move is published. */
  async function twoDue(between: (testApp: TestApp, rule: Rule, second: number) => Promise<void>) {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const first = await submit(testApp, 'First')
    const second = await submit(testApp, 'Second')
    await age(testApp, first, now, 50)
    await age(testApp, second, now, 30)
    const r = await rule(testApp, auth)
    await enable(testApp, auth, r, { expectedCount: 2 })
    class Interleaving extends ChangeFeed {
      override async publishLead(...[, , leadId]: Parameters<ChangeFeed['publishLead']>): Promise<void> {
        if (leadId === first) await between(testApp, r, second)
      }
    }
    const result = await sweepRules({ ...testApp.tenant, feed: new Interleaving() }, new Date(now))
    return { testApp, r, first, second, result }
  }

  it('skips the rest once the rule is turned off', async () => {
    const { testApp, r, first, second, result } = await twoDue(async (t, live) => {
      await t.db.update(stageRules).set({ enabled: false }).where(eq(stageRules.id, live.id))
    })
    expect(result.moved).toEqual([{ leadId: first, ruleId: r.id }])
    expect(await stageOf(testApp, second)).toBe(r.fromStageId)
  })

  it('tests the rule as it now stands, not as it was selected', async () => {
    const { result, first, r } = await twoDue(async (t, live) => {
      await t.db.update(stageRules).set({ hours: 40 }).where(eq(stageRules.id, live.id))
    })
    expect(result.moved).toEqual([{ leadId: first, ruleId: r.id }])
  })

  it('leaves a lead a person moved in the meantime', async () => {
    const { testApp, result, first, second, r } = await twoDue(async (t, _rule, lead) => {
      const other = (await funnel(t)).stageIds[2]!
      await t.db.update(leads).set({ currentStageId: other }).where(eq(leads.id, lead))
    })
    expect(result.moved).toEqual([{ leadId: first, ruleId: r.id }])
    expect(await stageOf(testApp, second)).toBe((await funnel(testApp)).stageIds[2])
  })

  it('moves at most the sweep limit, longest overdue first', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const newer = await submit(testApp, 'Newer')
    const older = await submit(testApp, 'Older')
    await age(testApp, newer, now, 30)
    await age(testApp, older, now, 90)
    const r = await rule(testApp, auth)
    await enable(testApp, auth, r, { expectedCount: 2 })
    expect((await sweepRules(testApp.tenant, new Date(now), 1)).moved).toEqual([{ leadId: older, ruleId: r.id }])
    expect((await sweepRules(testApp.tenant, new Date(now), 1)).moved).toEqual([{ leadId: newer, ruleId: r.id }])
  })

  it('runs at start through the runner, and stops', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const lead = await submit(testApp, 'Waiting')
    await age(testApp, lead, Date.now(), 30)
    const r = await rule(testApp, auth)
    await enable(testApp, auth, r, { expectedCount: 1 })
    const { calls, tenant } = recorder(testApp)
    const stop = startRuleRunner(onlyTenant(tenant), 60_000)
    // The pass at start, however long its queries take (on Postgres, under
    // load, longer than any fixed pause); the next is a minute away.
    await vi.waitFor(async () => expect(await stageOf(testApp, lead)).toBe(r.toStageId), { timeout: 5000 })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    stop()
  })
})

describe('rule scoping and input', () => {
  it('does not reach a rule through another funnel', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const r = await rule(testApp, auth)
    const made = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Other' }, { authorization: auth }))
    const otherId = ((await made.json()) as { funnel: { id: number } }).funnel.id
    const elsewhere = { ...r, funnelId: otherId }
    expect((await preview(testApp, auth, elsewhere)).status).toBe(404)
    expect((await enable(testApp, auth, elsewhere, { expectedCount: 0 })).status).toBe(404)
    expect((await patch(testApp, auth, elsewhere, { enabled: false })).status).toBe(404)
    const deleted = await testApp.app.request(`/api/v1/funnels/${otherId}/rules/${r.id}`, await request('DELETE', undefined, auth))
    expect(deleted.status).toBe(404)
  })

  it('refuses an explicit null rather than keeping the stored value', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const r = await rule(testApp, auth)
    expect((await patch(testApp, auth, r, { hours: null })).body.error).toBe('invalid_hours')
    expect((await preview(testApp, auth, r, { fromStageId: null })).body.error).toBe('invalid_stage')
  })
})

describe('spam promotion', () => {
  it('restarts the time-in-stage clock — ADR-0014', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const now = Date.now()
    const lead = await submit(testApp, 'Held')
    await age(testApp, lead, now, 100)
    await testApp.db.update(leads).set({ isSpam: true }).where(eq(leads.id, lead))
    const res = await testApp.app.request(`/api/v1/leads/${lead}/not-spam`, jsonPost({}, { authorization: auth }))
    expect(res.status).toBe(200)
    const [row] = await testApp.db.select({ at: leads.stageEnteredAt }).from(leads).where(eq(leads.id, lead))
    expect(row!.at.getTime()).toBeGreaterThan(now - 60_000)
  })
})
