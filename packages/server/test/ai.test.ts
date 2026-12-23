import type { ModelProvider, ModelRequest } from '@philo/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openAiCompatible } from '../src/ai/client.ts'
import { AI_LOG_RETENTION_MS, callModel, pruneAiLog } from '../src/ai/service.ts'
import { normalizeBaseUrl, readAiSettings, validateAiSettings, writeAiSettings, type AiSettings } from '../src/ai/settings.ts'
import { aiRequests } from '../src/db/schema.ts'
import { cleanupTestApps, createPerson, createTestApp, operatorAuth, setupAdmin, type TestApp } from './support/app.ts'

// The AI layer's base — ADR-0033: settings, the OpenAI-compatible client,
// limits and the request log.

const AI_PATH = '/api/v1/settings/ai'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

const READY: AiSettings = {
  enabled: true,
  baseUrl: 'https://models.example.com/v1',
  model: 'small-model',
  apiKey: 'sk-test',
  dailyLimit: 500,
}

function send(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

/** A chat-completions endpoint that records what it was sent. */
function fakeEndpoint(answer = 'Hello there.', status = 200) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const body =
      status === 200
        ? {
            choices: [{ message: { role: 'assistant', content: answer } }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          }
        : { error: { message: 'Incorrect API key provided' } }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { calls, fetchImpl }
}

describe('normalizeBaseUrl', () => {
  it('takes http and https endpoints, local ones included, and drops a trailing slash', () => {
    expect(normalizeBaseUrl(' https://api.example.com/v1/ ')).toBe('https://api.example.com/v1')
    expect(normalizeBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1')
    expect(normalizeBaseUrl('')).toBe('')
  })

  it('refuses other schemes, credentials in the URL and query strings', () => {
    expect(normalizeBaseUrl('ftp://example.com')).toBeUndefined()
    expect(normalizeBaseUrl('https://user:pw@example.com/v1')).toBeUndefined()
    expect(normalizeBaseUrl('https://example.com/v1?key=1')).toBeUndefined()
    expect(normalizeBaseUrl('not a url')).toBeUndefined()
  })
})

describe('validateAiSettings', () => {
  const off: AiSettings = { enabled: false, baseUrl: '', model: '', apiKey: '', dailyLimit: 500 }

  it('needs an endpoint and a model before AI can be turned on', () => {
    expect(validateAiSettings(off, { enabled: true })).toMatchObject({ ok: false, error: 'not_configured' })
    expect(validateAiSettings(off, { enabled: true, baseUrl: 'https://a.example.com/v1', model: 'm' }).ok).toBe(true)
  })

  it('clears the stored key when the endpoint changes, unless a key comes with it', () => {
    const moved = validateAiSettings(READY, { baseUrl: 'https://other.example.com/v1' })
    expect(moved.ok && moved.value.apiKey).toBe('')
    const same = validateAiSettings(READY, { baseUrl: 'https://models.example.com/v1/' })
    expect(same.ok && same.value.apiKey).toBe('sk-test')
    const withKey = validateAiSettings(READY, { baseUrl: 'https://other.example.com/v1', apiKey: 'sk-new' })
    expect(withKey.ok && withKey.value.apiKey).toBe('sk-new')
  })

  it('refuses wrong types and out-of-range limits', () => {
    expect(validateAiSettings(READY, { enabled: 'yes' })).toMatchObject({ error: 'invalid_enabled' })
    expect(validateAiSettings(READY, { dailyLimit: -1 })).toMatchObject({ error: 'invalid_daily_limit' })
    expect(validateAiSettings(READY, { dailyLimit: 1.5 })).toMatchObject({ error: 'invalid_daily_limit' })
    expect(validateAiSettings(READY, { apiKey: 'a\nb' })).toMatchObject({ error: 'invalid_api_key' })
  })
})

describe('openAiCompatible', () => {
  it('posts a chat completion with the key and reads the answer and token counts', async () => {
    const endpoint = fakeEndpoint('Hi.')
    const provider = openAiCompatible(READY, endpoint.fetchImpl)
    const result = await provider.complete({
      messages: [{ role: 'user', content: 'Say hi' }],
      maxTokens: 10,
      json: true,
    })
    expect(result).toEqual({ ok: true, text: 'Hi.', inputTokens: 12, outputTokens: 3 })
    const call = endpoint.calls[0]!
    expect(call.url).toBe('https://models.example.com/v1/chat/completions')
    expect(call.init.redirect).toBe('error')
    expect((call.init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-test')
    expect(JSON.parse(call.init.body as string)).toMatchObject({
      model: 'small-model',
      max_tokens: 10,
      response_format: { type: 'json_object' },
    })
  })

  it('sends no authorization header without a key, for local models', async () => {
    const endpoint = fakeEndpoint()
    await openAiCompatible({ ...READY, apiKey: '' }, endpoint.fetchImpl).complete({ messages: [], maxTokens: 5 })
    expect((endpoint.calls[0]!.init.headers as Record<string, string>)['authorization']).toBeUndefined()
  })

  it("reports the endpoint's own reason for a refusal", async () => {
    const endpoint = fakeEndpoint('', 401)
    const result = await openAiCompatible(READY, endpoint.fetchImpl).complete({ messages: [], maxTokens: 5 })
    expect(result).toEqual({ ok: false, error: 'The endpoint answered 401: Incorrect API key provided' })
  })

  it('says so when the endpoint cannot be reached', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    const result = await openAiCompatible(READY, failing).complete({ messages: [], maxTokens: 5 })
    expect(result).toEqual({ ok: false, error: 'Could not reach the model endpoint.' })
  })
})

describe('AI settings routes', () => {
  it('never returns the key, and test-sends one prompt to the endpoint as stored', async () => {
    const endpoint = fakeEndpoint('Hello!')
    const testApp = await createTestApp({ modelFetch: endpoint.fetchImpl })
    const admin = await setupAdmin(testApp)

    const saved = await testApp.app.request(
      AI_PATH,
      send('PATCH', { baseUrl: 'https://models.example.com/v1', model: 'small-model', apiKey: 'sk-secret' }, admin),
    )
    expect(saved.status).toBe(200)
    const body = (await saved.json()) as { settings: Record<string, unknown> }
    expect(body.settings).toMatchObject({ enabled: false, apiKeySet: true, usedToday: 0, dailyLimit: 500 })
    expect(JSON.stringify(body)).not.toContain('sk-secret')

    const test = await testApp.app.request(`${AI_PATH}/test`, send('POST', {}, admin))
    expect(test.status).toBe(200)
    expect(await test.json()).toEqual({ ok: true, answer: 'Hello!' })
    expect((endpoint.calls[0]!.init.headers as Record<string, string>)['authorization']).toBe('Bearer sk-secret')

    const read = (await (await testApp.app.request(AI_PATH, { headers: { authorization: admin } })).json()) as {
      settings: { usedToday: number }
    }
    expect(read.settings.usedToday).toBe(1)
  })

  it('is for admins only', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    expect((await testApp.app.request(AI_PATH, { headers: { authorization: user } })).status).toBe(403)
  })

  it('refuses a test with no endpoint, and reports a failing one as 502', async () => {
    const testApp = await createTestApp({ modelFetch: fakeEndpoint('', 401).fetchImpl })
    const admin = await setupAdmin(testApp)
    expect((await testApp.app.request(`${AI_PATH}/test`, send('POST', {}, admin))).status).toBe(409)
    await testApp.app.request(AI_PATH, send('PATCH', { baseUrl: 'https://models.example.com/v1', model: 'm' }, admin))
    const failed = await testApp.app.request(`${AI_PATH}/test`, send('POST', {}, admin))
    expect(failed.status).toBe(502)
    expect(await failed.json()).toEqual({
      error: 'model_failed',
      detail: 'The endpoint answered 401: Incorrect API key provided',
    })
  })
})

function recordingProvider(answer = 'ok'): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  return {
    model: 'hosted-model',
    requests,
    complete: async (request) => {
      requests.push(request)
      return { ok: true, text: answer, inputTokens: 5, outputTokens: 1 }
    },
  }
}

describe('callModel', () => {
  async function turnOn(testApp: TestApp, admin: string, patch: Record<string, unknown> = {}) {
    await testApp.app.request(
      AI_PATH,
      send('PATCH', { enabled: true, baseUrl: 'https://models.example.com/v1', model: 'm', ...patch }, admin),
    )
  }

  it('sends nothing while AI is off', async () => {
    const provider = recordingProvider()
    const testApp = await createTestApp({ modelProvider: provider })
    const result = await callModel(
      { tenant: testApp.tenant, modelProvider: provider },
      {
        feature: 'brief',
        request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 5 },
      },
    )
    expect(result).toMatchObject({ ok: false, error: 'ai_off' })
    expect(provider.requests).toHaveLength(0)
  })

  it('logs each call without its text, and stops at the daily limit', async () => {
    const provider = recordingProvider('A secret answer')
    const testApp = await createTestApp({ modelProvider: provider })
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin, { dailyLimit: 1 })
    const deps = { tenant: testApp.tenant, modelProvider: provider }
    const call = {
      feature: 'brief' as const,
      request: { messages: [{ role: 'user' as const, content: 'A secret prompt' }], maxTokens: 5 },
    }

    expect(await callModel(deps, call)).toMatchObject({ ok: true, value: 'A secret answer' })
    expect(await callModel(deps, call)).toMatchObject({ ok: false, error: 'limit_reached' })
    expect(provider.requests).toHaveLength(1)

    const rows = await testApp.db.select().from(aiRequests)
    expect(rows.map((row) => [row.feature, row.outcome, row.model, row.inputTokens])).toEqual([
      ['brief', 'ok', 'hosted-model', 5],
      ['brief', 'limit', 'hosted-model', null],
    ])
    expect(JSON.stringify(rows)).not.toContain('secret')
  })

  it('runs one call at a time for each person', async () => {
    const waiting: (() => void)[] = []
    const slow: ModelProvider = {
      model: 'slow',
      complete: () =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ ok: true, text: 'done', inputTokens: null, outputTokens: null }))
        }),
    }
    const testApp = await createTestApp({ modelProvider: slow })
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const deps = { tenant: testApp.tenant, modelProvider: slow }
    const call = { feature: 'brief' as const, userId: 1, request: { messages: [], maxTokens: 5 } }

    const first = callModel(deps, call)
    expect(await callModel(deps, call)).toMatchObject({ ok: false, error: 'busy' })
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    expect(await callModel(deps, call)).toMatchObject({ ok: false, error: 'busy' })
    const other = callModel(deps, { ...call, userId: await createPerson(testApp) })
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    for (const release of waiting) release()
    expect(await first).toMatchObject({ ok: true, value: 'done' })
    expect(await other).toMatchObject({ ok: true, value: 'done' })
  })

  it('removes log rows older than 90 days', async () => {
    const testApp = await createTestApp()
    const now = new Date('2026-12-21T12:00:00Z')
    await testApp.db.insert(aiRequests).values([
      {
        feature: 'brief',
        model: 'm',
        durationMs: 1,
        outcome: 'ok',
        createdAt: new Date(now.getTime() - AI_LOG_RETENTION_MS - 1000),
      },
      { feature: 'brief', model: 'm', durationMs: 1, outcome: 'ok', createdAt: new Date(now.getTime() - 1000) },
    ])
    await pruneAiLog(testApp.tenant, now)
    expect(await testApp.db.select().from(aiRequests)).toHaveLength(1)
    expect((await readAiSettings(testApp.db)).enabled).toBe(false)
  })
})

