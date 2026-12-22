import { afterEach, describe, expect, it } from 'vitest'
import { DeskHub } from '../src/desk/hub.ts'
import { CLAIM_LAPSE_MS, listDesk } from '../src/desk/service.ts'
import { leadMessages } from '../src/db/schema.ts'
import { createLead } from '../src/leads/service.ts'
import { cleanupTestApps, createPerson, createTestApp, operatorAuth, setupAdmin, type TestApp } from './support/app.ts'

// The desk — ADR-0038, roadmap 17.2.

afterEach(async () => {
  await cleanupTestApps()
})

const SITE = 'https://www.example.com'

async function chatOn(testApp: TestApp, admin: string) {
  const response = await testApp.app.request('/api/v1/settings/chat', {
    method: 'PATCH',
    headers: { authorization: admin, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, origins: [SITE] }),
  })
  expect(response.status).toBe(200)
}

async function visitorWrites(testApp: TestApp, text: string): Promise<string> {
  const started = await testApp.app.request('/api/chat', {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json' },
    body: '{}',
  })
  const { token } = (await started.json()) as { token: string }
  const said = await testApp.app.request('/api/chat/messages', {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'application/json', 'x-philo-chat': token },
    body: JSON.stringify({ text }),
  })
  expect(said.status).toBe(201)
  return token
}

async function leadWithReply(testApp: TestApp, name: string, text: string): Promise<number> {
  const created = await createLead(testApp.tenant, { name, email: `${name.toLowerCase()}@example.com` }, 'system')
  if (!created.ok) throw new Error(created.error)
  await testApp.db.insert(leadMessages).values({
    leadId: created.value.id,
    direction: 'in',
    status: 'received',
    kind: 'reply',
    channel: 'email',
    fromAddr: `${name.toLowerCase()}@example.com`,
    toAddr: 'hello@example.com',
    subject: 'Re: hello',
    bodyText: text,
    messageId: `<${name}@example.com>`,
    auto: false,
    flags: '[]',
    actor: 'system',
    createdAt: new Date(),
  })
  return created.value.id
}

