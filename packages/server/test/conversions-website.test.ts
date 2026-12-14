import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildConversion, conversionEventId, startConversionDelivery } from '../src/conversions/dispatch.ts'
import { metaProvider, toEvent } from '../src/conversions/meta.ts'
import type { ConversionTarget } from '../src/conversions/service.ts'
import {
  captureWebsiteContext,
  MAX_EVENT_ID_LENGTH,
  parseEventId,
  sourceUrl,
  type WebsiteContext,
} from '../src/conversions/website.ts'
import { conversionWebsiteContexts, intakeForms, leads as leadRows } from '../src/db/schema.ts'
import { ChangeFeed } from '../src/events/feed.ts'
import type { LeadRecord } from '../src/leads/service.ts'
import {
  cleanupTestApps,
  createTestApp,
  defaultFormKey,
  jsonPost,
  setupAdmin,
  withServer,
  type TestApp,
} from './support/app.ts'

/*
 * Meta's first event for a website lead — ADR-0026: `Lead`, sent as
 * a website event with the pixel's event id, the page and the browser, and no
 * phone hash anywhere. Stage events stay CRM events.
 */

let logged: unknown[][] = []

beforeEach(() => {
  logged = []
  const record = (...args: unknown[]) => void logged.push(args)
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'warn').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
})

afterEach(() => {
  cleanupTestApps()
  vi.restoreAllMocks()
})

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

const TOKEN = 'EAAtoken-never-listed'
const LEAD_ID = '123456789012345'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) ExampleBrowser/1.0'
const PIXEL_EVENT_ID = 'evt-7f3a9c2e-1b4d'
const BROWSER = { 'user-agent': UA, referer: 'https://www.example.com/apply/?ref=x', origin: 'https://www.example.com' }

type Event = Record<string, unknown> & {
  event_id: string
  event_name: string
  user_data: Record<string, unknown>
}

interface Harness {
  testApp: TestApp
  calls: Array<{ body: Record<string, unknown> }>
  api: (path: string, init?: RequestInit) => Response | Promise<Response>
  stages: Array<{ id: number; name: string }>
  funnelId: number
}

