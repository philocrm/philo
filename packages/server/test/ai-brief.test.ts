import type { ModelProvider, ModelRequest } from '@philo/contracts'
import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leads } from '../src/db/schema.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// The lead brief — ADR-0033, roadmap 12.1.

afterEach(async () => {
  await cleanupTestApps()
})

function provider(answer = '- Dana, applied for driver.\n- Waiting on a call back.') {
  const requests: ModelRequest[] = []
  const model: ModelProvider & { requests: ModelRequest[] } = {
    model: 'test-model',
    requests,
    complete: async (request) => {
      requests.push(request)
      return { ok: true, text: answer, inputTokens: 100, outputTokens: 20 }
    },
  }
  return model
}

function send(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function setup(model: ModelProvider, enabled = true) {
  const testApp = await createTestApp({ modelProvider: model })
  const auth = await setupAdmin(testApp)
  if (enabled) {
    await testApp.app.request(
      '/api/v1/settings/ai',
      send('PATCH', { enabled: true, baseUrl: 'https://models.example.com/v1', model: 'm' }, auth),
    )
  }
  return { testApp, auth }
}

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${testApp.defaultFormKey}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

describe('lead brief', () => {
  it('says whether AI is on, for any signed-in person', async () => {
    const { testApp, auth } = await setup(provider(), false)
    expect(await (await testApp.app.request('/api/v1/ai', { headers: { authorization: auth } })).json()).toEqual({
      enabled: false,
      locked: false,
    })
  })

  it('writes a brief from the lead alone, keeps it, and marks it stale once the lead changes', async () => {
    const model = provider()
    const { testApp, auth } = await setup(model)
    const id = await submit(testApp, { name: 'Dana Smith', email: 'dana@example.com', years_experience: '7' })
    const path = `/api/v1/ai/leads/${id}/brief`

    expect(await (await testApp.app.request(path, { headers: { authorization: auth } })).json()).toEqual({
      brief: null,
    })
    const made = await testApp.app.request(path, send('POST', {}, auth))
    expect(made.status).toBe(200)
    const body = (await made.json()) as { brief: { text: string; stale: boolean; model: string } }
    expect(body.brief).toMatchObject({
      text: '- Dana, applied for driver.\n- Waiting on a call back.',
      stale: false,
      model: 'test-model',
    })

    const prompt = model.requests[0]!.messages.map((message) => message.content).join('\n')
    expect(prompt).toContain('Name: Dana Smith')
    expect(prompt).toContain('years_experience: 7')
    // Contact details are not sent, only whether there are any.
    expect(prompt).not.toContain('dana@example.com')
    expect(prompt).toContain('Has email: yes')

    await testApp.app.request(`/api/v1/leads/${id}/notes`, send('POST', { note: 'Called, left a voicemail.' }, auth))
    const read = (await (await testApp.app.request(path, { headers: { authorization: auth } })).json()) as {
      brief: { stale: boolean }
    }
    expect(read.brief.stale).toBe(true)

    await testApp.app.request(path, send('POST', {}, auth))
    expect(model.requests[1]!.messages[1]!.content).toContain('Note: Called, left a voicemail.')
  })

  it('never sends a field marked "Not sent to AI", nor its form answer', async () => {
    const model = provider()
    const { testApp, auth } = await setup(model)
    const funnels = (await (
      await testApp.app.request('/api/v1/funnels', { headers: { authorization: auth } })
    ).json()) as {
      funnels: { id: number }[]
    }
    await testApp.app.request(
      `/api/v1/funnels/${funnels.funnels[0]!.id}/fields`,
      send(
        'POST',
        { key: 'health', label: 'Health notes', type: 'text', intakeKeys: ['health_notes'], aiExcluded: true },
        auth,
      ),
    )
    const id = await submit(testApp, { name: 'Lee', email: 'lee@example.com', health_notes: 'private detail' })
    await testApp.app.request(`/api/v1/ai/leads/${id}/brief`, send('POST', {}, auth))
    const prompt = model.requests[0]!.messages[1]!.content
    expect(prompt).not.toContain('private detail')
    expect(prompt).not.toContain('Health notes')
  })

  it('refuses while AI is off, and for a lead that does not exist', async () => {
    const model = provider()
    const { testApp, auth } = await setup(model, false)
    const id = await submit(testApp, { name: 'Ana', email: 'ana@example.com' })
    const off = await testApp.app.request(`/api/v1/ai/leads/${id}/brief`, send('POST', {}, auth))
    expect(off.status).toBe(409)
    expect(await off.json()).toEqual({ error: 'ai_off' })
    expect((await testApp.app.request('/api/v1/ai/leads/9999/brief', send('POST', {}, auth))).status).toBe(404)
    expect(model.requests).toHaveLength(0)
  })
})
