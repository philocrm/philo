import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { savedViews, users } from '../src/db/schema.ts'
import { MAX_VIEWS } from '../src/views/service.ts'
import { cleanupTestApps, createPerson, createTestApp, jsonPost, operatorAuth, setupAdmin, type TestApp } from './support/app.ts'

afterEach(() => cleanupTestApps())

interface View {
  id: number
  name: string
  query: string
  sort: string | null
  order: string | null
  shared: boolean
  createdBy: number | null
  canEdit: boolean
}

async function people() {
  const testApp = createTestApp()
  const admin = await setupAdmin(testApp)
  const danaId = createPerson(testApp, { email: 'dana@example.com' })
  const leeId = createPerson(testApp, { email: 'lee@example.com' })
  return { testApp, admin, dana: await operatorAuth(testApp, danaId), danaId, lee: await operatorAuth(testApp, leeId), leeId }
}

function call(testApp: TestApp, authorization: string, method: string, path: string, body?: unknown) {
  return testApp.app.request(`/api/v1${path}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function create(testApp: TestApp, authorization: string, body: Record<string, unknown>) {
  const res = await testApp.app.request('/api/v1/views', { ...jsonPost(body), headers: { ...jsonPost(body).headers, authorization } })
  return { status: res.status, body: (await res.json()) as { view: View; error?: string } }
}

async function list(testApp: TestApp, authorization: string): Promise<View[]> {
  const res = await call(testApp, authorization, 'GET', '/views')
  expect(res.status).toBe(200)
  return ((await res.json()) as { views: View[] }).views
}

describe('saved views — ADR-0024', () => {
  it('saves a personal view that only its owner sees', async () => {
    const { testApp, dana, danaId, lee } = await people()
    const created = await create(testApp, dana, { name: '  Stale screens ', query: 'stage:"Phone screen" no-contact:2d' })
    expect(created.status).toBe(201)
    expect(created.body.view).toMatchObject({
      name: 'Stale screens',
      query: 'stage:"Phone screen" no-contact:2d',
      sort: null,
      order: null,
      shared: false,
      createdBy: danaId,
      canEdit: true,
      mine: true,
    })
    expect(await list(testApp, dana)).toHaveLength(1)
    expect(await list(testApp, lee)).toEqual([])
    // Hidden, not forbidden: another user's personal view does not exist for them.
    expect((await call(testApp, lee, 'DELETE', `/views/${created.body.view.id}`)).status).toBe(404)
  })

  it('shows a shared view to everyone, editable by its creator and admins only', async () => {
    const { testApp, admin, dana, lee } = await people()
    const { body } = await create(testApp, dana, { name: 'Overdue', query: 'next:overdue', sort: 'nextStep', order: 'asc', shared: true })
    const id = body.view.id

    const seenByLee = await list(testApp, lee)
    expect(seenByLee).toEqual([expect.objectContaining({ id, shared: true, canEdit: false, mine: false, sort: 'nextStep', order: 'asc' })])
    const leeEdit = await call(testApp, lee, 'PATCH', `/views/${id}`, { name: 'Mine now' })
    expect(leeEdit.status).toBe(403)
    expect(await leeEdit.json()).toEqual({ error: 'view_forbidden' })

    expect((await list(testApp, admin))[0]?.canEdit).toBe(true)
    const renamed = await call(testApp, admin, 'PATCH', `/views/${id}`, { name: 'Overdue steps' })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as { view: View }).view.name).toBe('Overdue steps')
    // Only the user who saved it takes a shared view back to personal.
    expect((await call(testApp, admin, 'PATCH', `/views/${id}`, { shared: false })).status).toBe(403)
    expect((await call(testApp, lee, 'DELETE', `/views/${id}`)).status).toBe(403)
    expect((await call(testApp, admin, 'DELETE', `/views/${id}`)).status).toBe(204)
    expect(await list(testApp, dana)).toEqual([])
  })

  it('lists shared views first, then the caller’s own, each in saving order', async () => {
    const { testApp, dana, lee } = await people()
    await create(testApp, dana, { name: 'Mine A', query: 'a' })
    await create(testApp, lee, { name: 'Team 1', query: 'b', shared: true })
    await create(testApp, dana, { name: 'Mine B', query: 'c' })
    await create(testApp, dana, { name: 'Team 2', query: 'd', shared: true })
    expect((await list(testApp, dana)).map((view) => view.name)).toEqual(['Team 1', 'Team 2', 'Mine A', 'Mine B'])
  })

  it('lets the owner change the query, sort and scope, keeping what is not given', async () => {
    const { testApp, dana, lee } = await people()
    const { body } = await create(testApp, dana, { name: 'Recent', query: 'newer:7d', sort: 'lastReply', order: 'desc' })
    const id = body.view.id
    const res = await call(testApp, dana, 'PATCH', `/views/${id}`, { query: 'newer:14d', sort: 'created' })
    const view = ((await res.json()) as { view: View }).view
    // A new sort without an order takes the sort's default.
    expect(view).toMatchObject({ name: 'Recent', query: 'newer:14d', sort: 'created', order: null })
    const cleared = ((await (await call(testApp, dana, 'PATCH', `/views/${id}`, { sort: null })).json()) as { view: View }).view
    expect(cleared).toMatchObject({ sort: null, order: null })

    await call(testApp, dana, 'PATCH', `/views/${id}`, { shared: true })
    expect(await list(testApp, lee)).toEqual([expect.objectContaining({ id, shared: true })])
    await call(testApp, dana, 'PATCH', `/views/${id}`, { shared: false })
    expect(await list(testApp, lee)).toEqual([])
  })

  it('refuses bad names, queries and sorts', async () => {
    const { testApp, dana } = await people()
    const cases: [Record<string, unknown>, string][] = [
      [{ query: 'x' }, 'invalid_name'],
      [{ name: '   ' }, 'invalid_name'],
      [{ name: 'x'.repeat(61) }, 'invalid_name'],
      [{ name: 'Long', query: 'x'.repeat(1_001) }, 'invalid_query'],
      [{ name: 'Num', query: 5 }, 'invalid_query'],
      [{ name: 'Sort', sort: 'bogus' }, 'invalid_sort'],
      [{ name: 'Order', sort: 'created', order: 'up' }, 'invalid_sort'],
      [{ name: 'Lonely order', order: 'asc' }, 'invalid_sort'],
      [{ name: 'Shared', shared: 'yes' }, 'invalid_request'],
    ]
    for (const [body, error] of cases) {
      const res = await create(testApp, dana, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(res.body.error).toBe(error)
    }
    // An empty query is the whole list, perhaps in another order.
    expect((await create(testApp, dana, { name: 'Everything by reply', sort: 'lastReply' })).status).toBe(201)
  })

  it('caps personal views per user and shared views per instance', async () => {
    const { testApp, dana, lee, danaId } = await people()
    testApp.db
      .insert(savedViews)
      .values(Array.from({ length: MAX_VIEWS }, (_, i) => ({ name: `v${i}`, query: '', ownerId: danaId, createdBy: danaId })))
      .run()
    expect((await create(testApp, dana, { name: 'One more' })).body.error).toBe('too_many_views')
    // Lee's own allowance is untouched.
    expect((await create(testApp, lee, { name: 'Mine' })).status).toBe(201)
    testApp.db
      .insert(savedViews)
      .values(Array.from({ length: MAX_VIEWS }, (_, i) => ({ name: `s${i}`, query: '', ownerId: null, createdBy: danaId })))
      .run()
    const shared = await create(testApp, lee, { name: 'Team', shared: true })
    expect(shared.status).toBe(409)
    expect(shared.body.error).toBe('too_many_views')
  })

  it('drops a deleted user’s personal views and keeps their shared ones', async () => {
    const { testApp, dana, danaId, lee } = await people()
    await create(testApp, dana, { name: 'Private' })
    await create(testApp, dana, { name: 'Team', shared: true })
    testApp.db.delete(users).where(eq(users.id, danaId)).run()
    const remaining = await list(testApp, lee)
    expect(remaining).toEqual([expect.objectContaining({ name: 'Team', createdBy: null, canEdit: false })])
    expect(testApp.db.select().from(savedViews).all()).toHaveLength(1)
  })
})