async function harness(deliver = true, trustProxy = false): Promise<Harness> {
  const feed = new ChangeFeed()
  const calls: Harness['calls'] = []
  const fetch = async (_url: string, init: RequestInit) => {
    calls.push({ body: JSON.parse(init.body as string) as Record<string, unknown> })
    return new Response(JSON.stringify({ events_received: 1 }), { status: 200 })
  }
  const testApp = createTestApp({ changeFeed: feed, conversionTuning: { fetch }, trustProxy })
  if (deliver) startConversionDelivery(testApp.db, feed, { fetch, batchWindowMs: 1, retryDelaysMs: [1, 1] })
  const authorization = await setupAdmin(testApp)
  const api = (path: string, init: RequestInit = {}) =>
    testApp.app.request(`/api/v1${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), authorization },
    })
  const funnels = ((await (await api('/funnels')).json()) as { funnels: Array<{ id: number }> }).funnels
  const stages = ((await (await api('/stages')).json()) as { stages: Array<{ id: number; name: string }> }).stages
  return { testApp, calls, api, stages, funnelId: funnels[0]!.id }
}

/**
 * A Meta connection set up as the issue describes: website leads only (the
 * `web_lead` consent key), the first stage still named the retired `CRMLead`,
 * Offer and Rejected as stage events, and the default `contactFields`, which
 * list phone.
 */
async function connected(h: Harness, overrides: Record<string, unknown> = {}): Promise<number> {
  const res = await h.api(
    `/funnels/${h.funnelId}/conversions`,
    jsonPost({
      provider: 'meta',
      config: { datasetId: '987654321' },
      secret: { accessToken: TOKEN },
      stageEvents: [
        { stageId: h.stages[0]!.id, eventName: 'CRMLead' },
        { stageId: h.stages[1]!.id, eventName: 'Offer' },
        { stageId: h.stages[2]!.id, eventName: 'Rejected' },
      ],
      clickIdKeys: { lead_id: 'meta_lead_id', fbc: 'fbc' },
      requirePlatformId: false,
      consentKey: 'web_lead',
      ...overrides,
    }),
  )
  expect(res.status).toBe(201)
  const { connection } = (await res.json()) as { connection: { id: number; contactFields: string[] } }
  expect(connection.contactFields).toContain('phone')
  const on = await h.api(`/funnels/${h.funnelId}/conversions/${connection.id}`, { ...jsonPost({ enabled: true }), method: 'PATCH' })
  expect(on.status).toBe(200)
  return connection.id
}

async function submit(h: Harness, payload: Record<string, unknown>, headers: Record<string, string> = BROWSER): Promise<number> {
  const res = await h.testApp.app.request(`/api/intake/${defaultFormKey(h.testApp)}`, jsonPost(payload, headers))
  expect(res.status).toBe(201)
  const leads = (await (await h.api('/leads?limit=1')).json()) as { leads: Array<{ id: number }> }
  return leads.leads[0]!.id
}

const move = (h: Harness, leadId: number, stageIndex: number) =>
  h.api(`/leads/${leadId}/stage`, jsonPost({ stageId: h.stages[stageIndex]!.id }))

const events = (h: Harness) => h.calls.flatMap((call) => call.body['data'] as Event[])

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

const contexts = (h: Harness) => h.testApp.db.select().from(conversionWebsiteContexts).all()

const WEBSITE_LEAD = { email: ' Jo@Example.com ', phone: '+1 650 555 1212', web_lead: 'true' }

describe('the initial event of a consented website lead', () => {
  it('is Lead, sent as a website event with the page and the browser, and no phone hash', async () => {
    const h = await harness()
    await connected(h)
    await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID, page_url: 'https://www.example.com/drive/apply?utm_source=fb&email=jo#top' })
    await settle(() => events(h).length > 0)
    const [event] = events(h)
    expect(event).toEqual({
      event_name: 'Lead',
      event_time: expect.any(Number),
      event_id: PIXEL_EVENT_ID,
      action_source: 'website',
      // Scheme, host and path only: the query and fragment can carry personal data.
      event_source_url: 'https://www.example.com/drive/apply',
      user_data: {
        external_id: [expect.stringMatching(/^[0-9a-f]{64}$/)],
        em: [sha256('jo@example.com')],
        client_user_agent: UA,
      },
    })
    // The CRM marker belongs to stage events, not to the website Lead.
    expect(event).not.toHaveProperty('custom_data')
    expect(h.calls[0]!.body['test_event_code']).toBeUndefined()
  })

  it('answers and sends the retired CRMLead mapping as Lead, and never sends CRMLead', async () => {
    const h = await harness()
    await connected(h)
    const listed = (await (await h.api(`/funnels/${h.funnelId}/conversions`)).json()) as {
      connections: Array<{ stageEvents: Array<{ stageId: number; eventName: string }> }>
    }
    expect(listed.connections[0]!.stageEvents.map((entry) => entry.eventName)).toEqual(['Lead', 'Offer', 'Rejected'])
    const leadId = await submit(h, WEBSITE_LEAD)
    await settle(() => events(h).length > 0)
    // Back into the first stage: already reported as Lead, so nothing more.
    await move(h, leadId, 3)
    await move(h, leadId, 0)
    await pause()
    expect(events(h).map((event) => event.event_name)).toEqual(['Lead'])
  })

  it('takes Lead as the mapping name too, and saving writes Lead over CRMLead', async () => {
    const h = await harness()
    const id = await connected(h, { stageEvents: [{ stageId: h.stages[0]!.id, eventName: 'Lead' }] })
    const res = await h.api(`/funnels/${h.funnelId}/conversions/${id}`, {
      ...jsonPost({ stageEvents: [{ stageId: h.stages[0]!.id, eventName: 'CRMLead' }] }),
      method: 'PATCH',
    })
    expect(((await res.json()) as { connection: { stageEvents: unknown } }).connection.stageEvents).toEqual([
      { stageId: h.stages[0]!.id, eventName: 'Lead' },
    ])
  })

  it('falls back to the stable event id when the form sends none, and intake still succeeds', async () => {
    const h = await harness()
    const connectionId = await connected(h)
    const leadId = await submit(h, WEBSITE_LEAD)
    await settle(() => events(h).length > 0)
    const [event] = events(h)
    expect(event!.event_id).toBe(conversionEventId(connectionId, leadId, 'Lead'))
    expect(event!['action_source']).toBe('website')
  })

  it('treats an invalid event id as missing', async () => {
    const h = await harness()
    const connectionId = await connected(h)
    const leadId = await submit(h, { ...WEBSITE_LEAD, event_id: 'evt\nforged' })
    await settle(() => events(h).length > 0)
    expect(events(h)[0]!.event_id).toBe(conversionEventId(connectionId, leadId, 'Lead'))
  })

  it('takes the page from the Referer, then the Origin, then the form, when no page_url is sent', async () => {
    const h = await harness()
    await connected(h)
    await submit(h, { ...WEBSITE_LEAD, email: 'a@example.com' }, BROWSER)
    await submit(h, { ...WEBSITE_LEAD, email: 'b@example.com' }, { 'user-agent': UA, origin: 'https://www.example.com' })
    h.testApp.db
      .update(intakeForms)
      .set({ allowedOrigins: JSON.stringify(['*', 'https://careers.example.com']) })
      .where(eq(intakeForms.formKey, defaultFormKey(h.testApp)))
      .run()
    await submit(h, { ...WEBSITE_LEAD, email: 'c@example.com' }, { 'user-agent': UA })
    await settle(() => events(h).length === 3)
    const pages = Object.fromEntries(
      events(h).map((event) => [(event.user_data['em'] as string[])[0], event['event_source_url']]),
    )
    expect(pages).toEqual({
      [sha256('a@example.com')]: 'https://www.example.com/apply/',
      [sha256('b@example.com')]: 'https://www.example.com/',
      [sha256('c@example.com')]: 'https://careers.example.com/',
    })
  })

  it('goes as a CRM event, still named Lead and still deduplicated, when there is no user agent', async () => {
    const h = await harness()
    await connected(h)
    await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID, page_url: 'https://www.example.com/apply' }, {})
    await settle(() => events(h).length > 0)
    const [event] = events(h)
    expect(event).toMatchObject({
      event_name: 'Lead',
      event_id: PIXEL_EVENT_ID,
      action_source: 'system_generated',
      custom_data: { event_source: 'crm', lead_event_source: 'Philo' },
    })
    expect(event).not.toHaveProperty('event_source_url')
    expect(event!.user_data).not.toHaveProperty('client_user_agent')
    expect(event!.user_data).not.toHaveProperty('ph')
  })

  it('goes as a CRM event for a lead that did not come through a form', async () => {
    const h = await harness()
    const connectionId = await connected(h)
    const res = await h.api('/leads', jsonPost({ email: 'typed-in@example.com', fields: { web_lead: 'true' } }))
    expect(res.status).toBe(201)
    const { lead } = (await res.json()) as { lead: { id: number } }
    await settle(() => events(h).length > 0)
    expect(events(h)[0]).toMatchObject({
      event_name: 'Lead',
      event_id: conversionEventId(connectionId, lead.id, 'Lead'),
      action_source: 'system_generated',
    })
  })
})

describe('the client address', () => {
  /** Through a real socket, as a reverse proxy on loopback would post it. */
  async function viaProxy(h: Harness) {
    await withServer(h.testApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/intake/${defaultFormKey(h.testApp)}`, {
        ...jsonPost(WEBSITE_LEAD, { ...BROWSER, 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }),
      })
      expect(res.status).toBe(201)
    })
    await settle(() => events(h).length > 0)
    return events(h)[0]!.user_data
  }

  it('is sent when known, by the same proxy rule intake rate-limits with', async () => {
    const h = await harness(true, true)
    await connected(h)
    expect((await viaProxy(h))['client_ip_address']).toBe('203.0.113.9')
  })

  it('is left out when the proxy is not trusted, rather than the address of the proxy', async () => {
    const h = await harness(true, false)
    await connected(h)
    const userData = await viaProxy(h)
    expect(userData).not.toHaveProperty('client_ip_address')
    expect(userData['client_user_agent']).toBe(UA)
  })
})

