import type { ModelProvider, ModelRequest } from '@philo/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AI_MAX_TURNS, HANDOFF_TEXT } from '../src/chat/ai.ts'
import { webChats } from '../src/db/schema.ts'
import { writeAiSettings } from '../src/ai/settings.ts'
import { cleanupTestApps, createTestApp, setupAdmin, type TestApp } from './support/app.ts'

// The AI first responder — ADR-0038, roadmap 17.3.

afterEach(async () => {
  await cleanupTestApps()
})

const SITE = 'https://www.example.com'

function provider(answers: string[]) {
  const requests: ModelRequest[] = []
  const model: ModelProvider & { requests: ModelRequest[] } = {
    model: 'test-model',
    requests,
    complete: async (request) => {
      requests.push(request)
      return {
        ok: true,
        text: answers[Math.min(requests.length - 1, answers.length - 1)]!,
        inputTokens: 1,
        outputTokens: 1,
      }
    },
  }
  return model
}

function patch(testApp: TestApp, auth: string, path: string, body: unknown) {
  return testApp.app.request(`/api/v1${path}`, {
    method: 'PATCH',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function setup(model: ModelProvider, policy: 'people' | 'ai_draft' | 'ai_live') {
  const testApp = await createTestApp({ modelProvider: model })
  const admin = await setupAdmin(testApp)
  expect(
    (
      await patch(testApp, admin, '/settings/ai', {
        enabled: true,
        baseUrl: 'https://models.example.com/v1',
        model: 'm',
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await patch(testApp, admin, '/settings/chat', {
        enabled: true,
        origins: [SITE],
        answerPolicy: policy,
        aiNotes: 'We are open 9 to 5 on weekdays. Shipping takes a week.',
      })
    ).status,
  ).toBe(200)
  return { testApp, admin }
}

async function startChat(testApp: TestApp) {
  const started = await testApp.app.request('/api/chat', {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json' },
    body: '{}',
  })
  const { token } = (await started.json()) as { token: string }
  const headers = { origin: SITE, 'content-type': 'application/json', 'x-philo-chat': token }
  return {
    say: async (text: string) => {
      const response = await testApp.app.request('/api/chat/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text }),
      })
      expect(response.status).toBe(201)
    },
    said: async () =>
      (
        (await (await testApp.app.request('/api/chat', { headers })).json()) as {
          messages: { direction: string; body: string }[]
        }
      ).messages,
  }
}

describe('the AI first responder', () => {
  it('answers from the notes, and the notes reach the model while lead fields never do', async () => {
    const model = provider(['{"reply": "We are open 9 to 5 on weekdays.", "handoff": false}'])
    const { testApp } = await setup(model, 'ai_live')
    const chat = await startChat(testApp)
    await chat.say('When are you open?')
    await vi.waitFor(async () =>
      expect((await chat.said()).map((m) => [m.direction, m.body])).toEqual([
        ['in', 'When are you open?'],
        ['out', 'We are open 9 to 5 on weekdays.'],
      ]),
    )
    const prompt = model.requests[0]!.messages.map((m) => m.content).join('\n')
    expect(prompt).toContain('Shipping takes a week.')
    expect(prompt).toContain('Visitor: When are you open?')
  })

  it('hands off when the visitor asks for a person, without asking the model, and then stays out', async () => {
    const model = provider(['{"reply": "Sure!", "handoff": false}'])
    const { testApp } = await setup(model, 'ai_live')
    const chat = await startChat(testApp)
    await chat.say('Can I talk to a person please?')
    await vi.waitFor(async () => expect((await chat.said()).at(-1)?.body).toBe(HANDOFF_TEXT))
    expect(model.requests).toHaveLength(0)
    const [row] = await testApp.db.select().from(webChats)
    expect(row?.aiPaused).toBe(true)
    await chat.say('Hello?')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await chat.said()).filter((m) => m.direction === 'out')).toHaveLength(1)
  })

  it('hands off when the model is not sure, and after too many turns', async () => {
    const unsure = provider(['{"reply": "", "handoff": true}'])
    const first = await setup(unsure, 'ai_live')
    const chat = await startChat(first.testApp)
    await chat.say('Can you give me a discount?')
    await vi.waitFor(async () => expect((await chat.said()).at(-1)?.body).toBe(HANDOFF_TEXT))

    const chatty = provider(['{"reply": "Happy to help.", "handoff": false}'])
    const second = await setup(chatty, 'ai_live')
    const long = await startChat(second.testApp)
    for (let turn = 1; turn <= AI_MAX_TURNS; turn += 1) {
      await long.say(`Question ${turn}`)
      await vi.waitFor(async () => expect((await long.said()).filter((m) => m.direction === 'out')).toHaveLength(turn))
    }
    await long.say('One more')
    await vi.waitFor(async () => expect((await long.said()).at(-1)?.body).toBe(HANDOFF_TEXT))
    expect(chatty.requests).toHaveLength(AI_MAX_TURNS)
  })

  it('stays out of a chat a person answered, and of every chat unless the policy is ai_live', async () => {
    const model = provider(['{"reply": "AI here.", "handoff": false}'])
    const { testApp, admin } = await setup(model, 'ai_live')
    const chat = await startChat(testApp)
    await chat.say('Hi')
    await vi.waitFor(async () => expect((await chat.said()).at(-1)?.body).toBe('AI here.'))
    const [row] = await testApp.db.select().from(webChats)
    const reply = await testApp.app.request(`/api/v1/chats/${row!.id}/messages`, {
      method: 'POST',
      headers: { authorization: admin, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'A person here.' }),
    })
    expect(reply.status).toBe(201)
    await chat.say('Thanks')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await chat.said()).at(-1)?.body).toBe('Thanks')
    expect(model.requests).toHaveLength(1)

    await patch(testApp, admin, '/settings/chat', { answerPolicy: 'people' })
    const quiet = await startChat(testApp)
    await quiet.say('Anyone?')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(model.requests).toHaveLength(1)
  })

  it('answers a burst of messages once, with all of it read', async () => {
    const requests: ModelRequest[] = []
    const waiting: (() => void)[] = []
    const model: ModelProvider = {
      model: 'slow-model',
      complete: async (request) => {
        requests.push(request)
        const turn = requests.length
        if (turn === 1) await new Promise<void>((resolve) => waiting.push(resolve))
        return { ok: true, text: `{"reply": "Answer ${turn}", "handoff": false}`, inputTokens: 1, outputTokens: 1 }
      },
    }
    const { testApp } = await setup(model, 'ai_live')
    const chat = await startChat(testApp)
    await chat.say('Hi')
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    await chat.say('Do you ship to Canada?')
    waiting[0]!()
    await vi.waitFor(async () => expect((await chat.said()).at(-1)?.body).toBe('Answer 2'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await chat.said()).filter((m) => m.direction === 'out').map((m) => m.body)).toEqual(['Answer 2'])
  })

  it('suggests a reply at the desk without sending it', async () => {
    const model = provider(['{"reply": "Shipping takes a week.", "handoff": false}'])
    const { testApp, admin } = await setup(model, 'ai_draft')
    const chat = await startChat(testApp)
    await chat.say('How long is shipping?')
    expect(model.requests).toHaveLength(0)
    const [row] = await testApp.db.select().from(webChats)
    const suggested = await testApp.app.request(`/api/v1/chats/${row!.id}/suggest`, {
      method: 'POST',
      headers: { authorization: admin },
    })
    expect(await suggested.json()).toEqual({ text: 'Shipping takes a week.' })
    expect((await chat.said()).filter((m) => m.direction === 'out')).toEqual([])
  })

  it('says nothing, the hand-off line included, once AI is off or locked off', async () => {
    const model = provider(['{"reply": "AI here.", "handoff": false}'])
    const off = await setup(model, 'ai_live')
    expect((await patch(off.testApp, off.admin, '/settings/ai', { enabled: false })).status).toBe(200)

    const locked = await createTestApp({ modelProvider: model, aiLocked: true })
    const admin = await setupAdmin(locked)
    await writeAiSettings(locked.tenant, {
      enabled: true,
      baseUrl: 'https://models.example.com/v1',
      model: 'm',
      apiKey: '',
      dailyLimit: 500,
    })
    expect(
      (await patch(locked, admin, '/settings/chat', { enabled: true, origins: [SITE], answerPolicy: 'ai_live' })).status,
    ).toBe(200)

    for (const testApp of [off.testApp, locked]) {
      const chat = await startChat(testApp)
      await chat.say('When are you open?')
      await chat.say('Can I talk to a person please?')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect((await chat.said()).filter((m) => m.direction === 'out')).toEqual([])
      const [row] = await testApp.db.select().from(webChats)
      expect(row?.aiPaused).toBe(false)
    }
    expect(model.requests).toHaveLength(0)

    const [row] = await locked.db.select().from(webChats)
    const suggested = await locked.app.request(`/api/v1/chats/${row!.id}/suggest`, {
      method: 'POST',
      headers: { authorization: admin },
    })
    expect(suggested.status).toBe(409)
    expect(await suggested.json()).toEqual({ error: 'ai_locked' })
  })

  it('keeps the answer policy and notes in the chat settings', async () => {
    const { testApp, admin } = await setup(provider(['{}']), 'ai_draft')
    const read = (await (
      await testApp.app.request('/api/v1/settings/chat', { headers: { authorization: admin } })
    ).json()) as { chat: { answerPolicy: string; aiNotes: string } }
    expect(read.chat).toMatchObject({
      answerPolicy: 'ai_draft',
      aiNotes: 'We are open 9 to 5 on weekdays. Shipping takes a week.',
    })
    expect((await patch(testApp, admin, '/settings/chat', { answerPolicy: 'robots' })).status).toBe(400)
    expect((await patch(testApp, admin, '/settings/chat', { aiNotes: 'x'.repeat(4001) })).status).toBe(400)
  })
})
