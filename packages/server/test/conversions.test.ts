import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { conversionEventId, startConversionDelivery } from '../src/conversions/dispatch.ts'
import { isConsent, normalizeEmail, normalizePhone } from '../src/conversions/hashing.ts'
import { META_GRAPH_VERSION, metaProvider } from '../src/conversions/meta.ts'
import { ChangeFeed } from '../src/events/feed.ts'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanupTestApps()
  vi.restoreAllMocks()
})

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

const LEAD_ID = '123456789012345'
const FBC = 'fb.1.1700000000000.AbCdEf_123'
const TOKEN = 'EAAtoken-never-listed'

interface Call {
  url: string
  init: RequestInit
  raw: string
  body: Record<string, unknown> | undefined
}

/** A stand-in for graph.facebook.com, answering each call with the next status (then the last). */
function platform(statuses: Array<number | [number, unknown]> = [200]) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    calls.push({ url, init, body, raw: typeof init.body === 'string' ? init.body : '' })
    const next = statuses[Math.min(calls.length - 1, statuses.length - 1)]!
    const [status, answer] = Array.isArray(next) ? next : [next, { events_received: 1 }]
    return new Response(JSON.stringify(answer), { status })
  }
  return { calls, fetch }
}

interface Harness {
  testApp: TestApp
  calls: Call[]
  api: (path: string, init?: RequestInit) => Response | Promise<Response>
  stages: Array<{ id: number; name: string }>
  funnelId: number
}