describe('stage events', () => {
  it('Offer and Rejected stay CRM events with the stable event id, and no website or phone data', async () => {
    const h = await harness()
    const connectionId = await connected(h)
    const leadId = await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID })
    await settle(() => events(h).length > 0)
    await move(h, leadId, 1)
    await settle(() => events(h).length > 1)
    await move(h, leadId, 2)
    await settle(() => events(h).length > 2)
    const [, offer, rejected] = events(h)
    for (const [event, name] of [
      [offer, 'Offer'],
      [rejected, 'Rejected'],
    ] as const) {
      expect(event).toEqual({
        event_name: name,
        event_time: expect.any(Number),
        event_id: conversionEventId(connectionId, leadId, name),
        action_source: 'system_generated',
        user_data: { external_id: [expect.any(String)], em: [sha256('jo@example.com')] },
        custom_data: { event_source: 'crm', lead_event_source: 'Philo' },
      })
    }
  })
})

describe('what is not sent', () => {
  it('sends nothing for a lead without web_lead=true, a Lead Ads lead included', async () => {
    const h = await harness()
    await connected(h)
    await submit(h, { email: 'no-answer@example.com' })
    await submit(h, { email: 'said-no@example.com', web_lead: 'false' })
    // A Meta Lead Ads lead relayed into intake carries Meta's lead id, not the website's answer.
    await submit(h, { email: 'lead-ad@example.com', phone: '+1 650 555 0000', meta_lead_id: LEAD_ID })
    await pause(60)
    expect(h.calls).toHaveLength(0)
    // Nor is anything kept about their browsers once their first event is worked out.
    expect(contexts(h)).toEqual([])
  })

  it('sends nothing for a website lead on the opt-out list', async () => {
    const h = await harness()
    await connected(h)
    expect((await h.api('/conversions/suppressions', jsonPost({ email: 'jo@example.com' }))).status).toBe(201)
    await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID })
    await pause(60)
    expect(h.calls).toHaveLength(0)
  })

  it('never logs the user agent, the page or the event id', async () => {
    const h = await harness()
    await connected(h)
    const leadId = await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID, page_url: 'https://www.example.com/x' })
    await settle(() => events(h).length > 0)
    await h.api(`/leads/${leadId}`, { method: 'DELETE' })
    const text = JSON.stringify(logged)
    for (const value of [UA, PIXEL_EVENT_ID, 'www.example.com/x']) expect(text).not.toContain(value)
  })
})