describe('AI locked off by the deployment', () => {
  /** The business had AI fully on, chat answers included, before the operator set the lock. */
  async function lockedApp() {
    const model = recordingProvider()
    const testApp = await createTestApp({ aiLocked: true, modelProvider: model })
    const admin = await setupAdmin(testApp)
    await writeAiSettings(testApp.tenant, READY)
    return { testApp, admin, model }
  }

  it('refuses every AI request, whatever the settings say', async () => {
    const { testApp, admin, model } = await lockedApp()
    const status = await testApp.app.request('/api/v1/ai', { headers: { authorization: admin } })
    expect(await status.json()).toEqual({ enabled: false, locked: true })
    const refused = await testApp.app.request('/api/v1/ai/search', send('POST', { text: 'new leads' }, admin))
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ error: 'ai_locked' })
    expect(model.requests).toHaveLength(0)
    expect(await testApp.db.select().from(aiRequests)).toHaveLength(0)
  })

  it('refuses to read, change or test the settings, and leaves them as they were', async () => {
    const { testApp, admin, model } = await lockedApp()
    for (const [path, init] of [
      [AI_PATH, { headers: { authorization: admin } }],
      [AI_PATH, send('PATCH', { enabled: false }, admin)],
      [`${AI_PATH}/test`, send('POST', {}, admin)],
    ] as const) {
      const response = await testApp.app.request(path, init)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'ai_locked' })
    }
    expect(model.requests).toHaveLength(0)
    expect(await readAiSettings(testApp.db)).toEqual(READY)
  })

  it('still tells a non-admin only that the page is for admins', async () => {
    const { testApp } = await lockedApp()
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    expect((await testApp.app.request(AI_PATH, { headers: { authorization: user } })).status).toBe(403)
  })
})
