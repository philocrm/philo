import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads, stages } from '../src/db/schema.ts'
import { MAX_CHECKLIST_ITEMS } from '../src/checklist/service.ts'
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

// ADR-0014's third slice: screening checklists a funnel defines, results on
// the lead, and the derived overall result.

afterEach(async () => {
  await cleanupTestApps()
})

interface Item {
  id: number
  funnelId: number
  key: string
  question: string
  position: number
}

interface Entry {
  result: string
  answer: string | null
  at: string
  by: string
}

interface Lead {
  id: number
  name: string | null
  funnelId: number
  checklist: Record<string, Entry>
  checklistStatus: string
  events?: { type: string; payload: Record<string, unknown>; actor: string }[]
}

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function defaultFunnelId(testApp: TestApp): Promise<number> {
  return (await testApp.db.select({ id: stages.pipelineId }).from(stages).orderBy(asc(stages.id)).limit(1))[0]!.id
}

async function createItem(testApp: TestApp, auth: string, body: Record<string, unknown>, funnelId?: number) {
  const id = funnelId ?? (await defaultFunnelId(testApp))
  const res = await testApp.app.request(`/api/v1/funnels/${id}/checklist`, jsonPost(body, { authorization: auth }))
  return { status: res.status, body: (await res.json()) as { item: Item; error?: string } }
}