describe('what intake keeps', () => {
  it('keeps the context only until the first event is worked out', async () => {
    const h = await harness()
    await connected(h)
    await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID })
    await settle(() => events(h).length > 0)
    expect(contexts(h)).toEqual([])
  })

  it('keeps nothing when no connection reports the first stage as a website event, or for spam', async () => {
    const h = await harness(false)
    await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID })
    expect(contexts(h)).toEqual([])
    await connected(h, { stageEvents: [{ stageId: h.stages[1]!.id, eventName: 'Offer' }] })
    await submit(h, { ...WEBSITE_LEAD, email: 'b@example.com' })
    expect(contexts(h)).toEqual([])
  })

  it('does not keep it for spam, and erases it with the lead', async () => {
    const h = await harness(false)
    await connected(h)
    const spam = await h.testApp.app.request(
      `/api/intake/${defaultFormKey(h.testApp)}`,
      jsonPost({ ...WEBSITE_LEAD, email: 'bot@example.com', _hp: 'filled' }, BROWSER),
    )
    expect(spam.status).toBe(201)
    expect(contexts(h)).toEqual([])
    const leadId = await submit(h, { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID, page_url: 'https://www.example.com/apply?x=1' })
    expect(contexts(h)).toEqual([
      {
        leadId,
        eventId: PIXEL_EVENT_ID,
        eventSourceUrl: 'https://www.example.com/apply',
        clientUserAgent: UA,
        // `app.request` has no socket, so there is no address to keep.
        clientIpAddress: null,
        createdAt: expect.any(Date),
      },
    ])
    // Never in the lead's API answer.
    expect(JSON.stringify(await (await h.api(`/leads/${leadId}`)).json())).not.toContain(UA)
    expect((await h.api(`/leads/${leadId}`, { method: 'DELETE' })).status).toBe(204)
    expect(contexts(h)).toEqual([])
  })

  /** The lead as stored and as the API answers it, with neither tracking key nor its value anywhere. */
  async function expectNoTrackingKeys(h: Harness, leadId: number, fields: Record<string, unknown>) {
    const [row] = h.testApp.db.select().from(leadRows).where(eq(leadRows.id, leadId)).all()
    expect(JSON.parse(row!.fields)).toEqual(fields)
    const stored = JSON.stringify([row!.fields, row!.fieldValues, row!.fieldIssues, row!.attribution])
    const answer = JSON.stringify(await (await h.api(`/leads/${leadId}`)).json())
    for (const text of [stored, answer]) {
      for (const value of ['event_id', 'page_url', PIXEL_EVENT_ID, 'www.example.com/drive']) expect(text).not.toContain(value)
    }
    const found = (await (await h.api(`/leads?search=${encodeURIComponent(PIXEL_EVENT_ID)}`)).json()) as { leads: unknown[] }
    expect(found.leads).toEqual([])
  }

  const TRACKED = { ...WEBSITE_LEAD, event_id: PIXEL_EVENT_ID, page_url: 'https://www.example.com/drive/apply?x=1' }

  it('never stores event_id or page_url in the lead, though the Lead event carries them', async () => {
    const h = await harness()
    await connected(h)
    const leadId = await submit(h, TRACKED)
    await settle(() => events(h).length > 0)
    expect(events(h)[0]).toMatchObject({ event_id: PIXEL_EVENT_ID, event_source_url: 'https://www.example.com/drive/apply' })
    await expectNoTrackingKeys(h, leadId, { web_lead: 'true' })
  })

  it('never stores them when the context is not kept, spam included', async () => {
    const h = await harness(false)
    // No connection at all.
    const plain = await submit(h, { ...TRACKED, email: 'a@example.com' })
    await expectNoTrackingKeys(h, plain, { web_lead: 'true' })
    // A connection that does not report the first stage as Lead.
    await connected(h, { stageEvents: [{ stageId: h.stages[1]!.id, eventName: 'Offer' }] })
    const offerOnly = await submit(h, { ...TRACKED, email: 'b@example.com' })
    await expectNoTrackingKeys(h, offerOnly, { web_lead: 'true' })
    // An invalid event id is still not an answer.
    const invalid = await submit(h, { ...TRACKED, email: 'c@example.com', event_id: 'evt\nforged' })
    const [row] = h.testApp.db.select().from(leadRows).where(eq(leadRows.id, invalid)).all()
    expect(JSON.parse(row!.fields)).toEqual({ web_lead: 'true' })
    // Spam.
    const spam = await h.testApp.app.request(
      `/api/intake/${defaultFormKey(h.testApp)}`,
      jsonPost({ ...TRACKED, email: 'bot@example.com', _hp: 'filled' }, BROWSER),
    )
    expect(spam.status).toBe(201)
    const [spamRow] = h.testApp.db.select().from(leadRows).where(eq(leadRows.email, 'bot@example.com')).all()
    expect(JSON.parse(spamRow!.fields)).toEqual({ web_lead: 'true' })
    expect(contexts(h)).toEqual([])
  })

  it('never stores them from a form-encoded submit either', async () => {
    const h = await harness(false)
    const res = await h.testApp.app.request(`/api/intake/${defaultFormKey(h.testApp)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...BROWSER },
      body: new URLSearchParams({ email: 'form@example.com', web_lead: 'true', event_id: PIXEL_EVENT_ID, page_url: TRACKED.page_url }).toString(),
    })
    expect(res.status).toBe(201)
    const [row] = h.testApp.db.select().from(leadRows).where(eq(leadRows.email, 'form@example.com')).all()
    await expectNoTrackingKeys(h, row!.id, { web_lead: 'true' })
  })

  it('files a double submit once, though the pixel gave each its own event id', async () => {
    const h = await harness(false)
    await submit(h, { ...WEBSITE_LEAD, event_id: 'evt-1' })
    await submit(h, { ...WEBSITE_LEAD, event_id: 'evt-2' })
    const { leads } = (await (await h.api('/leads')).json()) as { leads: unknown[] }
    expect(leads).toHaveLength(1)
  })
})

const page = (request: Parameters<typeof captureWebsiteContext>[0]) => captureWebsiteContext(request).eventSourceUrl

describe('website context, unit', () => {
  it('validates the event id: a non-empty string, bounded, with no control characters', () => {
    expect(parseEventId(PIXEL_EVENT_ID)).toBe(PIXEL_EVENT_ID)
    expect(parseEventId('x'.repeat(MAX_EVENT_ID_LENGTH))).toHaveLength(MAX_EVENT_ID_LENGTH)
    for (const bad of [undefined, null, 42, ['evt'], '', '   ', 'x'.repeat(MAX_EVENT_ID_LENGTH + 1), 'a\u0000b', 'a\tb', 'a\u007fb']) {
      expect(parseEventId(bad)).toBeUndefined()
    }
  })

  it('reduces a page to scheme, host and path, and refuses what is not an http(s) URL', () => {
    expect(sourceUrl('https://user:pw@www.example.com:8443/a/b?q=1#f')).toBe('https://www.example.com:8443/a/b')
    expect(sourceUrl('https://www.example.com')).toBe('https://www.example.com/')
    for (const bad of ['null', '*', '/apply', 'javascript:alert(1)', 'ftp://example.com/', '', 42, `https://example.com/${'a'.repeat(2_100)}`]) {
      expect(sourceUrl(bad)).toBeUndefined()
    }
  })

  it('falls back page_url, Referer, Origin, then the first usable allowed origin', () => {
    const base = { allowedOrigins: ['*', 'https://site.example.com', 'https://other.example.com'], eventId: undefined }
    expect(page({ ...base, pageUrl: 'https://a.example.com/p?x', referer: 'https://b.example.com/r', origin: 'https://c.example.com' })).toBe(
      'https://a.example.com/p',
    )
    expect(page({ ...base, pageUrl: 'not a url', referer: 'https://b.example.com/r', origin: 'https://c.example.com' })).toBe(
      'https://b.example.com/r',
    )
    expect(page({ ...base, pageUrl: undefined, origin: 'https://c.example.com' })).toBe('https://c.example.com/')
    expect(page({ ...base, pageUrl: undefined, origin: 'null' })).toBe('https://site.example.com/')
    expect(page({ allowedOrigins: ['*'], eventId: undefined, pageUrl: undefined })).toBeNull()
  })

  it('keeps the user agent and a real address, and nothing that is not one', () => {
    const context = captureWebsiteContext({ eventId: 'e1', pageUrl: undefined, userAgent: ` ${UA} `, allowedOrigins: [], clientAddress: '203.0.113.7' })
    expect(context).toEqual({ eventId: 'e1', eventSourceUrl: null, clientUserAgent: UA, clientIpAddress: '203.0.113.7' })
    expect(captureWebsiteContext({ eventId: undefined, pageUrl: undefined, userAgent: 'a\nb', allowedOrigins: [], clientAddress: '2001:db8::1' })).toMatchObject({
      clientUserAgent: null,
      clientIpAddress: '2001:db8::1',
    })
    expect(captureWebsiteContext({ eventId: undefined, pageUrl: undefined, allowedOrigins: [], clientAddress: 'unknown' }).clientIpAddress).toBeNull()
  })
})

