import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads, stages } from '../src/db/schema.ts'
import { MAX_RULE_ANSWERS } from '../src/rules/answers.ts'
import { sweepRules } from '../src/rules/service.ts'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// ADR-0016, slices 3.1 and 3.2: stage rules that test typed field values and
// checklist results, with or without a time condition; no-wait cycles refused;
// fields, options and checklist items a rule names kept from being removed.

afterEach(async () => {
  await cleanupTestApps()
})

const HOUR = 3_600_000

interface Rule {
  id: number
  funnelId: number
  fromStageId: number
  toStageId: number
  condition: string | null
  hours: number | null
  answers: unknown[]
  enabled: boolean
}

type Body = { rule: Rule; error?: string; count?: number; rules?: number[]; total?: number }

async function send(method: string, body: unknown, authorization: string): Promise<RequestInit> {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function funnel(testApp: TestApp): Promise<{ id: number; stageIds: number[] }> {
  const rows = await testApp.db.select({ id: stages.id, funnelId: stages.pipelineId }).from(stages).orderBy(asc(stages.pipelineId), asc(stages.position))
  const id = rows[0]!.funnelId
  return { id, stageIds: rows.filter((r) => r.funnelId === id).map((r) => r.id) }
}

async function call(testApp: TestApp, auth: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> {
  const res = await testApp.app.request(`/api/v1/funnels/${(await funnel(testApp)).id}${path}`, await send(method, body, auth))
  return { status: res.status, body: (await res.json()) as Body }
}

async function setup() {
  const testApp = await createTestApp()
  const auth = await setupAdmin(testApp)
  const fields = [
    { key: 'years', label: 'Years', type: 'number' },
    { key: 'start', label: 'Start', type: 'date' },
    { key: 'truck', label: 'Owns a truck', type: 'boolean' },
    { key: 'notes', label: 'Notes', type: 'text' },
    { key: 'licence', label: 'Licence', type: 'select', options: ['A', 'B', 'C'] },
    { key: 'shifts', label: 'Shifts', type: 'multi_select', options: ['day', 'night', 'weekend'] },
  ]
  const ids: Record<string, number> = {}
  for (const field of fields) {
    const created = await call(testApp, auth, 'POST', '/fields', field)
    if (created.status !== 201) throw new Error(`field: ${created.status} ${JSON.stringify(created.body)}`)
    ids[field.key] = (created.body as unknown as { field: { id: number } }).field.id
  }
  const items: Record<string, number> = {}
  for (const key of ['licence_ok', 'references']) {
    const created = await call(testApp, auth, 'POST', '/checklist', { key, question: `${key}?` })
    if (created.status !== 201) throw new Error(`item: ${created.status} ${JSON.stringify(created.body)}`)
    items[key] = (created.body as unknown as { item: { id: number } }).item.id
  }
  return { testApp, auth, fieldIds: ids, itemIds: items }
}

/** Stores checklist results on a lead as given: item key to result. */
async function results(testApp: TestApp, id: number, byKey: Record<string, string>): Promise<void> {
  const checklist = Object.fromEntries(
    Object.entries(byKey).map(([key, result]) => [key, { result, answer: null, at: new Date().toISOString(), by: 'user:1' }]),
  )
  await testApp.db.update(leads).set({ checklist: JSON.stringify(checklist) }).where(eq(leads.id, id))
}

async function createRule(testApp: TestApp, auth: string, body: Record<string, unknown>) {
  const [a, b] = (await funnel(testApp)).stageIds
  return call(testApp, auth, 'POST', '/rules', { fromStageId: a, toStageId: b, ...body })
}

async function rule(testApp: TestApp, auth: string, body: Record<string, unknown>): Promise<Rule> {
  const created = await createRule(testApp, auth, body)
  if (created.status !== 201) throw new Error(`rule: ${created.status} ${JSON.stringify(created.body)}`)
  return created.body.rule
}

async function previewTotal(testApp: TestApp, auth: string, r: Rule, draft: Record<string, unknown> = {}): Promise<number> {
  const res = await call(testApp, auth, 'POST', `/rules/${r.id}/preview`, draft)
  if (res.status !== 200) throw new Error(`preview: ${res.status} ${JSON.stringify(res.body)}`)
  return res.body.total!
}

let seq = 0
/** A lead in the funnel's first stage holding these raw field values, stored as given. */
async function lead(testApp: TestApp, values: Record<string, unknown>): Promise<number> {
  seq += 1
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost({ name: `L${seq}`, email: `l${seq}@example.com` }))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const id = (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
  await testApp.db.update(leads).set({ fieldValues: JSON.stringify(values) }).where(eq(leads.id, id))
  return id
}

async function stageOf(testApp: TestApp, id: number): Promise<number> {
  return (await testApp.db.select({ stageId: leads.currentStageId }).from(leads).where(eq(leads.id, id)))[0]!.stageId
}

describe('answer conditions on create', () => {
  it('creates a rule with answers and no time condition', async () => {
    const { testApp, auth } = await setup()
    const r = await rule(testApp, auth, { answers: [{ field: 'years', op: 'lt', value: 2 }] })
    expect(r).toMatchObject({ condition: null, hours: null, answers: [{ field: 'years', op: 'lt', value: 2 }], enabled: false })
  })

  it('keeps time-only rules as they were, with no answers', async () => {
    const { testApp, auth } = await setup()
    const r = await rule(testApp, auth, { condition: 'time_in_stage', hours: 24 })
    expect(r).toMatchObject({ condition: 'time_in_stage', hours: 24, answers: [] })
  })

  it('refuses a rule that tests nothing', async () => {
    const { testApp, auth } = await setup()
    expect((await createRule(testApp, auth, {})).body.error).toBe('no_conditions')
    expect((await createRule(testApp, auth, { answers: [] })).body.error).toBe('no_conditions')
  })

  it('refuses hours without a time condition', async () => {
    const { testApp, auth } = await setup()
    const res = await createRule(testApp, auth, { hours: 4, answers: [{ field: 'years', op: 'set' }] })
    expect(res.body.error).toBe('invalid_hours')
  })

  it.each([
    ['not a list', { field: 'years', op: 'lt', value: 2 }],
    ['an unknown field', [{ field: 'nope', op: 'set' }]],
    ['an op the type does not take', [{ field: 'years', op: 'before', value: 2 }]],
    ['a value of the wrong type', [{ field: 'years', op: 'lt', value: '2' }]],
    ['a value on set', [{ field: 'years', op: 'set', value: 1 }]],
    ['no value on a comparison', [{ field: 'years', op: 'gt' }]],
    ['an impossible date', [{ field: 'start', op: 'before', value: '2027-02-30' }]],
    ['a blank text', [{ field: 'notes', op: 'eq', value: '  ' }]],
    ['an option the field lacks', [{ field: 'licence', op: 'in', value: ['Z'] }]],
    ['an empty option list', [{ field: 'shifts', op: 'includes', value: [] }]],
    ['a repeated option', [{ field: 'licence', op: 'in', value: ['A', 'A'] }]],
    ['an extra key', [{ field: 'years', op: 'set', note: 'x' }]],
    ['a checklist result of none', [{ checklist: 'none' }]],
    ['an unknown checklist result', [{ checklist: 'done' }]],
    ['an item the funnel lacks', [{ check: 'nope', result: 'pass' }]],
    ['an item result it does not take', [{ check: 'licence_ok', result: 'pending' }]],
    ['an item with an extra key', [{ check: 'licence_ok', result: 'pass', field: 'years' }]],
    ['too many', Array.from({ length: MAX_RULE_ANSWERS + 1 }, () => ({ field: 'years', op: 'set' }))],
    ['null', null],
  ])('refuses %s', async (_name, answers) => {
    const { testApp, auth } = await setup()
    const res = await createRule(testApp, auth, { answers })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_answers')
  })
})

describe('what each condition matches', () => {
  it.each([
    ['number lt', { field: 'years', op: 'lt', value: 2 }, [{ years: 1 }, { years: 1.5 }], [{ years: 2 }, { years: '1' }, {}]],
    ['number gte', { field: 'years', op: 'gte', value: 5 }, [{ years: 5 }, { years: 9 }], [{ years: 4 }, { years: 'lots' }, { years: true }]],
    ['number eq', { field: 'years', op: 'eq', value: 3 }, [{ years: 3 }], [{ years: '3' }, { years: 4 }]],
    ['date before', { field: 'start', op: 'before', value: '2027-03-01' }, [{ start: '2027-02-28' }], [{ start: '2027-03-01' }, { start: 'soon' }, { start: 20270101 }]],
    ['date onOrAfter', { field: 'start', op: 'onOrAfter', value: '2027-03-01' }, [{ start: '2027-03-01' }, { start: '2028-01-01' }], [{ start: '2027-02-01' }, { start: 'later' }]],
    ['boolean eq true', { field: 'truck', op: 'eq', value: true }, [{ truck: true }], [{ truck: false }, { truck: 1 }, { truck: 'true' }, {}]],
    ['boolean eq false', { field: 'truck', op: 'eq', value: false }, [{ truck: false }], [{ truck: true }, { truck: 0 }, {}]],
    ['text eq', { field: 'notes', op: 'eq', value: 'ok' }, [{ notes: 'ok' }], [{ notes: 'OK' }, { notes: 'ok ' }]],
    ['select in', { field: 'licence', op: 'in', value: ['A', 'B'] }, [{ licence: 'A' }, { licence: 'B' }], [{ licence: 'C' }, { licence: ['A'] }, {}]],
    ['multi includes', { field: 'shifts', op: 'includes', value: ['night'] }, [{ shifts: ['night'] }, { shifts: ['day', 'night'] }], [{ shifts: ['day'] }, { shifts: 'night' }, { shifts: [] }]],
    ['empty', { field: 'notes', op: 'empty' }, [{}, { notes: null }, { notes: '' }, { notes: '  ' }], [{ notes: 'x' }]],
    ['empty list', { field: 'shifts', op: 'empty' }, [{ shifts: [] }, {}], [{ shifts: ['day'] }]],
    ['set', { field: 'years', op: 'set' }, [{ years: 0 }, { years: 'x' }], [{}, { years: null }]],
  ])('%s', async (_name, answer, matching, other) => {
    const { testApp, auth } = await setup()
    const hits: number[] = []
    for (const values of matching) hits.push(await lead(testApp, values))
    for (const values of other) await lead(testApp, values)
    const r = await rule(testApp, auth, { answers: [answer] })
    const res = await call(testApp, auth, 'POST', `/rules/${r.id}/preview`, {})
    expect((res.body as unknown as { leads: { id: number }[] }).leads.map((l) => l.id).toSorted()).toEqual(hits.toSorted())
  })

  it('needs every condition to hold', async () => {
    const { testApp, auth } = await setup()
    const both = await lead(testApp, { years: 1, truck: true })
    await lead(testApp, { years: 1, truck: false })
    await lead(testApp, { years: 6, truck: true })
    const r = await rule(testApp, auth, {
      answers: [
        { field: 'years', op: 'lt', value: 2 },
        { field: 'truck', op: 'eq', value: true },
      ],
    })
    expect(await previewTotal(testApp, auth, r)).toBe(1)
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 1 })
    expect((await sweepRules(testApp.tenant, undefined)).moved).toEqual([{ leadId: both, ruleId: r.id }])
  })

  it('combines answers with a time condition', async () => {
    const { testApp, auth } = await setup()
    const now = Date.now()
    const oldMatch = await lead(testApp, { years: 1 })
    const newMatch = await lead(testApp, { years: 1 })
    const oldOther = await lead(testApp, { years: 9 })
    for (const id of [oldMatch, oldOther]) {
      await testApp.db.update(leads).set({ stageEnteredAt: new Date(now - 30 * HOUR) }).where(eq(leads.id, id))
    }
    const r = await rule(testApp, auth, { condition: 'time_in_stage', hours: 24, answers: [{ field: 'years', op: 'lt', value: 2 }] })
    expect(await previewTotal(testApp, auth, r)).toBe(1)
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 1 })
    await sweepRules(testApp.tenant, undefined, new Date(now))
    expect(await stageOf(testApp, oldMatch)).toBe(r.toStageId)
    expect(await stageOf(testApp, newMatch)).toBe(r.fromStageId)
    expect(await stageOf(testApp, oldOther)).toBe(r.fromStageId)
  })
})

