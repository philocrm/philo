import { Script } from 'node:vm'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { leadEvents, leadMessages, leads, siteVisitors, webChatMessages, webChats } from '../src/db/schema.ts'
import { attachChat, chatMessages, pruneAnonymousChats, staffSays, visitorSays } from '../src/chat/service.ts'
import { DEFAULT_ATTACHMENT_QUOTA } from '../src/leads/attachments.ts'
import { createLead } from '../src/leads/service.ts'
import { cleanupTestApps, createTestApp, settle, setupAdmin, type TestApp } from './support/app.ts'

// Web chat — ADR-0038, roadmap 17.1.

afterEach(async () => {
  await cleanupTestApps()
})

const SITE = 'https://www.example.com'
const OTHER = 'https://other.example.com'

interface ChatView {
  token?: string
  chat: { greeting: string; askContact: string; attached: boolean; status: string }
  messages: { id: string; direction: 'in' | 'out'; body: string }[]
}

async function turnOn(testApp: TestApp, admin: string, patch: Record<string, unknown> = {}) {
  const response = await testApp.app.request('/api/v1/settings/chat', {
    method: 'PATCH',
    headers: { authorization: admin, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, origins: [SITE, OTHER], greeting: 'Hi! How can we help?', ...patch }),
  })
  expect(response.status).toBe(200)
}

function visitor(testApp: TestApp, token?: string, origin = SITE) {
  const headers = (extra: Record<string, string> = {}) => ({
    origin,
    'content-type': 'application/json',
    ...(token === undefined ? {} : { 'x-philo-chat': token }),
    ...extra,
  })
  return {
    start: (body: Record<string, unknown> = {}) =>
      testApp.app.request('/api/chat', { method: 'POST', headers: headers(), body: JSON.stringify(body) }),
    read: () => testApp.app.request('/api/chat', { headers: headers() }),
    say: (text: string) =>
      testApp.app.request('/api/chat/messages', { method: 'POST', headers: headers(), body: JSON.stringify({ text }) }),
    contact: (body: Record<string, unknown>) =>
      testApp.app.request('/api/chat/contact', { method: 'POST', headers: headers(), body: JSON.stringify(body) }),
  }
}

