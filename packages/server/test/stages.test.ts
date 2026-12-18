import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads, stages } from '../src/db/schema.ts'
import { DEFAULT_STAGES } from '../src/db/seed.ts'
import { MAX_STAGE_NAME_LENGTH, MAX_STAGES } from '../src/stages/service.ts'
import {
  cleanupTestApps,
  createTestApp,
  jsonPost,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

interface StageResponse {
  id: number
  name: string
  position: number
  isTerminal: boolean
  askFieldId: number | null
  leadCount: number
}

function jsonRequest(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function listStages(testApp: TestApp, authorization: string): Promise<StageResponse[]> {
  const res = await testApp.app.request('/api/v1/stages', { headers: { authorization } })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { stages: StageResponse[] }
  return body.stages
}

/** A lead parked in a stage, so the delete-if-empty and count paths have something real. */
async function seedLead(testApp: TestApp, stageId: number, isSpam = false): Promise<number> {
  const [lead] = await testApp.db
    .insert(leads)
    .values({ name: 'Dana Rivers', email: 'dana@example.com', currentStageId: stageId, isSpam })
    .returning({ id: leads.id })
  if (lead === undefined) throw new Error('failed to seed a lead')
  return lead.id
}

describe('GET /api/v1/stages', () => {
  it('returns the seeded funnel in order, with lead counts', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)

    expect(listed.map((stage) => stage.name)).toEqual(DEFAULT_STAGES.map((stage) => stage.name))
    expect(listed.map((stage) => stage.position)).toEqual([0, 1, 2, 3])
    expect(listed.at(-1)?.isTerminal).toBe(true)
    expect(listed.every((stage) => stage.leadCount === 0)).toBe(true)
  })

  it('counts quarantined leads too, so an empty count means deletable', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [first] = await listStages(testApp, authorization)
    await seedLead(testApp, first?.id ?? 0, true)

    const listed = await listStages(testApp, authorization)
    expect(listed[0]?.leadCount).toBe(1)
  })

  it('requires a session', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request('/api/v1/stages')
    expect(res.status).toBe(401)
  })
})

describe('POST /api/v1/stages', () => {
  it('appends a stage to the end of the funnel', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)

    const res = await testApp.app.request(
      '/api/v1/stages',
      jsonPost({ name: '  Screening  ' }, { authorization }),
    )
    expect(res.status).toBe(201)
    const created = (await res.json()) as { stage: StageResponse }
    expect(created.stage).toMatchObject({ name: 'Screening', position: 4, isTerminal: false, leadCount: 0 })

    const listed = await listStages(testApp, authorization)
    expect(listed.at(-1)?.name).toBe('Screening')
  })

  it('accepts a terminal stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request(
      '/api/v1/stages',
      jsonPost({ name: 'Rejected', isTerminal: true }, { authorization }),
    )
    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({ stage: { isTerminal: true } })
  })

  it.each([
    ['a missing name', {}],
    ['a blank name', { name: '   ' }],
    ['a non-string name', { name: 42 }],
    ['an over-long name', { name: 'x'.repeat(MAX_STAGE_NAME_LENGTH + 1) }],
  ])('rejects %s', async (_label, body) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/stages', jsonPost(body, { authorization }))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_name' })
  })

  it('rejects a non-boolean isTerminal rather than coercing it', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request(
      '/api/v1/stages',
      jsonPost({ name: 'Screening', isTerminal: 'yes' }, { authorization }),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_terminal' })
  })

  it('refuses to grow the funnel past the ceiling', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [pipeline] = await testApp.db.select({ id: stages.pipelineId }).from(stages).limit(1)
    const existing = (await testApp.db.select({ id: stages.id }).from(stages)).length
    await testApp.db
      .insert(stages)
      .values(
        Array.from({ length: MAX_STAGES - existing }, (_unused, index) => ({
          pipelineId: pipeline?.id ?? 0,
          name: `Filler ${index}`,
          position: existing + index,
        })),
      )

    const res = await testApp.app.request('/api/v1/stages', jsonPost({ name: 'One too many' }, { authorization }))
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'too_many_stages' })
  })
})