describe('the sweep with answers', () => {
  it('moves a lead at the first sweep once its answer fits, with no wait', async () => {
    const { testApp, auth } = await setup()
    const id = await lead(testApp, {})
    const r = await rule(testApp, auth, { answers: [{ field: 'years', op: 'lt', value: 2 }] })
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 0 })
    expect((await sweepRules(testApp.tenant, undefined)).moved).toEqual([])

    // A person fills the field through the API; the next sweep moves the lead.
    const res = await testApp.app.request(`/api/v1/leads/${id}`, await send('PATCH', { fieldValues: { years: 1 } }, auth))
    expect(res.status).toBe(200)
    expect(await stageOf(testApp, id)).toBe(r.fromStageId)
    expect((await sweepRules(testApp.tenant, undefined)).moved).toEqual([{ leadId: id, ruleId: r.id }])
    expect(await stageOf(testApp, id)).toBe(r.toStageId)
  })

  it('lets a waiting rule and a no-wait rule share a stage, the no-wait one due first', async () => {
    const { testApp, auth } = await setup()
    const now = Date.now()
    const [, , c] = (await funnel(testApp)).stageIds
    const id = await lead(testApp, { years: 1 })
    await testApp.db.update(leads).set({ stageEnteredAt: new Date(now - 30 * HOUR) }).where(eq(leads.id, id))
    const timed = await rule(testApp, auth, { condition: 'time_in_stage', hours: 24 })
    const instant = await rule(testApp, auth, { toStageId: c!, answers: [{ field: 'years', op: 'lt', value: 2 }] })
    await call(testApp, auth, 'POST', `/rules/${timed.id}/enable`, { expectedCount: 1 })
    await call(testApp, auth, 'POST', `/rules/${instant.id}/enable`, { expectedCount: 1 })
    // The no-wait rule was due from stage entry; the timed one 24 hours later.
    expect((await sweepRules(testApp.tenant, undefined, new Date(now))).moved).toEqual([{ leadId: id, ruleId: instant.id }])
    expect(await stageOf(testApp, id)).toBe(c)
  })

  it('takes a count to change a live rule’s answers', async () => {
    const { testApp, auth } = await setup()
    await lead(testApp, { years: 1 })
    await lead(testApp, { years: 3 })
    const r = await rule(testApp, auth, { answers: [{ field: 'years', op: 'lt', value: 2 }] })
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 1 })
    const wider = { answers: [{ field: 'years', op: 'lt', value: 5 }] }
    expect((await call(testApp, auth, 'PATCH', `/rules/${r.id}`, wider)).body.error).toBe('expected_count_required')
    const refused = await call(testApp, auth, 'PATCH', `/rules/${r.id}`, { ...wider, expectedCount: 1 })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'preview_changed', count: 2 })
    const saved = await call(testApp, auth, 'PATCH', `/rules/${r.id}`, { ...wider, expectedCount: 2 })
    expect(saved.status).toBe(200)
    expect(saved.body.rule.answers).toEqual(wider.answers)
  })

  it('turns a timed rule into an answers-only one by dropping its condition', async () => {
    const { testApp, auth } = await setup()
    const r = await rule(testApp, auth, { condition: 'no_contact', hours: 48 })
    const res = await call(testApp, auth, 'PATCH', `/rules/${r.id}`, { condition: null, answers: [{ field: 'truck', op: 'eq', value: false }] })
    expect(res.status).toBe(200)
    expect(res.body.rule).toMatchObject({ condition: null, hours: null })
    // Dropping the last answer too leaves nothing to test.
    expect((await call(testApp, auth, 'PATCH', `/rules/${r.id}`, { answers: [] })).body.error).toBe('no_conditions')
  })
})

