import type { ModelProvider } from '@philo/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTestApps, createTestApp, setupAdmin } from './support/app.ts'

// Plain-language search — ADR-0033, roadmap 12.4.

afterEach(async () => {
  await cleanupTestApps()
})

async function setup(answer: string) {
  const prompts: string[] = []
  const model: ModelProvider = {
    model: 'm',
    complete: async (request) => {
      prompts.push(request.messages.map((message) => message.content).join('\n'))
      return { ok: true, text: answer, inputTokens: 1, outputTokens: 1 }
    },
  }
  const testApp = await createTestApp({ modelProvider: model })
  const auth = await setupAdmin(testApp)
  const headers = { 'content-type': 'application/json', authorization: auth }
  await testApp.app.request('/api/v1/settings/ai', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ enabled: true, baseUrl: 'https://models.example.com/v1', model: 'm' }),
  })
  const search = (body: unknown) =>
    testApp.app.request('/api/v1/ai/search', { method: 'POST', headers, body: JSON.stringify(body) })
  return { search, prompts }
}

describe('POST /ai/search', () => {
  it('answers the search the model wrote, given the funnel’s names and today, never a lead', async () => {
    const { search, prompts } = await setup('{"query": "stage:New   no-contact:3d"}')
    const res = await search({ text: 'new leads nobody called in 3 days' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ query: 'stage:New no-contact:3d' })
    expect(prompts[0]).toContain('Stages: "New"')
    expect(prompts[0]).toContain('no-contact:<span>')
    expect(prompts[0]).toMatch(/Today: \d{4}-\d{2}-\d{2}/)
    expect(prompts[0]).toContain('Request: new leads nobody called in 3 days')
  })

  it('refuses an empty or long request, and an answer with no query', async () => {
    const { search } = await setup('I am not sure.')
    expect((await search({ text: ' ' })).status).toBe(400)
    expect((await search({ text: 'x'.repeat(301) })).status).toBe(400)
    const res = await search({ text: 'hot leads' })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'model_failed', detail: 'The model did not answer with a search.' })
  })
})