async function harness(
  statuses?: Array<number | [number, unknown]>,
  tuning: { batchWindowMs?: number; retryDelaysMs?: number[] } = {},
): Promise<Harness> {
  const feed = new ChangeFeed()
  const { calls, fetch } = platform(statuses)
  const testApp = createTestApp({ changeFeed: feed, conversionTuning: { fetch } })
  startConversionDelivery(testApp.db, feed, {
    fetch,
    batchWindowMs: tuning.batchWindowMs ?? 1,
    retryDelaysMs: tuning.retryDelaysMs ?? [1, 1],
  })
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

async function connect(h: Harness, body: Record<string, unknown>) {
  const res = await h.api(`/funnels/${h.funnelId}/conversions`, jsonPost({ provider: 'meta', ...body }))
  return { status: res.status, body: (await res.json()) as { connection: Record<string, unknown> & { id: number }; error?: string } }
}

async function patch(h: Harness, id: number, body: Record<string, unknown>) {
  const res = await h.api(`/funnels/${h.funnelId}/conversions/${id}`, { ...jsonPost(body), method: 'PATCH' })
  return { status: res.status, body: (await res.json()) as { connection: Record<string, unknown>; error?: string } }
}

/** A Meta connection reporting the first stage, enabled. */
async function enabled(h: Harness, overrides: Record<string, unknown> = {}) {
  const created = await connect(h, {
    config: { datasetId: '987654321' },
    secret: { accessToken: TOKEN },
    stageEvents: [{ stageId: h.stages[0]!.id }],
    clickIdKeys: { lead_id: 'meta_lead_id', fbc: 'fbc' },
    ...overrides,
  })
  expect(created.status).toBe(201)
  const on = await patch(h, created.body.connection.id, { enabled: true })
  expect(on.status).toBe(200)
  return created.body.connection.id
}

async function submit(h: Harness, payload: Record<string, unknown>): Promise<number> {
  const res = await h.testApp.app.request(`/api/intake/${defaultFormKey(h.testApp)}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const leads = (await (await h.api('/leads?limit=1')).json()) as { leads: Array<{ id: number }> }
  return leads.leads[0]!.id
}

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

describe('normalization', () => {
  it('trims and lowercases an email, and refuses what is not one', () => {
    expect(normalizeEmail('  Jo.Smith@Example.COM ')).toBe('jo.smith@example.com')
    expect(normalizeEmail('no-at-sign')).toBeUndefined()
    expect(normalizeEmail('@example.com')).toBeUndefined()
    expect(normalizeEmail(null)).toBeUndefined()
  })

  it('puts a phone in E.164 digits, and sends a local one only with a country code', () => {
    expect(normalizePhone('+1 (650) 555-1212', '')).toBe('16505551212')
    expect(normalizePhone('0044 20 7946 0958', '')).toBe('442079460958')
    expect(normalizePhone('(650) 555-1212', '1')).toBe('16505551212')
    expect(normalizePhone('020 7946 0958', '44')).toBe('442079460958')
    expect(normalizePhone('(650) 555-1212', '')).toBeUndefined()
    expect(normalizePhone('+12', '')).toBeUndefined()
  })

  it('reads consent from a checkbox, a yes or a flag', () => {
    for (const yes of [true, 1, 'true', 'Yes', 'on', '1']) expect(isConsent(yes)).toBe(true)
    for (const no of [false, 0, 'no', '', undefined, null, 'maybe']) expect(isConsent(no)).toBe(false)
  })

  it('takes only ids Meta issues', () => {
    expect(metaProvider.normalizeId('lead_id', LEAD_ID)).toBe(LEAD_ID)
    expect(metaProvider.normalizeId('lead_id', 123456789012345)).toBe(LEAD_ID)
    expect(metaProvider.normalizeId('lead_id', '1234')).toBeUndefined()
    expect(metaProvider.normalizeId('fbc', FBC)).toBe(FBC)
    expect(metaProvider.normalizeId('fbc', 'fb.1.x.y')).toBeUndefined()
    expect(metaProvider.normalizeId('gclid', 'abc')).toBeUndefined()
  })
})

describe('/api/v1/funnels/:id/conversions', () => {
  it('creates a connection off, and never lists its credentials', async () => {
    const h = await harness()
    const created = await connect(h, { config: { datasetId: '987654321' }, secret: { accessToken: TOKEN } })
    expect(created.status).toBe(201)
    expect(created.body.connection).toMatchObject({
      provider: 'meta',
      enabled: false,
      hasSecret: true,
      contactFields: ['email', 'phone'],
      requirePlatformId: true,
      config: { datasetId: '987654321', testEventCode: '' },
    })
    const listed = await (await h.api(`/funnels/${h.funnelId}/conversions`)).text()
    expect(listed).toContain('987654321')
    expect(listed).not.toContain(TOKEN)
    expect(JSON.stringify(created.body)).not.toContain(TOKEN)
  })

  it('refuses an unknown provider, bad settings and a second connection to one platform', async () => {
    const h = await harness()
    expect((await connect(h, { provider: 'myspace', config: { datasetId: '1' } })).body.error).toBe('invalid_provider')
    expect((await connect(h, { config: { datasetId: 'pixel' } })).body.error).toBe('invalid_config')
    expect((await connect(h, { config: {} })).body.error).toBe('invalid_config')
    expect((await connect(h, { config: { datasetId: '1' }, secret: { accessToken: '' } })).body.error).toBe('invalid_secret')
    expect((await connect(h, { config: { datasetId: '1' }, stageEvents: [{ stageId: 99_999 }] })).body.error).toBe(
      'invalid_stage_events',
    )
    expect((await connect(h, { config: { datasetId: '1' }, clickIdKeys: { gclid: 'g' } })).body.error).toBe(
      'invalid_click_id_keys',
    )
    expect((await connect(h, { config: { datasetId: '1' }, phoneCountryCode: 'US' })).body.error).toBe(
      'invalid_phone_country_code',
    )
    expect((await connect(h, { config: { datasetId: '1' } })).status).toBe(201)
    const again = await connect(h, { config: { datasetId: '2' } })
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('provider_exists')
  })

  it('names a stage by its own name unless told otherwise', async () => {
    const h = await harness()
    const created = await connect(h, {
      config: { datasetId: '1' },
      stageEvents: [{ stageId: h.stages[0]!.id }, { stageId: h.stages[1]!.id, eventName: 'QualifiedLead' }],
    })
    expect(created.body.connection['stageEvents']).toEqual([
      { stageId: h.stages[0]!.id, eventName: h.stages[0]!.name },
      { stageId: h.stages[1]!.id, eventName: 'QualifiedLead' },
    ])
  })

  it('will not turn on without credentials and a stage', async () => {
    const h = await harness()
    const created = await connect(h, { config: { datasetId: '1' } })
    const id = created.body.connection.id
    expect((await patch(h, id, { enabled: true })).body.error).toBe('incomplete')
    expect((await patch(h, id, { secret: { accessToken: TOKEN } })).status).toBe(200)
    expect((await patch(h, id, { enabled: true })).body.error).toBe('incomplete')
    expect((await patch(h, id, { stageEvents: [{ stageId: h.stages[0]!.id }], enabled: true })).status).toBe(200)
  })

  it('clears the credentials when the dataset changes, and refuses that while on', async () => {
    const h = await harness()
    const id = await enabled(h)
    expect((await patch(h, id, { config: { datasetId: '111' } })).body.error).toBe('incomplete')
    expect((await patch(h, id, { config: { datasetId: '111' }, secret: { accessToken: 'EAAnew' } })).status).toBe(200)
    expect((await patch(h, id, { enabled: false })).status).toBe(200)
    const moved = await patch(h, id, { config: { datasetId: '222' } })
    expect(moved.body.connection['hasSecret']).toBe(false)
    // A test code is not the account: the credentials stay.
    await patch(h, id, { secret: { accessToken: TOKEN } })
    expect((await patch(h, id, { config: { testEventCode: 'TEST123' } })).body.connection['hasSecret']).toBe(true)
  })

  it('deletes a connection and answers with the rest', async () => {
    const h = await harness()
    const id = (await connect(h, { config: { datasetId: '1' } })).body.connection.id
    const res = await h.api(`/funnels/${h.funnelId}/conversions/${id}`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ connections: [] })
    expect((await h.api(`/funnels/${h.funnelId}/conversions/${id}`, { method: 'DELETE' })).status).toBe(404)
  })
})

describe('sending to Meta', () => {
  it('sends a lead entering a reported stage: ids and the email hash, nothing else', async () => {
    const h = await harness()
    await enabled(h)
    const leadId = await submit(h, {
      name: 'Jo Smith',
      email: ' Jo@Example.com ',
      phone: '+1 650 555 1212',
      meta_lead_id: LEAD_ID,
      fbc: FBC,
      licence: 'secret-licence-number',
    })
    await settle(() => h.calls.length > 0)
    expect(h.calls).toHaveLength(1)
    const call = h.calls[0]!
    expect(call.url).toBe(`https://graph.facebook.com/${META_GRAPH_VERSION}/987654321/events`)
    expect(call.body?.['access_token']).toBe(TOKEN)
    expect(call.body).not.toHaveProperty('test_event_code')
    const [event] = call.body!['data'] as Array<Record<string, unknown>>
    expect(event).toMatchObject({
      event_name: h.stages[0]!.name,
      action_source: 'system_generated',
      custom_data: { event_source: 'crm', lead_event_source: 'Philo' },
      user_data: {
        lead_id: Number(LEAD_ID),
        fbc: FBC,
        em: [sha256('jo@example.com')],
      },
    })
    // Never a phone hash to Meta, though the default `contactFields` lists phone — ADR-0026.
    expect(event!['user_data']).not.toHaveProperty('ph')
    expect(event!['event_id']).toMatch(new RegExp(`^philo-${leadId}-`))
    expect(typeof event!['event_time']).toBe('number')
    const sent = JSON.stringify(call.body)
    for (const plain of ['Jo Smith', 'jo@example.com', '650 555', sha256('16505551212'), 'secret-licence-number']) {
      expect(sent).not.toContain(plain)
    }

    const [connection] = ((await (await h.api(`/funnels/${h.funnelId}/conversions`)).json()) as {
      connections: Array<Record<string, unknown>>
    }).connections
    expect(connection).toMatchObject({ sentSinceBoot: 1, skippedSinceBoot: 0, lastOutcome: { ok: true, status: 200 } })
  })

  it('skips a lead with no id from Meta, unless told to send every lead', async () => {
    const h = await harness()
    const id = await enabled(h)
    await submit(h, { email: 'word-of-mouth@example.com' })
    await pause()
    expect(h.calls).toHaveLength(0)
    const listed = (await (await h.api(`/funnels/${h.funnelId}/conversions`)).json()) as {
      connections: Array<Record<string, unknown>>
    }
    expect(listed.connections[0]).toMatchObject({ sentSinceBoot: 0, skippedSinceBoot: 1 })

    await patch(h, id, { requirePlatformId: false })
    await submit(h, { email: 'word-of-mouth-2@example.com' })
    await settle(() => h.calls.length > 0)
    const [event] = h.calls[0]!.body!['data'] as Array<{ user_data: Record<string, unknown> }>
    expect(event!.user_data).toEqual({
      external_id: [expect.stringMatching(/^[0-9a-f]{64}$/)],
      em: [sha256('word-of-mouth-2@example.com')],
    })
  })

  it('builds fbc from a captured fbclid when the site sent none (ADR-0018)', async () => {
    const h = await harness()
    await enabled(h)
    const leadId = await submit(h, { email: 'clicked@example.com', fbclid: 'IwAR0abc-_x', utm_source: 'facebook' })
    await settle(() => h.calls.length > 0)
    const { lead } = (await (await h.api(`/leads/${leadId}`)).json()) as { lead: { createdAt: string; attribution: unknown } }
    expect(lead.attribution).toEqual({ utmSource: 'facebook', fbclid: 'IwAR0abc-_x' })
    const [event] = h.calls[0]!.body!['data'] as Array<{ user_data: Record<string, unknown> }>
    expect(event!.user_data['fbc']).toBe(`fb.1.${new Date(lead.createdAt).getTime()}.IwAR0abc-_x`)
    // Nothing else from attribution goes to the platform.
    expect(h.calls[0]!.raw).not.toContain('facebook')
  })

  it('prefers the fbc the site sent, and builds none from a click id Meta would refuse', async () => {
    const h = await harness()
    await enabled(h)
    await submit(h, { email: 'pixel@example.com', fbc: FBC, fbclid: 'other' })
    await settle(() => h.calls.length > 0)
    const [event] = h.calls[0]!.body!['data'] as Array<{ user_data: Record<string, unknown> }>
    expect(event!.user_data['fbc']).toBe(FBC)

    // `.` and `~` are kept in attribution but are not in Meta's fbc shape.
    await submit(h, { email: 'dotted@example.com', fbclid: 'a.b~c' })
    await pause()
    expect(h.calls).toHaveLength(1)
  })

  it('writes a 17-digit lead id as the exact integer', async () => {
    const h = await harness()
    await enabled(h)
    await submit(h, { email: 'a@example.com', meta_lead_id: '12345678901234567' })
    await settle(() => h.calls.length > 0)
    expect(h.calls[0]!.raw).toContain('"lead_id":12345678901234567,')
    expect(h.calls[0]!.raw).not.toContain('philo-lead-id')
  })

  it('leaves contact hashes out when told to, and drops a malformed Meta id', async () => {
    const h = await harness()
    await enabled(h, { sendContact: false })
    await submit(h, { email: 'a@example.com', meta_lead_id: 'not-a-lead-id', fbc: FBC })
    await settle(() => h.calls.length > 0)
    const [event] = h.calls[0]!.body!['data'] as Array<{ user_data: Record<string, unknown> }>
    expect(event!.user_data).toEqual({ external_id: [expect.any(String)], fbc: FBC })
  })

  it('sends only with consent when a consent key is named', async () => {
    const h = await harness()
    await enabled(h, { consentKey: 'ads_consent' })
    await submit(h, { email: 'no@example.com', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'yes@example.com', meta_lead_id: LEAD_ID, ads_consent: 'yes' })
    await settle(() => h.calls.length > 0)
    await pause()
    const events = h.calls.flatMap((call) => call.body!['data'] as Array<{ user_data: { em: string[] } }>)
    expect(events.map((event) => event.user_data.em[0])).toEqual([sha256('yes@example.com')])
  })

  it('sends a move into a reported stage, and nothing for a stage that is not', async () => {
    const h = await harness()
    await enabled(h, { stageEvents: [{ stageId: h.stages[2]!.id, eventName: 'Qualified' }] })
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await h.api(`/leads/${leadId}/stage`, jsonPost({ stageId: h.stages[1]!.id }))
    await pause()
    expect(h.calls).toHaveLength(0)
    await h.api(`/leads/${leadId}/stage`, jsonPost({ stageId: h.stages[2]!.id }))
    await settle(() => h.calls.length > 0)
    const [event] = h.calls[0]!.body!['data'] as Array<Record<string, unknown>>
    expect(event!['event_name']).toBe('Qualified')
  })

  it('sends nothing while off', async () => {
    const h = await harness()
    const id = await enabled(h)
    await patch(h, id, { enabled: false })
    await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await pause()
    expect(h.calls).toHaveLength(0)
  })

  it('gathers conversions into one batch', async () => {
    const h = await harness([200], { batchWindowMs: 40 })
    await enabled(h)
    await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'b@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.body?.['data']).toHaveLength(2)
  })

  it('retries a failure with the same event id, and stops at a permanent refusal', async () => {
    const h = await harness([500, 200])
    await enabled(h)
    await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 1)
    expect(h.calls).toHaveLength(2)
    const ids = h.calls.map((call) => (call.body!['data'] as Array<{ event_id: string }>)[0]!.event_id)
    expect(ids[0]).toBe(ids[1])

    const refused = await harness([[400, { error: { message: 'Invalid OAuth access token', code: 190 } }]])
    await enabled(refused)
    await submit(refused, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => refused.calls.length > 0)
    await pause()
    expect(refused.calls).toHaveLength(1)
    const [connection] = ((await (await refused.api(`/funnels/${refused.funnelId}/conversions`)).json()) as {
      connections: Array<Record<string, unknown>>
    }).connections
    expect(connection!['lastOutcome']).toMatchObject({ ok: false, status: 400, error: 'HTTP 400: Invalid OAuth access token' })
  })

  it('retries a rate limit', async () => {
    const h = await harness([[400, { error: { message: 'Too many calls', code: 17 } }], 200])
    await enabled(h)
    await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 1)
    expect(h.calls).toHaveLength(2)
  })

  it('drops a waiting conversion when its lead is deleted', async () => {
    const h = await harness([200], { batchWindowMs: 60 })
    await enabled(h)
    const leadId = await submit(h, { email: 'gone@example.com', meta_lead_id: LEAD_ID })
    expect((await h.api(`/leads/${leadId}`, { method: 'DELETE' })).status).toBe(204)
    await pause(120)
    expect(h.calls).toHaveLength(0)
  })

  it('does not retry a conversion whose lead was deleted after the first attempt', async () => {
    const h = await harness([500, 200], { retryDelaysMs: [40, 40] })
    await enabled(h)
    const leadId = await submit(h, { email: 'gone@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    await h.api(`/leads/${leadId}`, { method: 'DELETE' })
    await pause(120)
    expect(h.calls).toHaveLength(1)
  })

  it('adds the test event code while one is set', async () => {
    const h = await harness()
    await enabled(h, { config: { datasetId: '987654321', testEventCode: 'TEST42' } })
    await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    expect(h.calls[0]!.body?.['test_event_code']).toBe('TEST42')
  })
})