describe('no-wait cycles', () => {
  it('refuses to enable a no-wait rule that closes a loop, naming the rules', async () => {
    const { testApp, auth } = await setup()
    const [a, b] = (await funnel(testApp)).stageIds
    const answers = [{ field: 'years', op: 'set' }]
    const forth = await rule(testApp, auth, { fromStageId: a, toStageId: b, answers })
    const back = await rule(testApp, auth, { fromStageId: b, toStageId: a, answers })
    expect((await call(testApp, auth, 'POST', `/rules/${forth.id}/enable`, { expectedCount: 0 })).status).toBe(200)
    const refused = await call(testApp, auth, 'POST', `/rules/${back.id}/enable`, { expectedCount: 0 })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'rule_cycle', rules: [forth.id, back.id] })

    // A wait on either side breaks the refusal: the loop then runs at that pace.
    const waited = await call(testApp, auth, 'PATCH', `/rules/${back.id}`, { condition: 'time_in_stage', hours: 1 })
    expect(waited.status).toBe(200)
    expect((await call(testApp, auth, 'POST', `/rules/${back.id}/enable`, { expectedCount: 0 })).status).toBe(200)
  })

  it('finds a longer loop, and leaves a disabled rule out of it', async () => {
    const { testApp, auth } = await setup()
    const [a, b, c] = (await funnel(testApp)).stageIds
    const answers = [{ field: 'years', op: 'set' }]
    const ab = await rule(testApp, auth, { fromStageId: a, toStageId: b, answers })
    const bc = await rule(testApp, auth, { fromStageId: b, toStageId: c!, answers })
    const ca = await rule(testApp, auth, { fromStageId: c!, toStageId: a, answers })
    await call(testApp, auth, 'POST', `/rules/${ab.id}/enable`, { expectedCount: 0 })
    // bc is still off, so ca closes nothing yet.
    expect((await call(testApp, auth, 'POST', `/rules/${ca.id}/enable`, { expectedCount: 0 })).status).toBe(200)
    const refused = await call(testApp, auth, 'POST', `/rules/${bc.id}/enable`, { expectedCount: 0 })
    expect(refused.body).toEqual({ error: 'rule_cycle', rules: [ab.id, bc.id, ca.id] })
  })

  it('refuses an edit to a live no-wait rule that closes a loop', async () => {
    const { testApp, auth } = await setup()
    const [a, b, c] = (await funnel(testApp)).stageIds
    const answers = [{ field: 'years', op: 'set' }]
    const ab = await rule(testApp, auth, { fromStageId: a, toStageId: b, answers })
    const cb = await rule(testApp, auth, { fromStageId: c!, toStageId: b, answers })
    await call(testApp, auth, 'POST', `/rules/${ab.id}/enable`, { expectedCount: 0 })
    await call(testApp, auth, 'POST', `/rules/${cb.id}/enable`, { expectedCount: 0 })
    const refused = await call(testApp, auth, 'PATCH', `/rules/${cb.id}`, { fromStageId: b, toStageId: a, expectedCount: 0 })
    expect(refused.body).toEqual({ error: 'rule_cycle', rules: [ab.id, cb.id] })
  })
})