describe('PATCH /api/v1/stages/:id', () => {
  it('renames a stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [first] = await listStages(testApp, authorization)

    const res = await testApp.app.request(
      `/api/v1/stages/${first?.id}`,
      jsonRequest('PATCH', { name: 'Applied' }, authorization),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ stage: { id: first?.id, name: 'Applied' } })
  })

  it('flips the terminal flag', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)
    const terminal = listed.at(-1)

    const res = await testApp.app.request(
      `/api/v1/stages/${terminal?.id}`,
      jsonRequest('PATCH', { isTerminal: false }, authorization),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ stage: { isTerminal: false } })
  })

  it('404s an unknown stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request(
      '/api/v1/stages/9999',
      jsonRequest('PATCH', { name: 'Nope' }, authorization),
    )
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'not_found' })
  })

  it('rejects a blank rename', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [first] = await listStages(testApp, authorization)
    const res = await testApp.app.request(
      `/api/v1/stages/${first?.id}`,
      jsonRequest('PATCH', { name: '' }, authorization),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_name' })
  })
})

async function createAskField(testApp: TestApp, authorization: string, key: string, funnelId?: number) {
  const funnel = funnelId ?? (await testApp.db.select({ id: stages.pipelineId }).from(stages).orderBy(asc(stages.id)).limit(1))[0]!.id
  const res = await testApp.app.request(
    `/api/v1/funnels/${funnel}/fields`,
    jsonPost({ key, label: 'Close reason', type: 'select', options: ['No CDL', 'Took another job'] }, { authorization }),
  )
  expect(res.status).toBe(201)
  return ((await res.json()) as { field: { id: number } }).field.id
}

const patch = (testApp: TestApp, authorization: string, id: number, body: unknown) =>
  testApp.app.request(`/api/v1/stages/${id}`, jsonRequest('PATCH', body, authorization))

describe('a stage that asks for a field on entry — ADR-0024', () => {
  it('sets, keeps and clears the field, and lists it with the stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const terminal = (await listStages(testApp, authorization)).at(-1)!
    expect(terminal.askFieldId).toBeNull()
    const fieldId = await createAskField(testApp, authorization, 'close_reason')

    let res = await patch(testApp, authorization, terminal.id, { askFieldId: fieldId })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ stage: { askFieldId: fieldId } })
    // A patch that leaves it out keeps it.
    res = await patch(testApp, authorization, terminal.id, { name: 'Not hired' })
    await expect(res.json()).resolves.toMatchObject({ stage: { name: 'Not hired', askFieldId: fieldId } })
    expect((await listStages(testApp, authorization)).at(-1)?.askFieldId).toBe(fieldId)

    res = await patch(testApp, authorization, terminal.id, { askFieldId: null })
    await expect(res.json()).resolves.toMatchObject({ stage: { askFieldId: null } })
  })

  it('takes one on create', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const fieldId = await createAskField(testApp, authorization, 'close_reason')
    const res = await testApp.app.request(
      '/api/v1/stages',
      jsonPost({ name: 'Lost', isTerminal: true, askFieldId: fieldId }, { authorization }),
    )
    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({ stage: { name: 'Lost', askFieldId: fieldId } })
  })

  it('refuses another funnel\'s field, an unknown one and a non-id, changing nothing', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const [first] = await listStages(testApp, authorization)
    const created = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization }))
    const other = ((await created.json()) as { funnel: { id: number } }).funnel.id
    const foreign = await createAskField(testApp, authorization, 'close_reason', other)

    for (const askFieldId of [foreign, 9999, 'close_reason', 0, 1.5]) {
      const res = await patch(testApp, authorization, first!.id, { name: 'Changed', askFieldId })
      expect(res.status, String(askFieldId)).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'invalid_ask_field' })
    }
    const res = await testApp.app.request('/api/v1/stages', jsonPost({ name: 'Lost', askFieldId: foreign }, { authorization }))
    expect(res.status).toBe(400)
    const listed = await listStages(testApp, authorization)
    expect(listed[0]).toMatchObject({ name: first!.name, askFieldId: null })
    expect(listed.map((stage) => stage.name)).not.toContain('Lost')
  })

  it('stops asking once the field is deleted', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const terminal = (await listStages(testApp, authorization)).at(-1)!
    const fieldId = await createAskField(testApp, authorization, 'close_reason')
    await patch(testApp, authorization, terminal.id, { askFieldId: fieldId })
    const funnel = (await testApp.db.select({ id: stages.pipelineId }).from(stages).where(eq(stages.id, terminal.id)))[0]!.id
    const res = await testApp.app.request(`/api/v1/funnels/${funnel}/fields/${fieldId}`, {
      method: 'DELETE',
      headers: { authorization },
    })
    expect(res.status).toBe(200)
    expect((await listStages(testApp, authorization)).at(-1)?.askFieldId).toBeNull()
  })
})