describe('Test', () => {
  it('checks the token against the dataset when there is no test code', async () => {
    const h = await harness()
    const id = await enabled(h)
    const res = await h.api(`/funnels/${h.funnelId}/conversions/${id}/test`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ outcome: { ok: true, status: 200, error: null } })
    expect(h.calls[0]!.url).toBe(`https://graph.facebook.com/${META_GRAPH_VERSION}/987654321?fields=id`)
    expect((h.calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${TOKEN}`)
  })

  it('sends one website Lead built from example data when there is a test code (ADR-0026)', async () => {
    const h = await harness()
    const id = await enabled(h, { config: { datasetId: '987654321', testEventCode: 'TEST42' } })
    await h.api(`/funnels/${h.funnelId}/conversions/${id}/test`, { method: 'POST' })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.body).toMatchObject({ test_event_code: 'TEST42' })
    const data = h.calls[0]!.body!['data'] as Array<Record<string, unknown>>
    expect(data).toHaveLength(1)
    expect(data[0]).toEqual({
      event_name: 'Lead',
      event_time: expect.any(Number),
      event_id: expect.stringMatching(/^philo-test-\d+$/),
      action_source: 'website',
      event_source_url: 'https://example.test/',
      user_data: {
        external_id: [sha256('philo-test')],
        em: [sha256('test@example.test')],
        client_user_agent: expect.stringContaining('Philo test event'),
      },
    })
  })

  it('answers incomplete without credentials', async () => {
    const h = await harness()
    const id = (await connect(h, { config: { datasetId: '1' } })).body.connection.id
    const res = await h.api(`/funnels/${h.funnelId}/conversions/${id}/test`, { method: 'POST' })
    expect(res.status).toBe(422)
  })
})

type Event = { event_id: string; event_name: string; user_data: Record<string, unknown> }
const events = (h: Harness) => h.calls.flatMap((call) => (call.body?.['data'] as Event[] | undefined) ?? [])

async function counts(h: Harness) {
  const [connection] = ((await (await h.api(`/funnels/${h.funnelId}/conversions`)).json()) as {
    connections: Array<{ sentSinceBoot: number; skippedSinceBoot: number }>
  }).connections
  return { sent: connection!.sentSinceBoot, skipped: connection!.skippedSinceBoot }
}

const move = (h: Harness, leadId: number, stageIndex: number) =>
  h.api(`/leads/${leadId}/stage`, jsonPost({ stageId: h.stages[stageIndex]!.id }))

describe('which identifiers a connection sends (ADR-0023, #150)', () => {
  it('sends no phone with email only, whatever prefix the number was written with', async () => {
    const h = await harness([200], { batchWindowMs: 30 })
    await enabled(h, { contactFields: ['email'] })
    await submit(h, { email: 'plus@example.com', phone: '+1 650 555 1212', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'zeros@example.com', phone: '0044 20 7946 0958', meta_lead_id: LEAD_ID })
    await settle(() => events(h).length === 2)
    for (const event of events(h)) {
      expect(event.user_data).toHaveProperty('em')
      expect(event.user_data).not.toHaveProperty('ph')
    }
  })

  it('sends no email with phone only, and still no phone to Meta (ADR-0026)', async () => {
    const h = await harness()
    await enabled(h, { contactFields: ['phone'] })
    await submit(h, { email: 'a@example.com', phone: '+1 650 555 1212', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    const [event] = events(h)
    expect(event!.user_data).not.toHaveProperty('ph')
    expect(event!.user_data).not.toHaveProperty('em')
    expect(event!.user_data['lead_id']).toBe(Number(LEAD_ID))
  })

  it('still takes sendContact, refuses an unknown identifier, and answers contactFields', async () => {
    const h = await harness()
    const created = await connect(h, { config: { datasetId: '1' }, sendContact: false })
    expect(created.body.connection['contactFields']).toEqual([])
    expect(created.body.connection).not.toHaveProperty('sendContact')
    const id = created.body.connection.id
    expect((await patch(h, id, { sendContact: true })).body.connection['contactFields']).toEqual(['email', 'phone'])
    expect((await patch(h, id, { contactFields: ['phone', 'email', 'phone'] })).body.connection['contactFields']).toEqual([
      'email',
      'phone',
    ])
    expect((await patch(h, id, { contactFields: ['name'] })).body.error).toBe('invalid_contact_fields')
    expect((await patch(h, id, { contactFields: 'email' })).body.error).toBe('invalid_contact_fields')
  })
})

describe('send each lead once (ADR-0023, #149)', () => {
  it('sends nothing the second time a lead enters a reported stage', async () => {
    const h = await harness()
    const id = await enabled(h, { stageEvents: [{ stageId: h.stages[1]!.id, eventName: 'Qualified' }] })
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await move(h, leadId, 1)
    await settle(() => h.calls.length > 0)
    await move(h, leadId, 0)
    await move(h, leadId, 1)
    await pause(60)
    expect(events(h)).toHaveLength(1)
    expect(events(h)[0]!.event_id).toBe(conversionEventId(id, leadId, 'Qualified'))
    expect(await counts(h)).toEqual({ sent: 1, skipped: 1 })
  })

  it('sends once even when the lead leaves and comes back before the batch goes', async () => {
    const h = await harness([200], { batchWindowMs: 60 })
    await enabled(h, { stageEvents: [{ stageId: h.stages[1]!.id }] })
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await move(h, leadId, 1)
    await move(h, leadId, 0)
    await move(h, leadId, 1)
    await settle(() => h.calls.length > 0)
    await pause(60)
    expect(events(h)).toHaveLength(1)
  })

  it('reports an event once even when two stages carry its name', async () => {
    const h = await harness()
    await enabled(h, {
      stageEvents: [
        { stageId: h.stages[1]!.id, eventName: 'Qualified' },
        { stageId: h.stages[2]!.id, eventName: 'Qualified' },
      ],
    })
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await move(h, leadId, 1)
    await settle(() => h.calls.length > 0)
    await move(h, leadId, 2)
    await pause(60)
    expect(events(h)).toHaveLength(1)
  })

  it('sends nothing for an edit', async () => {
    const h = await harness()
    await enabled(h)
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    const res = await h.api(`/leads/${leadId}`, { ...jsonPost({ name: 'Renamed' }), method: 'PATCH' })
    expect(res.status).toBe(200)
    await pause(60)
    expect(events(h)).toHaveLength(1)
  })

  it('sends no lead already in a stage when a connection is turned on, back on, or given that stage', async () => {
    const h = await harness()
    const leadId = await submit(h, { email: 'early@example.com', meta_lead_id: LEAD_ID })
    await move(h, leadId, 1)
    const id = await enabled(h, { stageEvents: [{ stageId: h.stages[1]!.id }] })
    await pause(40)
    await patch(h, id, { enabled: false })
    await patch(h, id, { enabled: true })
    await patch(h, id, { stageEvents: [{ stageId: h.stages[1]!.id }, { stageId: h.stages[0]!.id }] })
    await pause(60)
    expect(h.calls).toHaveLength(0)
  })

  it('tries again on a later entry when the first send was refused for good', async () => {
    const h = await harness([[400, { error: { message: 'Invalid parameter', code: 100 } }], 200])
    await enabled(h, { stageEvents: [{ stageId: h.stages[1]!.id }] })
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await move(h, leadId, 1)
    await settle(() => h.calls.length > 0)
    await pause(30)
    await move(h, leadId, 0)
    await move(h, leadId, 1)
    await settle(() => h.calls.length > 1)
    expect(h.calls).toHaveLength(2)
  })

  it('drops its record with the lead', async () => {
    const h = await harness()
    await enabled(h)
    const leadId = await submit(h, { email: 'a@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    await pause(20)
    const rows = () => h.testApp.db.$client.prepare('SELECT count(*) AS n FROM conversion_sends').get() as { n: number }
    expect(rows().n).toBe(1)
    await h.api(`/leads/${leadId}`, { method: 'DELETE' })
    expect(rows().n).toBe(0)
  })
})

async function suppress(h: Harness, body: Record<string, unknown>) {
  const res = await h.api('/conversions/suppressions', jsonPost(body))
  return { status: res.status, body: (await res.json()) as { suppressions?: Array<{ id: number; kind: string; hash: string }>; error?: string } }
}

describe('the opt-out list (ADR-0023, #149)', () => {
  it('never sends a suppressed email, however it is written, and counts the skip', async () => {
    const h = await harness([200], { batchWindowMs: 30 })
    await enabled(h)
    const added = await suppress(h, { email: '  Jo.Smith+ads@GMAIL.com ' })
    expect(added.status).toBe(201)
    expect(added.body.suppressions).toEqual([
      expect.objectContaining({ kind: 'email', hash: sha256('josmith@gmail.com') }),
    ])
    await submit(h, { email: 'JOSMITH@gmail.com', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'jo.smith@gmail.com ', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'someone-else@example.com', meta_lead_id: LEAD_ID })
    await settle(() => h.calls.length > 0)
    await pause(40)
    expect(events(h).map((event) => event.user_data['em'])).toEqual([[sha256('someone-else@example.com')]])
    expect(await counts(h)).toEqual({ sent: 1, skipped: 2 })
  })

  it('beats consent, and stops even a lead that would go on its platform id alone', async () => {
    const h = await harness()
    await enabled(h, { consentKey: 'ads_consent', contactFields: [] })
    await suppress(h, { email: 'yes@example.com' })
    await submit(h, { email: 'yes@example.com', meta_lead_id: LEAD_ID, ads_consent: 'yes' })
    await pause(60)
    expect(h.calls).toHaveLength(0)
  })

  it('matches a phone, written with or without its prefix', async () => {
    const h = await harness([200], { batchWindowMs: 30 })
    await enabled(h, { phoneCountryCode: '1' })
    expect((await suppress(h, { phone: '+1 (650) 555-1212' })).status).toBe(201)
    await submit(h, { email: 'a@example.com', phone: '650 555 1212', meta_lead_id: LEAD_ID })
    await submit(h, { email: 'b@example.com', phone: '001 650 555 1212', meta_lead_id: LEAD_ID })
    await pause(80)
    expect(h.calls).toHaveLength(0)
  })

  it('needs a country code for a local number when no connection gives one', async () => {
    const h = await harness()
    expect((await suppress(h, { phone: '650 555 1212' })).body.error).toBe('phone_needs_country_code')
    const added = await suppress(h, { phone: '650 555 1212', countryCode: '+1' })
    expect(added.body.suppressions).toEqual([expect.objectContaining({ kind: 'phone', hash: sha256('16505551212') })])
    expect((await suppress(h, { email: 'not an address' })).body.error).toBe('invalid_email')
    expect((await suppress(h, {})).body.error).toBe('invalid_request')
  })

  it('takes a lead in one action, keeps only hashes, and outlives the lead', async () => {
    const h = await harness()
    await enabled(h)
    const leadId = await submit(h, { email: 'Opt.Out@example.com', phone: '+44 20 7946 0958' })
    const added = await suppress(h, { leadId })
    expect(added.body.suppressions?.map((entry) => entry.kind).toSorted()).toEqual(['email', 'phone'])
    expect((await h.api(`/leads/${leadId}`, { method: 'DELETE' })).status).toBe(204)

    const listed = await (await h.api('/conversions/suppressions')).text()
    expect(JSON.parse(listed).suppressions).toHaveLength(2)
    for (const plain of ['opt.out', 'Opt.Out', '7946', 'leadId']) expect(listed).not.toContain(plain)

    await submit(h, { email: 'opt.out@example.com', meta_lead_id: LEAD_ID })
    await pause(60)
    expect(h.calls).toHaveLength(0)
    expect((await suppress(h, { leadId: 999_999 })).status).toBe(404)
  })

  it('stops a conversion already waiting when its lead is added', async () => {
    const h = await harness([200], { batchWindowMs: 60 })
    await enabled(h)
    const leadId = await submit(h, { email: 'late@example.com', meta_lead_id: LEAD_ID })
    await suppress(h, { leadId })
    await pause(120)
    expect(h.calls).toHaveLength(0)
  })

  it('removes an entry, and answers 404 for one that is gone', async () => {
    const h = await harness()
    const added = await suppress(h, { email: 'a@example.com' })
    const id = added.body.suppressions![0]!.id
    const res = await h.api(`/conversions/suppressions/${id}`, { method: 'DELETE' })
    expect(await res.json()).toEqual({ suppressions: [] })
    expect((await h.api(`/conversions/suppressions/${id}`, { method: 'DELETE' })).status).toBe(404)
  })
})