describe('fields a rule names', () => {
  it('keeps a field a rule names from being deleted, and names the rule', async () => {
    const { testApp, auth, fieldIds } = await setup()
    const r = await rule(testApp, auth, { answers: [{ field: 'years', op: 'gt', value: 1 }] })
    const refused = await call(testApp, auth, 'DELETE', `/fields/${fieldIds['years']}`)
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'field_in_use', rules: [r.id] })
    // Other fields go as before; the field goes once the rule does.
    expect((await call(testApp, auth, 'DELETE', `/fields/${fieldIds['notes']}`)).status).toBe(200)
    await call(testApp, auth, 'DELETE', `/rules/${r.id}`)
    expect((await call(testApp, auth, 'DELETE', `/fields/${fieldIds['years']}`)).status).toBe(200)
  })

  it('keeps an option a rule names from being removed', async () => {
    const { testApp, auth, fieldIds } = await setup()
    const r = await rule(testApp, auth, { answers: [{ field: 'licence', op: 'in', value: ['A'] }] })
    const refused = await call(testApp, auth, 'PATCH', `/fields/${fieldIds['licence']}`, { options: ['B', 'C'] })
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'field_in_use', rules: [r.id] })
    // Removing an option no rule names, or relabelling, is fine.
    const kept = await call(testApp, auth, 'PATCH', `/fields/${fieldIds['licence']}`, { options: [{ value: 'A', label: 'Class A' }, 'B'] })
    expect(kept.status).toBe(200)
  })
})