describe('the Meta payload, unit', () => {
  const lead = {
    id: 7,
    email: 'Jo@Example.com',
    phone: '+1 650 555 1212',
    fields: { web_lead: 'yes', meta_lead_id: LEAD_ID },
    attribution: {},
    createdAt: new Date().toISOString(),
  } as unknown as LeadRecord
  const target = {
    id: 3,
    funnelId: 1,
    provider: metaProvider,
    config: {},
    secret: {},
    stageEvents: new Map([[1, 'Lead']]),
    clickIdKeys: { lead_id: 'meta_lead_id' },
    contactFields: ['email', 'phone'],
    requirePlatformId: false,
    consentKey: 'web_lead',
    phoneCountryCode: '1',
  } as unknown as ConversionTarget
  const context: WebsiteContext = {
    eventId: PIXEL_EVENT_ID,
    eventSourceUrl: 'https://www.example.com/apply',
    clientUserAgent: UA,
    clientIpAddress: '203.0.113.7',
  }
  // Only the opt-out lookup touches the database; an empty table answers "not suppressed".
  let db: TestApp['db']
  beforeEach(() => {
    db = createTestApp().db
  })
  const change = { occurredAt: new Date().toISOString() }

  it('includes the address when known, and never a phone hash though the connection lists phone', () => {
    const conversion = buildConversion(db, target, lead, 'Lead', change, 'salt', context)!
    expect(conversion.phoneHash).toBeUndefined()
    const event = toEvent(conversion)
    expect(event).toMatchObject({
      event_name: 'Lead',
      event_id: PIXEL_EVENT_ID,
      action_source: 'website',
      event_source_url: 'https://www.example.com/apply',
      user_data: { client_user_agent: UA, client_ip_address: '203.0.113.7', em: [sha256('jo@example.com')] },
    })
    expect(event['user_data']).not.toHaveProperty('ph')
  })

  it('drops a phone hash handed to the adapter anyway', () => {
    const conversion = buildConversion(db, target, lead, 'Lead', change, 'salt', context)!
    const event = toEvent({ ...conversion, phoneHash: sha256('16505551212') })
    expect(JSON.stringify(event)).not.toContain(sha256('16505551212'))
    expect(event['user_data']).not.toHaveProperty('ph')
  })

  it('leaves out the address when it is not known, and the website facts off any other event', () => {
    const noAddress = toEvent(buildConversion(db, target, lead, 'Lead', change, 'salt', { ...context, clientIpAddress: null })!)
    expect(noAddress['user_data']).not.toHaveProperty('client_ip_address')
    expect(noAddress['action_source']).toBe('website')
    const offer = buildConversion(db, target, lead, 'Offer', change, 'salt', context)!
    expect(offer.website).toBeUndefined()
    expect(offer.eventId).toBe(conversionEventId(3, 7, 'Offer'))
  })

  it('still honours consent', () => {
    const noConsent = { ...lead, fields: { meta_lead_id: LEAD_ID } } as unknown as LeadRecord
    expect(buildConversion(db, target, noConsent, 'Lead', change, 'salt', context)).toBeUndefined()
  })
})