async function started(testApp: TestApp, body: Record<string, unknown> = {}): Promise<string> {
  const response = await visitor(testApp).start(body)
  expect(response.status).toBe(201)
  const view = (await response.json()) as ChatView
  expect(view.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
  return view.token!
}

function staff(testApp: TestApp, admin: string) {
  return {
    list: async () =>
      (
        (await (await testApp.app.request('/api/v1/chats', { headers: { authorization: admin } })).json()) as {
          chats: { id: number; leadId: number | null; origin: string }[]
        }
      ).chats,
    reply: (id: number, text: string) =>
      testApp.app.request(`/api/v1/chats/${id}/messages`, {
        method: 'POST',
        headers: { authorization: admin, 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      }),
  }
}

describe('chat settings', () => {
  it('keeps the sites and greeting, refuses bad values, and gives the tag to paste', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin, { askContact: 'before' })
    const read = (await (
      await testApp.app.request('/api/v1/settings/chat', { headers: { authorization: admin } })
    ).json()) as { chat: Record<string, unknown> }
    expect(read.chat).toEqual({
      enabled: true,
      origins: [SITE, OTHER],
      greeting: 'Hi! How can we help?',
      askContact: 'before',
      retentionDays: 7,
      answerPolicy: 'people',
      aiNotes: '',
      scriptTag: '<script src="http://localhost:3000/chat.js" async></script>',
    })
    for (const patch of [
      { origins: ['not a url'] },
      { askContact: 'always' },
      { retentionDays: 0 },
      { enabled: 'yes' },
    ]) {
      const response = await testApp.app.request('/api/v1/settings/chat', {
        method: 'PATCH',
        headers: { authorization: admin, 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      expect(response.status).toBe(400)
    }
  })

  it('serves the widget script to any site', async () => {
    const testApp = await createTestApp()
    const response = await testApp.app.request('/chat.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/javascript')
    expect(await response.text()).toContain('x-philo-chat')
  })

  it('carries the greeting and when to ask for contact details, and stays valid script', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin, { askContact: 'before', greeting: "Save $' now </script>" })
    const script = await (await testApp.app.request('/chat.js')).text()
    expect(script).toContain(`"greeting":"Save $' now \\u003c/script>","askContact":"before"`)
    expect(script).not.toContain('</script>')
    expect(() => new Script(script)).not.toThrow()
  })
})

describe('the public chat routes', () => {
  it('answer only listed sites, and only while chat is on', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    expect((await visitor(testApp).start()).status).toBe(403)
    await turnOn(testApp, admin)
    expect((await visitor(testApp, undefined, 'https://evil.example.net').start()).status).toBe(403)
    const preflight = await testApp.app.request('/api/chat/messages', { method: 'OPTIONS', headers: { origin: SITE } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-philo-chat')
    await turnOn(testApp, admin, { enabled: false })
    expect((await visitor(testApp).start()).status).toBe(403)
  })

  it('keeps a chat to its token and the site it started on', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const token = await started(testApp)
    expect((await visitor(testApp, token).say('hello')).status).toBe(201)
    expect((await visitor(testApp, token, OTHER).read()).status).toBe(404)
    expect((await visitor(testApp, 'x'.repeat(32)).read()).status).toBe(404)
    expect((await visitor(testApp).read()).status).toBe(404)
    expect((await visitor(testApp, token).say('   ')).status).toBe(400)
    expect((await visitor(testApp, token).say('y'.repeat(4001))).status).toBe(400)
  })
})

describe('a conversation', () => {
  it('runs anonymous, then moves onto a new lead when the visitor leaves contact details', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const token = await started(testApp)
    const chat = visitor(testApp, token)
    expect((await chat.say('Do you ship to Canada?')).status).toBe(201)

    const [listed] = await staff(testApp, admin).list()
    expect(listed).toMatchObject({ leadId: null, origin: SITE })
    expect((await staff(testApp, admin).reply(listed!.id, 'We do!')).status).toBe(201)

    let view = (await (await chat.read()).json()) as ChatView
    expect(view.chat).toMatchObject({ attached: false, greeting: 'Hi! How can we help?' })
    expect(view.messages.map((m) => [m.direction, m.body])).toEqual([
      ['in', 'Do you ship to Canada?'],
      ['out', 'We do!'],
    ])

    expect((await chat.contact({ name: 'Robin' })).status).toBe(400)
    const contact = await chat.contact({ name: 'Robin', email: 'robin@example.com' })
    expect(contact.status).toBe(200)
    expect(((await contact.json()) as ChatView).chat.attached).toBe(true)
    expect((await chat.contact({ name: 'Again', email: 'again@example.com' })).status).toBe(409)

    const [lead] = await testApp.db.select().from(leads)
    expect(lead).toMatchObject({ name: 'Robin', email: 'robin@example.com', source: 'Web chat' })
    expect(await testApp.db.select().from(webChatMessages)).toEqual([])
    const filed = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, lead!.id))
    expect(filed.map((m) => [m.channel, m.direction, m.bodyText])).toEqual([
      ['webchat', 'in', 'Do you ship to Canada?'],
      ['webchat', 'out', 'We do!'],
    ])
    const events = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, lead!.id))
    expect(events.map((e) => e.type)).toContain('chat_started')

    // Once attached, the visitor's words are the lead's messages, and replies go through the lead's queue.
    expect((await chat.say('Great, how long does it take?')).status).toBe(201)
    expect((await staff(testApp, admin).reply(listed!.id, 'About a week.')).status).toBe(201)
    await settle(testApp.db)
    view = (await (await chat.read()).json()) as ChatView
    expect(view.messages.map((m) => m.body)).toEqual([
      'Do you ship to Canada?',
      'We do!',
      'Great, how long does it take?',
      'About a week.',
    ])
  })

  it('attaches at once when the visitor is already a known lead', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const created = await createLead(testApp.tenant, { name: 'Known', email: 'known@example.com' }, 'system')
    if (!created.ok) throw new Error(created.error)
    const lead = created.value
    const visitorId = 'AbCdEfGhIjKlMnOpQrStUv'
    await testApp.db.insert(siteVisitors).values({ visitorId, leadId: lead.id })
    const token = await started(testApp, { visitorId })
    const view = (await (await visitor(testApp, token).read()).json()) as ChatView
    expect(view.chat.attached).toBe(true)
    const [chat] = await testApp.db.select().from(webChats)
    expect(chat?.leadId).toBe(lead!.id)
  })

  it('files one lead when contact details arrive twice at once', async () => {
    const testApp = await createTestApp()
    await turnOn(testApp, await setupAdmin(testApp))
    const chat = visitor(testApp, await started(testApp))
    await chat.say('hello')
    const details = { name: 'Robin', email: 'robin@example.com' }
    const answers = await Promise.all([chat.contact(details), chat.contact(details)])
    expect(answers.map((response) => response.status).toSorted()).toEqual([200, 409])
    expect(await testApp.db.select().from(leads)).toHaveLength(1)
  })

  it('keeps words that arrive just after the chat joined a lead', async () => {
    const testApp = await createTestApp()
    await turnOn(testApp, await setupAdmin(testApp))
    await visitor(testApp, await started(testApp)).say('first')
    const created = await createLead(testApp.tenant, { name: 'Known', email: 'known@example.com' }, 'system')
    if (!created.ok) throw new Error(created.error)
    // The row as a request read it before the chat joined the lead.
    const [stale] = await testApp.db.select().from(webChats)
    const joined = await attachChat(testApp.tenant, stale!, created.value.id, new Date())
    expect(joined.leadId).toBe(created.value.id)

    expect((await visitorSays(testApp.tenant, stale!, 'second', DEFAULT_ATTACHMENT_QUOTA, new Date())).ok).toBe(true)
    expect(await staffSays(testApp.tenant, stale!, 'too late', 'user:1', new Date())).toEqual({
      ok: false,
      error: 'attached',
    })
    expect(await testApp.db.select().from(webChatMessages)).toEqual([])
    const filed = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, created.value.id))
    expect(filed.map((m) => m.bodyText)).toEqual(['first', 'second'])
  })

  it('reads the newest messages of a long chat, oldest first', async () => {
    const testApp = await createTestApp()
    await turnOn(testApp, await setupAdmin(testApp))
    await started(testApp)
    const [chat] = await testApp.db.select().from(webChats)
    for (let n = 1; n <= 5; n += 1) {
      await visitorSays(testApp.tenant, chat!, `line ${n}`, DEFAULT_ATTACHMENT_QUOTA, new Date(Date.now() + n))
    }
    expect((await chatMessages(testApp.db, chat!, 3)).map((m) => m.body)).toEqual(['line 3', 'line 4', 'line 5'])
  })

  it('opens a closed chat again when the visitor writes', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const chat = visitor(testApp, await started(testApp))
    await chat.say('hello')
    const [listed] = await staff(testApp, admin).list()
    await testApp.app.request(`/api/v1/chats/${listed!.id}/close`, {
      method: 'POST',
      headers: { authorization: admin },
    })
    expect(((await (await chat.read()).json()) as ChatView).chat.status).toBe('closed')
    await chat.say('one more thing')
    expect(((await (await chat.read()).json()) as ChatView).chat.status).toBe('open')
  })

  it('deletes anonymous chats past the retention period, and keeps attached ones', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin, { retentionDays: 1 })
    await visitor(testApp, await started(testApp)).say('anyone there?')
    const kept = visitor(testApp, await started(testApp))
    await kept.say('hello')
    await kept.contact({ name: 'Sam', phone: '+1 555 0100' })
    expect(await pruneAnonymousChats(testApp.tenant, new Date(Date.now() + 2 * 24 * 60 * 60_000))).toBe(1)
    const left = await testApp.db.select().from(webChats)
    expect(left).toHaveLength(1)
    expect(left[0]?.leadId).not.toBeNull()
    expect(await testApp.db.select().from(webChatMessages)).toEqual([])
  })
})
