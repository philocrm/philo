import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { channelsOf } from '../src/channels/registry.ts'
import { readGatewayBody, verifyGatewayRequest } from '../src/channels/webhook.ts'
import { leadMessages, leads } from '../src/db/schema.ts'
import { signPayload } from '../src/webhooks/deliver.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// The webhook gateway channel — ADR-0034, roadmap 13.3.

const servers: Server[] = []
afterEach(async () => {
  await cleanupTestApps()
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

interface Received {
  headers: IncomingMessage['headers']
  body: string
}

async function receiver(status = 200): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString()))
    req.on('end', () => {
      received.push({ headers: req.headers, body })
      res.writeHead(status).end()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, received }
}

describe('verifyGatewayRequest', () => {
  const config = { url: 'https://gateway.example.com/hook', secret: 's3cret', key: 'k3y' }
  const now = 1_798_000_000_000
  const ts = String(now / 1000)
  it('takes the right key, a fresh timestamp and the signature, and nothing else', () => {
    const body = '{"type":"message"}'
    const sig = signPayload('s3cret', ts, body)
    expect(verifyGatewayRequest(config, 'k3y', ts, sig, body, now)).toBe(true)
    expect(verifyGatewayRequest(config, 'nope', ts, sig, body, now)).toBe(false)
    expect(verifyGatewayRequest(config, 'k3y', ts, sig, `${body} `, now)).toBe(false)
    expect(
      verifyGatewayRequest(
        config,
        'k3y',
        String(now / 1000 - 301),
        signPayload('s3cret', String(now / 1000 - 301), body),
        body,
        now,
      ),
    ).toBe(false)
    expect(verifyGatewayRequest({ ...config, url: '' }, 'k3y', ts, sig, body, now)).toBe(false)
  })

  it('reads a message and an opt-out, and refuses anything else', () => {
    expect(readGatewayBody({ type: 'message', from: '+15550100', text: 'hi', id: 'g1' })).toMatchObject({
      kind: 'message',
      from: '+15550100',
      externalId: 'g1',
    })
    expect(readGatewayBody({ type: 'opt_out', from: '+15550100' })).toMatchObject({ kind: 'opt_out' })
    expect(readGatewayBody({ type: 'message', from: '+15550100', text: 'hi' })).toBeUndefined()
    expect(readGatewayBody({ type: 'other', from: 'x' })).toBeUndefined()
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

describe('the gateway end to end', () => {
  it('connects, sends a signed message to an address a person set, and files a signed reply', async () => {
    const gateway = await receiver()
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const headers = { 'content-type': 'application/json', authorization: auth }

    const connect = await testApp.app.request('/api/v1/settings/gateway', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ url: gateway.url }),
    })
    const { gateway: view, secret } = (await connect.json()) as {
      gateway: { connected: boolean; inboundUrl: string }
      secret: string
    }
    expect(view.connected).toBe(true)
    expect(secret.length).toBeGreaterThan(30)
    expect(
      JSON.stringify(await (await testApp.app.request('/api/v1/settings/gateway', { headers })).json()),
    ).not.toContain(secret)
    expect(channelsOf(testApp.tenant).has('webhook')).toBe(true)

    const leadId = await newLead(testApp)
    const set = await testApp.app.request(`/api/v1/leads/${leadId}/channels/webhook/address`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ address: '+15550100' }),
    })
    expect(set.status).toBe(200)
    const sent = await testApp.app.request(`/api/v1/leads/${leadId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'webhook', body: 'See you Tuesday' }),
    })
    expect(sent.status).toBe(201)
    await vi.waitFor(() => expect(gateway.received).toHaveLength(1), { timeout: 5000 })
    const delivered = gateway.received[0]!
    expect(JSON.parse(delivered.body)).toMatchObject({ type: 'message', to: '+15550100', text: 'See you Tuesday' })
    expect(delivered.headers['x-philo-signature']).toBe(
      signPayload(secret, String(delivered.headers['x-philo-timestamp']), delivered.body),
    )

    const path = new URL(view.inboundUrl).pathname
    const reply = JSON.stringify({ type: 'message', from: '+15550100', text: 'Great', id: 'g-1' })
    const ts = String(Math.floor(Date.now() / 1000))
    const refused = await testApp.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-philo-timestamp': ts, 'x-philo-signature': 'sha256=00' },
      body: reply,
    })
    expect(refused.status).toBe(404)
    const filed = await testApp.app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-philo-timestamp': ts,
        'x-philo-signature': signPayload(secret, ts, reply),
      },
      body: reply,
    })
    expect(await filed.json()).toEqual({ status: 'filed' })
    const rows = await testApp.db
      .select()
      .from(leadMessages)
      .where(eq(leadMessages.leadId, leadId))
      .orderBy(asc(leadMessages.id))
    expect(rows.map((row) => [row.channel, row.direction, row.bodyText])).toEqual([
      ['webhook', 'out', 'See you Tuesday'],
      ['webhook', 'in', 'Great'],
    ])
  })

  it('fails a message the gateway refuses with a 4xx, at once', async () => {
    const gateway = await receiver(400)
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const headers = { 'content-type': 'application/json', authorization: auth }
    await testApp.app.request('/api/v1/settings/gateway', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ url: gateway.url }),
    })
    const leadId = await newLead(testApp)
    await testApp.app.request(`/api/v1/leads/${leadId}/channels/webhook/address`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ address: '+15550100' }),
    })
    await testApp.app.request(`/api/v1/leads/${leadId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: 'webhook', body: 'Hi' }),
    })
    await vi.waitFor(
      async () => {
        const [row] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.leadId, leadId))
        expect([row!.status, row!.lastError]).toEqual(['failed', 'The gateway answered HTTP 400.'])
      },
      { timeout: 5000 },
    )
  })

  it('will not let a person set an address on a channel the lead must start', async () => {
    const testApp = await createTestApp({
      channels: new Map([
        [
          'telegram',
          {
            id: 'telegram',
            capabilities: {
              subject: false,
              html: false,
              attachments: false,
              firstContact: 'lead_first',
              replyWindowHours: null,
              templates: false,
            },
            send: async () => ({ ok: true, externalId: null }),
          },
        ],
      ]),
    })
    const auth = await setupAdmin(testApp)
    const leadId = await newLead(testApp)
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/channels/telegram/address`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: JSON.stringify({ address: '555' }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'lead_first' })
  })
})