function call(testApp: TestApp, authorization: string, method: string, path: string, body?: unknown) {
  return testApp.app.request(`/api/v1${path}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

interface Desk {
  items: {
    key: string
    kind: string
    name: string | null
    waiting: boolean
    preview: string
    claim: { name: string } | null
  }[]
}

describe('the desk', () => {
  it('lists waiting leads and open chats, and shows who claimed what', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const person = await operatorAuth(testApp, await createPerson(testApp, { name: 'Pat' }))
    await chatOn(testApp, admin)
    const leadId = await leadWithReply(testApp, 'Avery', 'Is the price negotiable?')
    await visitorWrites(testApp, 'Hello, anyone around?')

    let desk = (await (await call(testApp, person, 'GET', '/desk')).json()) as Desk
    expect(desk.items.map((item) => [item.kind, item.name, item.waiting, item.preview])).toEqual([
      ['chat', null, true, 'Hello, anyone around?'],
      ['lead', 'Avery', true, 'Is the price negotiable?'],
    ])

    const chatKey = desk.items[0]!.key
    const chatId = Number(chatKey.split(':')[1])
    expect((await call(testApp, person, 'POST', `/desk/chat/${chatId}/claim`)).status).toBe(200)
    expect((await call(testApp, person, 'POST', `/desk/lead/${leadId}/claim`)).status).toBe(200)
    expect((await call(testApp, person, 'POST', '/desk/lead/9999/claim')).status).toBe(404)
    desk = (await (await call(testApp, admin, 'GET', '/desk')).json()) as Desk
    expect(desk.items.map((item) => item.claim?.name)).toEqual(['Pat', 'Pat'])

    // Answering keeps the claim alive; a claim with no answer lapses.
    expect((await call(testApp, person, 'POST', `/chats/${chatId}/messages`, { text: 'Hi, I am here.' })).status).toBe(
      201,
    )
    const later = await listDesk(testApp.tenant, new Date(Date.now() + CLAIM_LAPSE_MS - 1000))
    expect(later.map((item) => [item.key, item.waiting, item.claim?.name ?? null])).toEqual([
      [chatKey, false, 'Pat'],
      [`lead:${leadId}`, true, 'Pat'],
    ])
    const lapsed = await listDesk(testApp.tenant, new Date(Date.now() + CLAIM_LAPSE_MS + 60_000))
    expect(lapsed.map((item) => item.claim)).toEqual([null, null])

    // Anyone may release; closing a chat takes it off the desk with its claim.
    expect((await call(testApp, admin, 'POST', `/desk/lead/${leadId}/release`)).status).toBe(204)
    expect((await call(testApp, person, 'POST', `/chats/${chatId}/close`)).status).toBe(204)
    desk = (await (await call(testApp, person, 'GET', '/desk')).json()) as Desk
    expect(desk.items.map((item) => [item.key, item.claim])).toEqual([[`lead:${leadId}`, null]])
  })

  it('drops a lead once someone answers it', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const leadId = await leadWithReply(testApp, 'Blake', 'Can we talk Tuesday?')
    expect(((await (await call(testApp, admin, 'GET', '/desk')).json()) as Desk).items).toHaveLength(1)
    await testApp.db.insert(leadMessages).values({
      leadId,
      direction: 'out',
      status: 'sent',
      kind: 'composed',
      channel: 'email',
      fromAddr: 'hello@example.com',
      toAddr: 'blake@example.com',
      subject: 'Re: hello',
      bodyText: 'Tuesday works.',
      messageId: '<answer@example.com>',
      auto: false,
      flags: '[]',
      actor: 'user:1',
      createdAt: new Date(),
    })
    expect(((await (await call(testApp, admin, 'GET', '/desk')).json()) as Desk).items).toEqual([])
  })

  it('keeps a lead waiting while its only answer is a draft or failed', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const leadId = await leadWithReply(testApp, 'Casey', 'Any news?')
    for (const status of ['draft', 'failed'] as const) {
      await testApp.db.insert(leadMessages).values({
        leadId,
        direction: 'out',
        status,
        kind: 'composed',
        channel: 'email',
        fromAddr: 'hello@example.com',
        toAddr: 'casey@example.com',
        subject: 'Re: hello',
        bodyText: 'Soon.',
        messageId: `<${status}@example.com>`,
        auto: false,
        flags: '[]',
        actor: 'user:1',
        createdAt: new Date(),
      })
    }
    const desk = (await (await call(testApp, admin, 'GET', '/desk')).json()) as Desk
    expect(desk.items.map((item) => [item.key, item.preview])).toEqual([[`lead:${leadId}`, 'Any news?']])
  })

  it('shows a lead that waits by email beside its open chat, and one line for a lead waiting in the chat', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await chatOn(testApp, admin)
    const token = await visitorWrites(testApp, 'Hello from the site')
    const contact = await testApp.app.request('/api/chat/contact', {
      method: 'POST',
      headers: { origin: SITE, 'content-type': 'application/json', 'x-philo-chat': token },
      body: JSON.stringify({ name: 'Drew', email: 'drew@example.com' }),
    })
    expect(contact.status).toBe(200)
    const items = async () =>
      ((await (await call(testApp, admin, 'GET', '/desk')).json()) as Desk).items.map((item) => [
        item.kind,
        item.name,
        item.waiting,
        item.preview,
      ])
    expect(await items()).toEqual([['chat', 'Drew', true, 'Hello from the site']])

    const [first] = await testApp.db.select().from(leadMessages)
    const { id: _id, ...row } = first!
    await testApp.db.insert(leadMessages).values({
      ...row,
      channel: 'email',
      fromAddr: 'drew@example.com',
      toAddr: 'hello@example.com',
      bodyText: 'And by email',
      messageId: '<drew@example.com>',
      createdAt: new Date(Date.now() + 1000),
    })
    expect(await items()).toEqual([
      ['lead', 'Drew', true, 'And by email'],
      ['chat', 'Drew', true, 'Hello from the site'],
    ])
  })

  it('knows who has the desk open', () => {
    const hub = new DeskHub()
    const seen: string[][] = []
    const leavePat = hub.join({ userId: 2, name: 'Pat' }, (event) => {
      if (event.type === 'presence') seen.push(event.people.map((person) => person.name))
    })
    const leaveAlex = hub.join({ userId: 3, name: 'Alex' }, () => {})
    const leavePatAgain = hub.join({ userId: 2, name: 'Pat' }, () => {})
    leavePat()
    expect(hub.people().map((person) => person.name)).toEqual(['Alex', 'Pat'])
    leavePatAgain()
    leaveAlex()
    expect(hub.people()).toEqual([])
    expect(seen).toEqual([['Pat'], ['Alex', 'Pat'], ['Alex', 'Pat']])
  })
})

describe('saved replies', () => {
  it('are written by admins, read by everyone, and filled in for a lead', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const person = await operatorAuth(testApp, await createPerson(testApp, { name: 'Pat' }))
    const draft = { title: 'Pricing', body: 'Hi {{lead.name}}, our prices are on the website.' }
    expect((await call(testApp, person, 'POST', '/saved-replies', draft)).status).toBe(403)
    const created = await call(testApp, admin, 'POST', '/saved-replies', draft)
    expect(created.status).toBe(201)
    const { reply } = (await created.json()) as { reply: { id: number } }
    expect((await call(testApp, admin, 'POST', '/saved-replies', { title: '', body: 'x' })).status).toBe(400)
    expect((await call(testApp, admin, 'POST', '/saved-replies', { title: 'x', body: '  ' })).status).toBe(400)

    const listed = (await (await call(testApp, person, 'GET', '/saved-replies')).json()) as {
      replies: { title: string }[]
    }
    expect(listed.replies.map((one) => one.title)).toEqual(['Pricing'])

    const leadId = await leadWithReply(testApp, 'Casey', 'How much?')
    const filled = await call(testApp, person, 'POST', `/saved-replies/${reply.id}/render`, { leadId })
    expect(await filled.json()).toEqual({ text: 'Hi Casey, our prices are on the website.' })
    const anonymous = await call(testApp, person, 'POST', `/saved-replies/${reply.id}/render`, {})
    expect(await anonymous.json()).toEqual({ text: 'Hi there, our prices are on the website.' })

    expect((await call(testApp, admin, 'PATCH', `/saved-replies/${reply.id}`, { title: 'Prices' })).status).toBe(200)
    expect((await call(testApp, person, 'DELETE', `/saved-replies/${reply.id}`)).status).toBe(403)
    expect((await call(testApp, admin, 'DELETE', `/saved-replies/${reply.id}`)).status).toBe(204)
    expect((await call(testApp, admin, 'DELETE', `/saved-replies/${reply.id}`)).status).toBe(404)
  })
})
