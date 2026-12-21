import type { ModelProvider, ModelRequest } from '@philo/contracts'
import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leadMessages, leads } from '../src/db/schema.ts'
import { cleanupTestApps, configureEmail, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// Reply drafts into the approval queue — ADR-0033, roadmap 12.2.

afterEach(async () => {
  await cleanupTestApps()
})

function provider(answer: string) {
  const requests: ModelRequest[] = []
  const model: ModelProvider & { requests: ModelRequest[] } = {
    model: 'test-model',
    requests,
    complete: async (request) => {
      requests.push(request)
      return { ok: true, text: answer, inputTokens: 10, outputTokens: 10 }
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

async function setup(model: ModelProvider) {
  const testApp = await createTestApp({ modelProvider: model })
  const auth = await setupAdmin(testApp)
  await testApp.app.request(
    '/api/v1/settings/ai',
    send('PATCH', { enabled: true, baseUrl: 'https://models.example.com/v1', model: 'm' }, auth),
  )
  await configureEmail(testApp)
  return { testApp, auth }
}

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${testApp.defaultFormKey}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

describe('AI reply drafts', () => {
  it('saves the model’s email as a draft for a person to approve, whatever the funnel’s setting', async () => {
    const model = provider('```json\n{"subject": "Next steps", "body": "Hi Dana,\\nThanks for applying.\\nAdmin"}\n```')
    const { testApp, auth } = await setup(model)
    const id = await submit(testApp, { name: 'Dana', email: 'dana@example.com' })

    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/reply`, send('POST', { instruction: 'Ask for a call time' }, auth))
    expect(res.status).toBe(201)
    const { message } = (await res.json()) as { message: { status: string; subject: string; bodyText: string; actor: string } }
    expect(message).toMatchObject({ status: 'draft', subject: 'Next steps', bodyText: 'Hi Dana,\nThanks for applying.\nAdmin' })
    expect(message.actor).toMatch(/^ai:\d+$/)
    expect(model.requests[0]!.messages[1]!.content).toContain('What to say, from the sender: Ask for a call time')
    expect(model.requests[0]!.json).toBe(true)

    const rows = await testApp.db.select().from(leadMessages)
    expect(rows.map((row) => row.status)).toEqual(['draft'])
  })

  it('stores nothing when the model does not answer with a subject and a body', async () => {
    const { testApp, auth } = await setup(provider('Sure! Here is an email for Dana.'))
    const id = await submit(testApp, { name: 'Dana', email: 'dana@example.com' })
    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/reply`, send('POST', {}, auth))
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'model_failed', detail: 'The model did not answer with a subject and a body.' })
    expect(await testApp.db.select().from(leadMessages)).toHaveLength(0)
  })

  it('refuses before asking the model when the lead has no email address', async () => {
    const model = provider('{}')
    const { testApp, auth } = await setup(model)
    const id = await submit(testApp, { name: 'Pat', phone: '555-0100' })
    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/reply`, send('POST', {}, auth))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'no_email' })
    expect(model.requests).toHaveLength(0)
  })

  it('refuses an instruction that is too long', async () => {
    const { testApp, auth } = await setup(provider('{}'))
    const id = await submit(testApp, { name: 'Dana', email: 'dana@example.com' })
    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/reply`, send('POST', { instruction: 'x'.repeat(501) }, auth))
    expect(res.status).toBe(400)
  })
})