async function item(testApp: TestApp, auth: string, key: string, question = `${key}?`, funnelId?: number): Promise<Item> {
  const created = await createItem(testApp, auth, { key, question }, funnelId)
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`)
  return created.body.item
}

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

async function getLead(testApp: TestApp, auth: string, id: number): Promise<Lead> {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, { headers: { authorization: auth } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { lead: Lead }).lead
}

async function patchChecklist(testApp: TestApp, auth: string, id: number, checklist: unknown) {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, request('PATCH', { checklist }, auth))
  return { status: res.status, body: (await res.json()) as { lead: Lead; error?: string; key?: string } }
}

async function list(testApp: TestApp, auth: string, query: string) {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization: auth } })
  return { status: res.status, body: (await res.json()) as { leads: Lead[]; error?: string; key?: string } }
}

describe('checklist items', () => {
  it('creates, lists in order, edits, reorders and deletes', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const funnelId = await defaultFunnelId(testApp)
    const licence = await item(testApp, auth, 'licence', ' Holds a valid licence? ')
    expect(licence).toMatchObject({ key: 'licence', question: 'Holds a valid licence?', position: 0 })
    const nights = await item(testApp, auth, 'nights', 'Can work nights?')
    expect(nights.position).toBe(1)

    const edited = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/checklist/${nights.id}`,
      request('PATCH', { key: 'nights', question: 'Can work some nights?' }, auth),
    )
    expect(((await edited.json()) as { item: Item }).item.question).toBe('Can work some nights?')

    const reordered = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/checklist/reorder`,
      jsonPost({ itemIds: [nights.id, licence.id] }, { authorization: auth }),
    )
    expect(((await reordered.json()) as { items: Item[] }).items.map((i) => i.key)).toEqual(['nights', 'licence'])

    const deleted = await testApp.app.request(`/api/v1/funnels/${funnelId}/checklist/${licence.id}`, request('DELETE', undefined, auth))
    expect(((await deleted.json()) as { items: Item[] }).items.map((i) => i.key)).toEqual(['nights'])
  })

  it.each([
    ['a key that is not a slug', { key: 'Licence', question: 'Q?' }, 400, 'invalid_key'],
    ['a blank question', { key: 'q', question: ' ' }, 400, 'invalid_question'],
    ['an over-long question', { key: 'q', question: 'x'.repeat(2001) }, 400, 'invalid_question'],
  ])('refuses %s', async (_label, body, status, error) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const created = await createItem(testApp, auth, body)
    expect(created.status).toBe(status)
    expect(created.body.error).toBe(error)
  })

  it('refuses a taken key and a changed key', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const licence = await item(testApp, auth, 'licence')
    expect((await createItem(testApp, auth, { key: 'licence', question: 'Again?' })).status).toBe(409)
    const res = await testApp.app.request(
      `/api/v1/funnels/${licence.funnelId}/checklist/${licence.id}`,
      request('PATCH', { key: 'other' }, auth),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'item_fixed' })
  })

  it(`holds at most ${MAX_CHECKLIST_ITEMS} items in a funnel`, async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    for (let i = 0; i < MAX_CHECKLIST_ITEMS; i++) await item(testApp, auth, `q${i}`)
    const over = await createItem(testApp, auth, { key: 'one_more', question: 'More?' })
    expect(over.status).toBe(409)
    expect(over.body.error).toBe('too_many_items')
  })

  it('lets a user read the checklist but not change it — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const licence = await item(testApp, admin, 'licence')
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    const listed = await testApp.app.request(`/api/v1/funnels/${licence.funnelId}/checklist`, { headers: { authorization: user } })
    expect(listed.status).toBe(200)
    expect((await createItem(testApp, user, { key: 'x', question: 'X?' })).status).toBe(403)
    const deleted = await testApp.app.request(
      `/api/v1/funnels/${licence.funnelId}/checklist/${licence.id}`,
      request('DELETE', undefined, user),
    )
    expect(deleted.status).toBe(403)
  })
})

describe('checklist results', () => {
  it('records results, keeps answers off the timeline, and derives the overall result', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const id = await submit(testApp, { email: 'dana@example.com' })
    expect((await getLead(testApp, auth, id)).checklistStatus).toBe('none')

    await item(testApp, auth, 'licence')
    await item(testApp, auth, 'nights')
    expect((await getLead(testApp, auth, id)).checklistStatus).toBe('pending')

    const first = await patchChecklist(testApp, auth, id, { licence: { result: 'pass', answer: ' Class A, expires 2029 ' } })
    expect(first.status).toBe(200)
    expect(first.body.lead.checklist['licence']).toMatchObject({ result: 'pass', answer: 'Class A, expires 2029' })
    expect(first.body.lead.checklist['licence']!.by).toMatch(/^user:/)
    expect(first.body.lead.checklistStatus).toBe('pending')
    const event = first.body.lead.events!.at(-1)!
    expect(event).toMatchObject({ type: 'checklist_updated', payload: { key: 'licence', from: null, to: 'pass' } })
    expect(JSON.stringify(event)).not.toContain('Class A')

    const both = await patchChecklist(testApp, auth, id, { nights: { result: 'pass' } })
    expect(both.body.lead.checklistStatus).toBe('pass')

    const flagged = await patchChecklist(testApp, auth, id, { nights: { result: 'flag', answer: 'Days only' } })
    expect(flagged.body.lead.checklistStatus).toBe('flag')
    expect(flagged.body.lead.events!.at(-1)).toMatchObject({ payload: { key: 'nights', from: 'pass', to: 'flag' } })

    // An answer left out is kept; the same result and answer again writes nothing.
    const kept = await patchChecklist(testApp, auth, id, { nights: { result: 'flag' } })
    expect(kept.body.lead.checklist['nights']!.answer).toBe('Days only')
    expect(kept.body.lead.events!.filter((e) => e.type === 'checklist_updated')).toHaveLength(3)
    expect(kept.body.lead.checklist['nights']!.answer).toBe('Days only')

    // A new answer under the same result is still a change, recorded as from === to.
    const reworded = await patchChecklist(testApp, auth, id, { nights: { result: 'flag', answer: 'Weekdays only' } })
    expect(reworded.body.lead.events!.at(-1)).toMatchObject({ payload: { key: 'nights', from: 'flag', to: 'flag' } })

    const cleared = await patchChecklist(testApp, auth, id, { nights: null })
    expect(cleared.body.lead.checklist['nights']).toBeUndefined()
    expect(cleared.body.lead.checklistStatus).toBe('pending')
    expect(cleared.body.lead.events!.at(-1)).toMatchObject({ payload: { key: 'nights', from: 'flag', to: null } })
  })

  it('turns a passed lead to pending when an item is added, and keeps results when one goes', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const licence = await item(testApp, auth, 'licence')
    const id = await submit(testApp, { email: 'dana@example.com' })
    await patchChecklist(testApp, auth, id, { licence: { result: 'pass' } })
    expect((await getLead(testApp, auth, id)).checklistStatus).toBe('pass')

    const nights = await item(testApp, auth, 'nights')
    expect((await getLead(testApp, auth, id)).checklistStatus).toBe('pending')
    await testApp.app.request(`/api/v1/funnels/${nights.funnelId}/checklist/${nights.id}`, request('DELETE', undefined, auth))
    expect((await getLead(testApp, auth, id)).checklistStatus).toBe('pass')

    await testApp.app.request(`/api/v1/funnels/${licence.funnelId}/checklist/${licence.id}`, request('DELETE', undefined, auth))
    const lead = await getLead(testApp, auth, id)
    expect(lead.checklistStatus).toBe('none')
    expect(lead.checklist['licence']!.result).toBe('pass')
    // A stale result can be removed, but not set.
    expect((await patchChecklist(testApp, auth, id, { licence: { result: 'flag' } })).status).toBe(422)
    expect((await patchChecklist(testApp, auth, id, { licence: null })).body.lead.checklist).toEqual({})
  })

  it.each([
    ['a result for an item the funnel lacks', { pets: { result: 'pass' } }, 422, 'pets'],
    ['an unknown result', { licence: { result: 'maybe' } }, 422, 'licence'],
    ['an answer that is not a string', { licence: { result: 'pass', answer: 3 } }, 422, 'licence'],
    ['an over-long answer', { licence: { result: 'pass', answer: 'x'.repeat(2001) } }, 422, 'licence'],
    ['a bare result', { licence: 'pass' }, 422, 'licence'],
  ])('refuses %s, naming the key, and writes nothing', async (_label, checklist, status, key) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await item(testApp, auth, 'licence')
    const id = await submit(testApp, { email: 'dana@example.com' })
    const res = await patchChecklist(testApp, auth, id, checklist)
    expect(res.status).toBe(status)
    expect(res.body).toMatchObject({ error: 'invalid_checklist_item', key })
    expect((await getLead(testApp, auth, id)).checklist).toEqual({})
  })

  it('lets results be removed even past the size cap', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await item(testApp, auth, 'licence')
    const id = await submit(testApp, { email: 'dana@example.com' })
    const stale = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`old_${i}`, { result: 'flag', answer: 'x'.repeat(2000), at: '', by: 'system' }]),
    )
    await testApp.db.update(leads).set({ checklist: JSON.stringify(stale) }).where(eq(leads.id, id))
    expect((await patchChecklist(testApp, auth, id, { licence: { result: 'pass' } })).status).toBe(400)
    const removed = await patchChecklist(testApp, auth, id, { old_0: null })
    expect(removed.status).toBe(200)
    expect(Object.keys(removed.body.lead.checklist)).toHaveLength(299)
  })

  it('400s a checklist that is not an object', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const id = await submit(testApp, { email: 'dana@example.com' })
    expect((await patchChecklist(testApp, auth, id, ['licence'])).status).toBe(400)
  })

  it('lets a user record results — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await item(testApp, admin, 'licence')
    const id = await submit(testApp, { email: 'dana@example.com' })
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    expect((await patchChecklist(testApp, user, id, { licence: { result: 'unknown' } })).status).toBe(200)
  })

  it('reads results against the new funnel when a lead moves', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await item(testApp, auth, 'licence')
    const id = await submit(testApp, { email: 'dana@example.com' })
    await patchChecklist(testApp, auth, id, { licence: { result: 'pass' } })
    const res = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization: auth }))
    const other = ((await res.json()) as { funnel: { id: number } }).funnel.id
    const [firstStage] = await testApp.db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, other)).orderBy(asc(stages.position))
    await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: firstStage!.id }, { authorization: auth }))
    const lead = await getLead(testApp, auth, id)
    expect(lead.checklistStatus).toBe('none')
    expect(lead.checklist['licence']!.result).toBe('pass')
  })
})

describe('GET /api/v1/leads checklist filters', () => {
  async function four(testApp: TestApp, auth: string) {
    await item(testApp, auth, 'licence')
    await item(testApp, auth, 'nights')
    const ana = await submit(testApp, { name: 'Ana', email: 'ana@example.com' })
    const ben = await submit(testApp, { name: 'Ben', email: 'ben@example.com' })
    const cal = await submit(testApp, { name: 'Cal', email: 'cal@example.com' })
    await submit(testApp, { name: 'Dee', email: 'dee@example.com' })
    await patchChecklist(testApp, auth, ana, { licence: { result: 'pass' }, nights: { result: 'pass' } })
    await patchChecklist(testApp, auth, ben, { licence: { result: 'pass' }, nights: { result: 'flag' } })
    await patchChecklist(testApp, auth, cal, { licence: { result: 'unknown' } })
  }
  const names = async (testApp: TestApp, auth: string, query: string) =>
    (await list(testApp, auth, query)).body.leads.map((lead) => lead.name)

  it('filters by the overall result and by one item', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await four(testApp, auth)
    expect(await names(testApp, auth, '?checklist=pass')).toEqual(['Ana'])
    expect(await names(testApp, auth, '?checklist=flag')).toEqual(['Ben'])
    expect(await names(testApp, auth, '?checklist=pending')).toEqual(['Dee', 'Cal'])
    expect(await names(testApp, auth, '?checklist=none')).toEqual([])
    expect(await names(testApp, auth, '?check.licence=pass')).toEqual(['Ben', 'Ana'])
    expect(await names(testApp, auth, '?check.nights=flag')).toEqual(['Ben'])
    expect(await names(testApp, auth, '?check.licence=unknown')).toEqual(['Dee', 'Cal'])
    const listed = await list(testApp, auth, '?checklist=flag')
    expect(listed.body.leads[0]!.checklistStatus).toBe('flag')
  })

  it('matches a funnel with no items only with checklist=none', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await submit(testApp, { name: 'Ana', email: 'ana@example.com' })
    expect(await names(testApp, auth, '?checklist=pass')).toEqual([])
    expect(await names(testApp, auth, '?checklist=none')).toEqual(['Ana'])
  })

  it.each([
    ['an item the funnel lacks', '?check.pets=pass', { error: 'unknown_checklist_item', key: 'pets' }],
    ['an unknown item result', '?check.licence=maybe', { error: 'invalid_request' }],
    ['an unknown overall result', '?checklist=done', { error: 'invalid_request' }],
  ])('400s %s', async (_label, query, body) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await item(testApp, auth, 'licence')
    const res = await list(testApp, auth, query)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject(body)
  })
})
