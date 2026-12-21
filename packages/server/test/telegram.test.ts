import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { linkIdentity } from '../src/channels/identities.ts'
import { channelsOf } from '../src/channels/registry.ts'
import { readUpdate, telegramDriver } from '../src/channels/telegram.ts'
import { leadMessages, leads } from '../src/db/schema.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// The Telegram driver — ADR-0034, roadmap 13.2. No real Telegram: a fake Bot API.

afterEach(async () => {
  await cleanupTestApps()
})

const TOKEN = '123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ'

interface Call {
  method: string
  body: Record<string, unknown>
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

/** A Bot API that answers getMe and sendMessage, and hands out queued updates to getUpdates. */
function fakeBotApi(options: { send?: { status: number; body: unknown } } = {}) {
  const calls: Call[] = []
  const updates: unknown[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = url.slice(url.lastIndexOf('/') + 1)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ method, body })
    if (method === 'getMe') return json(200, { ok: true, result: { is_bot: true, username: 'example_jobs_bot' } })
    if (method === 'sendMessage') {
      return options.send === undefined
        ? json(200, { ok: true, result: { message_id: 77 } })
        : json(options.send.status, options.send.body)
    }
    if (method === 'getUpdates') {
      if (updates.length > 0) return json(200, { ok: true, result: updates.splice(0) })
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) resolve()
        init?.signal?.addEventListener('abort', () => resolve())
        setTimeout(resolve, 50)
      })
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return json(200, { ok: true, result: [] })
    }
    return json(404, { ok: false, description: 'Not Found' })
  }) as typeof fetch
  return { fetch: fetchImpl, calls, updates }
}

function message(updateId: number, text: string, chatId = 555, type = 'private') {
  return {
    update_id: updateId,
    message: { message_id: updateId, date: 1_798_000_000, text, chat: { id: chatId, type } },
  }
}

describe('readUpdate', () => {
  it('reads /start with a token, /stop, plain text, a block, and ignores groups', () => {
    expect(readUpdate(message(1, '/start abcdefghjk'))).toMatchObject({
      kind: 'message',
      from: '555',
      token: 'abcdefghjk',
    })
    expect(readUpdate(message(2, '/stop'))).toMatchObject({ kind: 'opt_out', from: '555' })
    expect(readUpdate(message(3, 'Tuesday works'))).toMatchObject({
      kind: 'message',
      text: 'Tuesday works',
      externalId: '555.3',
    })
    expect(readUpdate(message(4, 'hello all', -100, 'group'))).toBeUndefined()
    expect(
      readUpdate({
        update_id: 5,
        my_chat_member: {
          chat: { id: 555, type: 'private' },
          date: 1_798_000_000,
          new_chat_member: { status: 'kicked' },
        },
      }),
    ).toMatchObject({ kind: 'opt_out', from: '555' })
  })
})

describe('telegramDriver.send', () => {
  it('sends text and keeps the message id; a 403 is final, a 429 is retried', async () => {
    const ok = fakeBotApi()
    expect(
      await telegramDriver(TOKEN, { fetch: ok.fetch }).send({
        to: '555',
        subject: '',
        text: 'Hi',
        html: null,
        messageId: 1,
      }),
    ).toEqual({
      ok: true,
      externalId: '555.77',
    })
    expect(ok.calls[0]).toEqual({ method: 'sendMessage', body: { chat_id: '555', text: 'Hi' } })

    const blocked = fakeBotApi({
      send: { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } },
    })
    expect(
      await telegramDriver(TOKEN, { fetch: blocked.fetch }).send({
        to: '555',
        subject: '',
        text: 'Hi',
        html: null,
        messageId: 1,
      }),
    ).toEqual({
      ok: false,
      error: 'Telegram answered 403: Forbidden: bot was blocked by the user',
      retryable: false,
    })
    const busy = fakeBotApi({ send: { status: 429, body: { ok: false, description: 'Too Many Requests' } } })
    const answer = await telegramDriver(TOKEN, { fetch: busy.fetch }).send({
      to: '555',
      subject: '',
      text: 'Hi',
      html: null,
      messageId: 1,
    })
    expect(answer).toMatchObject({ ok: false, retryable: true })
  })
})