describe('POST /api/v1/stages/reorder', () => {
  it('applies a new order and renumbers positions from zero', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)
    const reversed = listed.toReversed().map((stage) => stage.id)

    const res = await testApp.app.request('/api/v1/stages/reorder', jsonPost({ stageIds: reversed }, { authorization }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { stages: StageResponse[] }
    expect(body.stages.map((stage) => stage.id)).toEqual(reversed)
    expect(body.stages.map((stage) => stage.position)).toEqual([0, 1, 2, 3])

    const persisted = await testApp.db
      .select({ id: stages.id })
      .from(stages)
      .orderBy(asc(stages.position))
    expect(persisted.map((stage) => stage.id)).toEqual(reversed)
  })

  it.each([
    ['a partial list', (ids: number[]) => ids.slice(0, 2)],
    ['a duplicated id', (ids: number[]) => [ids[0] ?? 0, ...ids.slice(0, ids.length - 1)]],
    ['an unknown id', (ids: number[]) => [...ids.slice(1), 9999]],
  ])('rejects %s without touching the order', async (_label, mangle) => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const before = await listStages(testApp, authorization)
    const ids = before.map((stage) => stage.id)

    const res = await testApp.app.request(
      '/api/v1/stages/reorder',
      jsonPost({ stageIds: mangle(ids) }, { authorization }),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_order' })
    expect((await listStages(testApp, authorization)).map((stage) => stage.id)).toEqual(ids)
  })

  it('rejects a non-array payload', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/stages/reorder', jsonPost({ stageIds: 'all' }, { authorization }))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'invalid_order' })
  })
})

describe('DELETE /api/v1/stages/:id', () => {
  it('deletes an empty stage and returns the remaining funnel', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)
    const doomed = listed[1]

    const res = await testApp.app.request(
      `/api/v1/stages/${doomed?.id}`,
      jsonRequest('DELETE', undefined, authorization),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { stages: StageResponse[] }
    expect(body.stages.map((stage) => stage.id)).not.toContain(doomed?.id)
    expect(await testApp.db.select({ id: stages.id }).from(stages).where(eq(stages.id, doomed?.id ?? 0))).toEqual([])
  })

  it('refuses a stage that still holds a lead', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)
    await seedLead(testApp, listed[1]?.id ?? 0)

    const res = await testApp.app.request(
      `/api/v1/stages/${listed[1]?.id}`,
      jsonRequest('DELETE', undefined, authorization),
    )
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'stage_not_empty' })
  })

  it('refuses a quarantined lead as an occupant too', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)
    await seedLead(testApp, listed[1]?.id ?? 0, true)

    const res = await testApp.app.request(
      `/api/v1/stages/${listed[1]?.id}`,
      jsonRequest('DELETE', undefined, authorization),
    )
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'stage_not_empty' })
  })

  it('keeps the last stage, so intake always has somewhere to file', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const listed = await listStages(testApp, authorization)

    for (const stage of listed.slice(1)) {
      const res = await testApp.app.request(
        `/api/v1/stages/${stage.id}`,
        jsonRequest('DELETE', undefined, authorization),
      )
      expect(res.status).toBe(200)
    }

    const last = await listStages(testApp, authorization)
    expect(last).toHaveLength(1)
    const res = await testApp.app.request(
      `/api/v1/stages/${last[0]?.id}`,
      jsonRequest('DELETE', undefined, authorization),
    )
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'last_stage' })
  })

  it('404s an unknown stage', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/stages/9999', jsonRequest('DELETE', undefined, authorization))
    expect(res.status).toBe(404)
  })
})