describe('checklist conditions', () => {
  it.each([
    ['overall pass', { checklist: 'pass' }, [{ licence_ok: 'pass', references: 'pass' }], [{ licence_ok: 'pass' }, { licence_ok: 'pass', references: 'flag' }, {}]],
    ['overall flag', { checklist: 'flag' }, [{ licence_ok: 'flag' }, { licence_ok: 'pass', references: 'flag' }], [{ licence_ok: 'pass', references: 'pass' }, {}]],
    ['overall pending', { checklist: 'pending' }, [{}, { licence_ok: 'pass' }, { licence_ok: 'unknown', references: 'pass' }], [{ licence_ok: 'flag' }, { licence_ok: 'pass', references: 'pass' }]],
    ['one item pass', { check: 'licence_ok', result: 'pass' }, [{ licence_ok: 'pass' }, { licence_ok: 'pass', references: 'flag' }], [{ licence_ok: 'flag' }, {}]],
    ['one item unknown', { check: 'references', result: 'unknown' }, [{}, { references: 'unknown' }, { licence_ok: 'flag' }], [{ references: 'pass' }, { references: 'flag' }]],
  ])('%s', async (_name, answer, matching, other) => {
    const { testApp, auth } = await setup()
    const hits: number[] = []
    for (const byKey of matching) {
      const id = await lead(testApp, {})
      await results(testApp, id, byKey)
      hits.push(id)
    }
    for (const byKey of other) await results(testApp, await lead(testApp, {}), byKey)
    const r = await rule(testApp, auth, { answers: [answer] })
    const res = await call(testApp, auth, 'POST', `/rules/${r.id}/preview`, {})
    expect((res.body as unknown as { leads: { id: number }[] }).leads.map((l) => l.id).toSorted()).toEqual(hits.toSorted())
  })

  it('moves a flagged lead at the next sweep, and mixes with field conditions', async () => {
    const { testApp, auth } = await setup()
    const flagged = await lead(testApp, { years: 1 })
    const flaggedSenior = await lead(testApp, { years: 8 })
    await results(testApp, flagged, { licence_ok: 'flag' })
    await results(testApp, flaggedSenior, { licence_ok: 'flag' })
    const r = await rule(testApp, auth, { answers: [{ checklist: 'flag' }, { field: 'years', op: 'lt', value: 2 }] })
    expect(r.answers).toEqual([{ checklist: 'flag' }, { field: 'years', op: 'lt', value: 2 }])
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 1 })
    expect((await sweepRules(testApp.tenant, undefined)).moved).toEqual([{ leadId: flagged, ruleId: r.id }])
    expect(await stageOf(testApp, flaggedSenior)).toBe(r.fromStageId)
  })

  it('reads a result recorded through the API', async () => {
    const { testApp, auth } = await setup()
    const id = await lead(testApp, {})
    const r = await rule(testApp, auth, { answers: [{ check: 'references', result: 'flag' }] })
    await call(testApp, auth, 'POST', `/rules/${r.id}/enable`, { expectedCount: 0 })
    const res = await testApp.app.request(`/api/v1/leads/${id}`, await send('PATCH', { checklist: { references: { result: 'flag' } } }, auth))
    expect(res.status).toBe(200)
    expect((await sweepRules(testApp.tenant, undefined)).moved).toEqual([{ leadId: id, ruleId: r.id }])
  })

  it('keeps an item a rule names from being deleted, but not items a rule on the overall result covers', async () => {
    const { testApp, auth, itemIds } = await setup()
    const one = await rule(testApp, auth, { answers: [{ check: 'licence_ok', result: 'pass' }] })
    await rule(testApp, auth, { answers: [{ checklist: 'pass' }] })
    const refused = await call(testApp, auth, 'DELETE', `/checklist/${itemIds['licence_ok']}`)
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({ error: 'checklist_item_in_use', rules: [one.id] })
    expect((await call(testApp, auth, 'DELETE', `/checklist/${itemIds['references']}`)).status).toBe(200)
    await call(testApp, auth, 'DELETE', `/rules/${one.id}`)
    expect((await call(testApp, auth, 'DELETE', `/checklist/${itemIds['licence_ok']}`)).status).toBe(200)
  })
})
