import { afterEach, describe, expect, it } from 'vitest'
import { describeRoute, listAudit, pruneAudit, recordAudit } from '../src/audit/service.ts'
import { auditEvents } from '../src/db/schema.ts'
import { cleanupTestApps, createPerson, createTestApp, operatorAuth, setupAdmin, type TestApp } from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

function send(testApp: TestApp, authorization: string, method: string, path: string, body?: unknown) {
  return testApp.app.request(`/api/v1${path}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function log(testApp: TestApp, authorization: string) {
  const response = await send(testApp, authorization, 'GET', '/audit')
  expect(response.status).toBe(200)
  const { entries } = (await response.json()) as { entries: { action: string; fields: string[]; userName: string }[] }
  return entries
}

describe('audit log', () => {
  it('records an admin change with the field names and never the values', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    expect((await send(testApp, admin, 'PATCH', '/settings/backups', { hour: 5, keep: 41 })).status).toBe(200)

    const entries = await log(testApp, admin)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ action: 'PATCH /settings/backups', fields: ['hour', 'keep'], userName: 'Admin' })
    const stored = await testApp.db.select().from(auditEvents)
    expect(JSON.stringify(stored.map(({ createdAt: _at, ...row }) => row))).not.toContain('41')
  })

  it('skips refused changes, reads, and lead work, but keeps API keys and exports', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    expect((await send(testApp, admin, 'PATCH', '/settings/backups', { hour: 99 })).status).toBe(400)
    expect((await send(testApp, admin, 'GET', '/settings/backups')).status).toBe(200)
    expect(
      (await send(testApp, admin, 'POST', '/leads', { name: 'Avery Example', email: 'avery@example.com' })).status,
    ).toBe(201)
    expect((await send(testApp, admin, 'POST', '/api-keys', { name: 'Laptop' })).status).toBe(201)
    expect((await send(testApp, admin, 'GET', '/leads/export')).status).toBe(200)

    const actions = (await log(testApp, admin)).map((entry) => entry.action)
    expect(actions).toEqual(['GET /leads/export', 'POST /api-keys'])
  })

  it('is for admins only', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const person = await operatorAuth(testApp, await createPerson(testApp))
    expect((await send(testApp, person, 'GET', '/audit')).status).toBe(403)
  })

  it('names the record from the path and hides long keys', () => {
    expect(describeRoute('/stages/4/sequence')).toEqual({ route: '/stages/:id/sequence', target: 'stages 4' })
    expect(describeRoute(`/webhooks/${'a'.repeat(64)}`)).toEqual({ route: '/webhooks/:key', target: null })
  })

  it('keeps a year', async () => {
    const testApp = await createTestApp()
    await recordAudit(testApp.db, { userName: 'cli', actor: 'cli', action: 'import' })
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
    await testApp.db.insert(auditEvents).values({
      createdAt: old,
      userName: 'Admin',
      actor: 'user:1',
      action: 'PATCH /settings/ai',
      fields: '[]',
    })
    await pruneAudit(testApp.tenant)
    expect((await listAudit(testApp.db)).map((entry) => entry.action)).toEqual(['import'])
  })
})