async function newLead(testApp: TestApp): Promise<number> {
  const res = await testApp.app.request(
    `/api/intake/${testApp.defaultFormKey}`,
    jsonPost({ name: 'Dana', email: 'dana@example.com' }),
  )
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

describe('Telegram end to end', () => {
  it('connects a bot, starts a chat from the lead link, and replies on it', async () => {
    const api = fakeBotApi()
    const testApp = await createTestApp({ channelFetch: api.fetch })
    const auth = await setupAdmin(testApp)
    const headers = { 'content-type': 'application/json', authorization: auth }
    try {
      expect(
        (
          await testApp.app.request('/api/v1/settings/telegram', {
            method: 'PATCH',
            headers,
            body: '{"botToken":"nope"}',
          })
        ).status,
      ).toBe(400)
      const connected = await testApp.app.request('/api/v1/settings/telegram', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ botToken: TOKEN }),
      })
      expect(await connected.json()).toEqual({ telegram: { connected: true, botUsername: 'example_jobs_bot' } })
      expect(channelsOf(testApp.tenant).has('telegram')).toBe(true)
      expect(
        JSON.stringify(await (await testApp.app.request('/api/v1/settings/telegram', { headers })).json()),
      ).not.toContain(TOKEN)

      const leadId = await newLead(testApp)
      const before = await testApp.app.request(`/api/v1/leads/${leadId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'telegram', body: 'Hi' }),
      })
      expect(before.status).toBe(409)
      expect(await before.json()).toEqual({ error: 'not_on_channel' })

      const linkRes = await testApp.app.request(`/api/v1/leads/${leadId}/channels/telegram/start-link`, {
        method: 'POST',
        headers,
      })
      const { link } = (await linkRes.json()) as { link: string }
      const token = /start=(\w+)$/.exec(link)![1]!
      expect(link.startsWith('https://t.me/example_jobs_bot?start=')).toBe(true)

      api.updates.push(message(10, `/start ${token}`), message(11, 'Is Tuesday OK?'))
      await vi.waitFor(
        async () => {
          const rows = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
          expect(rows.map((row) => row.bodyText)).toEqual(['(started the chat)', 'Is Tuesday OK?'])
        },
        { timeout: 5000 },
      )
      const channels = (await (await testApp.app.request(`/api/v1/leads/${leadId}/channels`, { headers })).json()) as {
        channels: { channel: string; address: string | null }[]
      }
      expect(channels.channels.map((entry) => [entry.channel, entry.address])).toEqual([['telegram', '555']])

      const reply = await testApp.app.request(`/api/v1/leads/${leadId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'telegram', body: 'Tuesday is fine.' }),
      })
      expect(reply.status).toBe(201)
      await vi.waitFor(() => expect(api.calls.some((call) => call.method === 'sendMessage')).toBe(true), {
        timeout: 5000,
      })
      expect(api.calls.find((call) => call.method === 'sendMessage')!.body).toEqual({
        chat_id: '555',
        text: 'Tuesday is fine.',
      })
    } finally {
      await channelsOf(testApp.tenant).get('telegram')?.stop?.()
    }
  })

  it('refuses a chat message to a lead who opted out', async () => {
    const api = fakeBotApi()
    const testApp = await createTestApp({ channelFetch: api.fetch })
    const auth = await setupAdmin(testApp)
    const headers = { 'content-type': 'application/json', authorization: auth }
    try {
      await testApp.app.request('/api/v1/settings/telegram', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ botToken: TOKEN }),
      })
      const leadId = await newLead(testApp)
      await linkIdentity(testApp.db, leadId, 'telegram', '555')
      api.updates.push(message(20, '/stop'))
      await vi.waitFor(
        async () => {
          const res = await testApp.app.request(`/api/v1/leads/${leadId}/messages`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ channel: 'telegram', body: 'Hi' }),
          })
          expect(await res.json()).toEqual({ error: 'opted_out' })
        },
        { timeout: 5000 },
      )
    } finally {
      await channelsOf(testApp.tenant).get('telegram')?.stop?.()
    }
  })
})
