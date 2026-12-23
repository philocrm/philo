import { Client, InMemoryTransport, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client'
import { createPhiloClient } from '@philo/sdk'
import { asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey } from 'jose'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApiKey, revokeApiKey } from '../../../packages/server/src/auth/api-keys.ts'
import type { ExternalIdp } from '../../../packages/server/src/auth/external-idp.ts'
import { leadEvents, leads, stages, users } from '../../../packages/server/src/db/schema.ts'
import { sweepUnsentEmails } from '../../../packages/server/src/email/service.ts'
import { getEmailTemplate } from '../../../packages/server/src/email/templates.ts'
import { HONEYPOT_FIELD, MAX_FIELD_DEPTH } from '../../../packages/server/src/intake/payload.ts'
import type { CreatedLead } from '../../../packages/server/src/notify.ts'
import { writeTimezone } from '../../../packages/server/src/settings/zone.ts'
import {
  cleanupTestApps,
  configureEmail,
  createTestApp as createServerTestApp,
  defaultFormKey,
  operatorAuth,
  recordingSender,
  setupAdmin,
  withServer,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createMcpApp, MAX_MCP_BODY_BYTES } from '../src/app.ts'
import { ADMIN_TOOLS, createMcpServer } from '../src/tools.ts'

afterEach(async () => {
  await cleanupTestApps()
})

/**
 * The server and the MCP app composed the way apps/standalone composes them:
 * MCP's paths to the MCP app, everything else to the server, and the MCP app
 * reaching the API in-process through the server's own request handling. So
 * every call here crosses the real API boundary, auth included.
 */
async function createTestApp(options: Parameters<typeof createServerTestApp>[0] = {}): Promise<TestApp> {
  const server = await createServerTestApp(options)
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
  })
  const app = new Hono()
  app.route('/', mcp)
  app.route('/', server.app)
  return { ...server, app: app as unknown as TestApp['app'] }
}

/** Every tool DESIGN.md (MCP surface) names, with the funnel tools of ADR-0009 and webhooks of ADR-0010. */
const TOOL_NAMES = [
  'add_lead_attachment',
  'add_lead_note',
  'apply_bulk_action',
  'assign_message',
  'cancel_booking',
  'create_checklist_item',
  'create_conversion_connection',
  'create_field',
  'create_funnel',
  'create_lead',
  'create_stage',
  'create_stage_rule',
  'create_view',
  'create_webhook',
  'delete_checklist_item',
  'delete_conversion_connection',
  'delete_conversion_suppression',
  'delete_email_template',
  'delete_field',
  'delete_funnel',
  'delete_lead',
  'delete_stage',
  'delete_stage_rule',
  'delete_view',
  'delete_webhook',
  'discard_draft',
  'discard_message',
  'draft_message',
  'enable_stage_rule',
  'fill_field_from_intake',
  'funnel_report',
  'get_chat',
  'get_desk',
  'get_email_template',
  'get_form',
  'get_lead',
  'get_lead_attachment',
  'get_lead_booking_links',
  'get_lead_portal_link',
  'get_lead_sequence',
  'get_lead_thread',
  'get_lead_timeline',
  'get_lead_visits',
  'get_stage_sequence',
  'import_email',
  'issue_lead_portal_link',
  'list_booking_types',
  'list_chats',
  'list_checklist_items',
  'list_conversion_connections',
  'list_conversion_suppressions',
  'list_email_templates',
  'list_fields',
  'list_funnels',
  'list_lead_bookings',
  'list_lead_channels',
  'list_leads',
  'list_stage_rules',
  'list_stages',
  'list_unmatched_messages',
  'list_views',
  'list_webhooks',
  'move_lead_stage',
  'preview_bulk_action',
  'preview_email_template',
  'preview_stage_email',
  'preview_stage_rule',
  'preview_stage_sequence',
  'remove_lead_attachment',
  'reorder_checklist_items',
  'reorder_fields',
  'reorder_stages',
  'send_chat_message',
  'send_message',
  'set_form_page',
  'set_stage_sequence',
  'show_lead',
  'stop_lead_sequence',
  'suppress_conversions',
  'test_conversion_connection',
  'test_webhook',
  'update_checklist_item',
  'update_conversion_connection',
  'update_draft',
  'update_email_template',
  'update_field',
  'update_funnel',
  'update_lead',
  'update_stage',
  'update_stage_rule',
  'update_view',
  'update_webhook',
]

interface ToolAnswer {
  isError: boolean
  data: Record<string, unknown>
}

/** Through the real intake endpoint, so `fields` and the FTS index are real. */
async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<void> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.status !== 201) throw new Error(`intake failed: ${res.status} ${await res.text()}`)
}

/**
 * A real MCP client over a real socket, which is the acceptance criterion on
 * #15 — the SDK's own transport decides whether the wire format is right, and
 * an assertion against a hand-built JSON-RPC body would not.
 */
async function withMcpClient<T>(
  testApp: TestApp,
  key: string,
  body: (call: (name: string, args?: Record<string, unknown>) => Promise<ToolAnswer>, client: Client) => Promise<T>,
): Promise<T> {
  return withServer(testApp, async (baseUrl) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    })
    const client = new Client({ name: 'philo-tests', version: '0' })
    // The client transport exposes `sessionId` as a getter typed
    // `string | undefined`, which `exactOptionalPropertyTypes` refuses for the
    // interface's optional `sessionId?: string`. An SDK typing gap and nothing
    // more — the server transport declares the same name as a field and passes.
    await client.connect(transport as unknown as Transport)
    try {
      return await body(async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args })
        const [first] = result.content as { type: string; text: string }[]
        if (first?.type !== 'text') throw new Error(`${name} answered with no text content`)
        return { isError: result.isError === true, data: JSON.parse(first.text) as Record<string, unknown> }
      }, client)
    } finally {
      await client.close()
    }
  })
}

/**
 * An API key for the instance's account, created if there is none yet. A key
 * acts with its user's authority (ADR-0007), so every key needs one.
 */
async function agentKey(testApp: TestApp): ReturnType<typeof createApiKey> {
  const [existing] = await testApp.db.select({ id: users.id }).from(users).limit(1)
  const userId =
    existing?.id ??
    (await testApp.db.insert(users).values({ email: 'owner@example.com', passwordHash: 'unused', name: null, role: 'admin' }).returning({ id: users.id }))[0]?.id
  if (userId === undefined) throw new Error('no user to own the key')
  return await createApiKey(testApp.tenant, userId, 'Agent')
}

async function firstStageId(testApp: TestApp): Promise<number> {
  const [stage] = await testApp.db
    .select({ id: stages.id })
    .from(stages)
    .orderBy(asc(stages.position), asc(stages.id))
    .limit(1)
  if (stage === undefined) throw new Error('no stage was seeded')
  return stage.id
}

function jsonRpcPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  }
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
}

describe('mcp transport', () => {
  /** RFC 9728 §5.1 — what sends an OAuth client off to discover the AS. */
  const RESOURCE_METADATA = `resource_metadata="${TEST_PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp"`

  it('refuses a request with no credential and asks for a bearer one', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE))

    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe(`Bearer realm="philo", ${RESOURCE_METADATA}`)
    expect(await res.json()).toEqual({ error: 'unauthorized' })
  })

  it('names the credential as the problem when one was presented', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request(
      '/mcp',
      jsonRpcPost(INITIALIZE, { authorization: 'Bearer philo_not-a-real-key' }),
    )

    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe(
      `Bearer realm="philo", error="invalid_token", ${RESOURCE_METADATA}`,
    )
  })

  it('stops accepting a key the moment it is revoked', async () => {
    const testApp = await createTestApp()
    const { key, record } = await agentKey(testApp)
    const authorized = { authorization: `Bearer ${key}` }

    expect((await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE, authorized))).status).toBe(200)
    await revokeApiKey(testApp.tenant, 1, record.id)

    // Revocation is a row delete and this surface holds nothing between
    // requests, so there is no cached session for a key to outlive itself in.
    const after = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE, authorized))
    expect(after.status).toBe(401)
  })

  it('does not accept a cookie in place of a token', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const res = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE, { cookie: 'philo_session=x' }))

    expect(res.status).toBe(401)
  })

  it('names the API\'s issuer in its protected-resource metadata', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request('/.well-known/oauth-protected-resource/mcp')

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      resource: `${TEST_PUBLIC_BASE_URL}/mcp`,
      authorization_servers: [TEST_PUBLIC_BASE_URL],
      bearer_methods_supported: ['header'],
    })
  })

  it('forwards an operator token too, and the timeline records the person', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const operator = (await operatorAuth(testApp, 1)).replace(/^Bearer /, '')

    await withMcpClient(testApp, operator, async (call) => {
      const created = await call('create_lead', { name: 'Pat', email: 'pat@example.com' })
      expect(created.isError).toBe(false)
    })
    const [event] = await testApp.db.select().from(leadEvents).where(eq(leadEvents.type, 'created'))
    expect(event?.actor).toBe('user:1')
  })

  it('answers GET with 405 rather than holding a stream open', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    const res = await testApp.app.request('/mcp', {
      headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream' },
    })

    expect(res.status).toBe(405)
    expect(res.headers.get('Allow')).toBe('POST')
  })

  it('bounds the request body', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    const oversized = {
      ...INITIALIZE,
      params: { ...INITIALIZE.params, padding: 'x'.repeat(MAX_MCP_BODY_BYTES) },
    }
    const res = await testApp.app.request(
      '/mcp',
      jsonRpcPost(oversized, { authorization: `Bearer ${key}` }),
    )

    expect(res.status).toBe(413)
  })

  it('turns away an oversized body without a credential before reading it', async () => {
    const testApp = await createTestApp()
    const oversized = {
      ...INITIALIZE,
      params: { ...INITIALIZE.params, padding: 'x'.repeat(MAX_MCP_BODY_BYTES) },
    }
    const res = await testApp.app.request('/mcp', jsonRpcPost(oversized))

    expect(res.status).toBe(401)
  })

  it('keeps answers out of shared caches', async () => {
    const testApp = await createTestApp()
    const res = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE))

    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('serves every MVP tool', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    const names = await withMcpClient(testApp, key, async (_call, client) => {
      const { tools } = await client.listTools()
      return tools.map((tool) => tool.name).toSorted()
    })

    expect(names).toEqual(TOOL_NAMES)
  })
})

describe('mcp lead tools', () => {
  it('searches, reads and advances a lead end to end', async () => {
    const testApp = await createTestApp()
    const { key, record } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com', endorsements: 'Hazmat' })
    await submit(testApp, { name: 'Sam Cole', email: 'sam@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const found = await call('list_leads', { search: 'dana' })
      expect(found.data['total']).toBe(1)
      const [lead] = found.data['leads'] as { id: number; name: string }[]
      expect(lead?.name).toBe('Dana Reed')

      const detail = await call('get_lead', { leadId: lead?.id })
      const read = detail.data['lead'] as { fields: Record<string, unknown>; events: { type: string }[] }
      expect(read.fields['endorsements']).toBe('Hazmat')
      expect(read.events.map((event) => event.type)).toEqual(['created'])

      const stageList = await call('list_stages')
      const stagesRead = stageList.data['stages'] as { id: number; name: string }[]
      const target = stagesRead[1]
      expect(target).toBeDefined()

      const moved = await call('move_lead_stage', { leadId: lead?.id, stageId: target?.id })
      expect(moved.isError).toBe(false)
      expect((moved.data['lead'] as { stageName: string }).stageName).toBe(target?.name)
      // Nothing is sent unless the call asks — ADR-0019.
      expect(moved.data['stageEmail']).toEqual({ status: 'not_sent', reason: 'not_requested' })

      const noted = await call('add_lead_note', { leadId: lead?.id, note: 'Phone screen booked.' })
      const events = (noted.data['lead'] as { events: { type: string; actor: string }[] }).events
      expect(events.map((event) => event.type)).toEqual(['created', 'stage_changed', 'note_added'])
      // One identity per credential — a lead an agent moved is distinguishable.
      expect(events[1]?.actor).toBe(`api_key:${record.id}`)
    })
  })

  it('logs a contact, then finds and reads it by the timers — ADR-0014', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })
    await submit(testApp, { name: 'Sam Cole', email: 'sam@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const listed = await call('list_leads', { search: 'dana' })
      const [lead] = listed.data['leads'] as { id: number; stageEnteredAt: string; lastContactAt: string | null }[]
      expect(lead?.lastContactAt).toBeNull()
      expect(typeof lead?.stageEnteredAt).toBe('string')

      await call('add_lead_note', { leadId: lead?.id, note: 'Just a thought.' })
      const noted = await call('add_lead_note', { leadId: lead?.id, note: 'Called her.', contact: 'call' })
      expect(noted.isError).toBe(false)
      const contacted = noted.data['lead'] as { lastContactAt: string | null }
      expect(contacted.lastContactAt).not.toBeNull()

      const refused = await call('add_lead_note', { leadId: lead?.id, note: 'Later.', contact: 'call', contactedAt: '2999-01-01' })
      expect(refused.isError).toBe(true)
      expect(refused.data['error']).toBe('invalid_contacted_at')

      // Sam was never contacted, so a "no contact in an hour" filter finds only Sam.
      const quiet = await call('list_leads', { noContactOver: 1 })
      expect((quiet.data['leads'] as { name: string }[]).map((l) => l.name)).toEqual(['Sam Cole'])
      const byContact = await call('list_leads', { sort: 'lastContact' })
      expect((byContact.data['leads'] as { name: string }[]).map((l) => l.name)).toEqual(['Dana Reed', 'Sam Cole'])

      const timeline = await call('get_lead_timeline', { leadId: lead?.id, types: ['note_added'], limit: 1 })
      expect(timeline.isError).toBe(false)
      expect(timeline.data['total']).toBe(2)
      const [newest] = timeline.data['events'] as { payload: Record<string, unknown> }[]
      expect(newest?.payload).toMatchObject({ note: 'Called her.', contact: 'call' })
    })
  })

  it('defines typed fields, fills them from intake, and filters by them — ADR-0014', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const funnels = await call('list_funnels')
      const funnelId = (funnels.data['funnels'] as { id: number }[])[0]!.id
      const created = await call('create_field', {
        funnelId,
        key: 'years',
        label: 'Years of experience',
        type: 'number',
        intakeKeys: ['years_experience'],
      })
      expect(created.isError).toBe(false)
      const years = created.data['field'] as { id: number }
      await call('create_field', { funnelId, key: 'cdl', label: 'CDL', type: 'select', options: ['A', 'B'] })

      await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com', years_experience: '6' })
      await submit(testApp, { name: 'Sam Cole', email: 'sam@example.com', years_experience: 'some' })

      const listed = await call('list_leads', { fieldFilters: [{ key: 'years', gte: 5 }] })
      const [dana] = listed.data['leads'] as { id: number; name: string; fieldValues: Record<string, unknown> }[]
      expect(dana?.name).toBe('Dana Reed')
      expect(dana?.fieldValues).toEqual({ years: 6 })
      const flagged = await call('list_leads', { fieldIssues: true })
      expect((flagged.data['leads'] as { name: string }[]).map((l) => l.name)).toEqual(['Sam Cole'])

      const updated = await call('update_lead', { leadId: dana?.id, fieldValues: { cdl: 'A' } })
      expect((updated.data['lead'] as { fieldValues: Record<string, unknown> }).fieldValues).toEqual({ years: 6, cdl: 'A' })
      const refused = await call('update_lead', { leadId: dana?.id, fieldValues: { cdl: 'C' } })
      expect(refused.isError).toBe(true)
      expect(refused.data).toMatchObject({ error: 'invalid_field_value' })
      expect(JSON.stringify(refused.data)).toContain('cdl')

      const unknown = await call('list_leads', { fieldFilters: [{ key: 'pets', equals: 'cat' }] })
      expect(unknown.data['error']).toBe('unknown_field')

      const filled = await call('fill_field_from_intake', { funnelId, fieldId: years.id })
      expect(filled.data).toEqual({ filled: 0, issues: 0 })
    })
  })

  it('reports on a funnel — ADR-0031', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com', utm_source: 'ads' })

    await withMcpClient(testApp, key, async (call) => {
      const funnels = await call('list_funnels')
      const funnelId = (funnels.data['funnels'] as { id: number }[])[0]!.id
      const answer = await call('funnel_report', { funnelId, by: 'utm_source' })
      expect(answer.isError).toBe(false)
      const report = answer.data['report'] as { leads: number; breakdown: { groups: { value: string }[] } }
      expect(report.leads).toBe(1)
      expect(report.breakdown.groups.map((group) => group.value)).toEqual(['ads'])
      const refused = await call('funnel_report', { funnelId, from: '2026-11-10', to: '2026-11-01' })
      expect(refused.isError).toBe(true)
      expect(refused.data).toMatchObject({ error: 'invalid_range' })
    })
  })

  it('defines a screening checklist, records results, and filters by them — ADR-0014', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const funnels = await call('list_funnels')
      const funnelId = (funnels.data['funnels'] as { id: number }[])[0]!.id
      const created = await call('create_checklist_item', { funnelId, key: 'licence', question: 'Valid licence?' })
      expect(created.isError).toBe(false)
      const items = await call('list_checklist_items', { funnelId })
      expect((items.data['items'] as { key: string }[]).map((i) => i.key)).toEqual(['licence'])

      const [dana] = (await call('list_leads', { checklist: 'pending' })).data['leads'] as { id: number }[]
      const updated = await call('update_lead', { leadId: dana!.id, checklist: { licence: { result: 'flag', answer: 'Expired' } } })
      expect(updated.data['lead']).toMatchObject({ checklistStatus: 'flag', checklist: { licence: { result: 'flag', answer: 'Expired' } } })

      const flagged = await call('list_leads', { checks: [{ key: 'licence', result: 'flag' }] })
      expect((flagged.data['leads'] as { name: string }[]).map((l) => l.name)).toEqual(['Dana Reed'])
      const refused = await call('update_lead', { leadId: dana!.id, checklist: { pets: { result: 'pass' } } })
      expect(refused.data).toMatchObject({ error: 'invalid_checklist_item' })
      expect(JSON.stringify(refused.data)).toContain('pets')
    })
  })

  it('creates a rule disabled, previews it, and enables it against the count — ADR-0014', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const funnelId = ((await call('list_funnels')).data['funnels'] as { id: number }[])[0]!.id
      const [from, to] = ((await call('list_stages', { funnelId })).data['stages'] as { id: number }[]).map((s) => s.id)
      const created = await call('create_stage_rule', { funnelId, fromStageId: from, condition: 'no_contact', hours: 48, toStageId: to })
      const rule = created.data['rule'] as { id: number; enabled: boolean }
      expect(rule.enabled).toBe(false)
      // The refusal names the blocking rules, as the REST body does.
      const blocked = await call('delete_stage', { stageId: to })
      expect(blocked.data).toMatchObject({ error: 'stage_in_use', rules: [rule.id] })

      const preview = await call('preview_stage_rule', { funnelId, ruleId: rule.id })
      expect(preview.data).toMatchObject({ total: 0, leads: [] })
      const enabled = await call('enable_stage_rule', { funnelId, ruleId: rule.id, expectedCount: 0 })
      expect(enabled.data['rule']).toMatchObject({ enabled: true })

      const unconfirmed = await call('update_stage_rule', { funnelId, ruleId: rule.id, hours: 24 })
      expect(unconfirmed.data).toMatchObject({ error: 'expected_count_required' })
      const off = await call('update_stage_rule', { funnelId, ruleId: rule.id, enabled: false })
      expect(off.data['rule']).toMatchObject({ enabled: false })
      expect((await call('list_stage_rules', { funnelId })).data['rules']).toHaveLength(1)
      expect((await call('delete_stage_rule', { funnelId, ruleId: rule.id })).data).toEqual({ rules: [] })
    })
  })

  it('takes field and checklist conditions on a rule, and names the rules in refusals — ADR-0016', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const funnelId = ((await call('list_funnels')).data['funnels'] as { id: number }[])[0]!.id
      const [a, b] = ((await call('list_stages', { funnelId })).data['stages'] as { id: number }[]).map((s) => s.id)
      const field = await call('create_field', { funnelId, key: 'years', label: 'Years', type: 'number' })
      expect(field.isError).toBe(false)
      const answers = [{ field: 'years', op: 'lt', value: 2 }]
      const forth = await call('create_stage_rule', { funnelId, fromStageId: a, toStageId: b, answers })
      const rule = forth.data['rule'] as { id: number; condition: unknown; hours: unknown; answers: unknown }
      expect(rule).toMatchObject({ condition: null, hours: null, answers })
      const back = await call('create_stage_rule', { funnelId, fromStageId: b, toStageId: a, answers: [{ field: 'years', op: 'set' }] })
      const backId = (back.data['rule'] as { id: number }).id

      expect((await call('preview_stage_rule', { funnelId, ruleId: rule.id, answers: [{ field: 'years', op: 'empty' }] })).data).toMatchObject({ total: 0 })
      expect((await call('enable_stage_rule', { funnelId, ruleId: rule.id, expectedCount: 0 })).isError).toBe(false)
      const loop = await call('enable_stage_rule', { funnelId, ruleId: backId, expectedCount: 0 })
      expect(loop.isError).toBe(true)
      expect(loop.data).toMatchObject({ error: 'rule_cycle', rules: [rule.id, backId] })

      const fieldId = (field.data['field'] as { id: number }).id
      expect((await call('delete_field', { funnelId, fieldId })).data).toMatchObject({ error: 'field_in_use', rules: [rule.id, backId] })
      const wrong = await call('create_stage_rule', { funnelId, fromStageId: a, toStageId: b, answers: [{ field: 'years', op: 'before', value: '2027-01-01' }] })
      expect(wrong.data).toMatchObject({ error: 'invalid_answers' })

      const item = await call('create_checklist_item', { funnelId, key: 'licence_ok', question: 'Licence checked?' })
      const itemId = (item.data['item'] as { id: number }).id
      const checked = await call('create_stage_rule', {
        funnelId,
        fromStageId: a,
        toStageId: b,
        answers: [{ checklist: 'flag' }, { check: 'licence_ok', result: 'flag' }],
      })
      const checkedId = (checked.data['rule'] as { id: number }).id
      expect(checked.data['rule']).toMatchObject({ answers: [{ checklist: 'flag' }, { check: 'licence_ok', result: 'flag' }] })
      expect((await call('delete_checklist_item', { funnelId, itemId })).data).toMatchObject({ error: 'checklist_item_in_use', rules: [checkedId] })
    })
  })

  it('reads the spam quarantine only when asked, and refuses a date it cannot parse', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })
    await submit(testApp, { name: 'Bot', email: 'bot@example.com', [HONEYPOT_FIELD]: 'filled' })

    await withMcpClient(testApp, key, async (call) => {
      const funnel = await call('list_leads')
      expect(funnel.data['total']).toBe(1)

      const quarantine = await call('list_leads', { spam: true })
      expect((quarantine.data['leads'] as { name: string }[])[0]?.name).toBe('Bot')

      // Dropping an unparseable bound would quietly widen the list instead.
      const refused = await call('list_leads', { createdAfter: 'last tuesday' })
      expect(refused.isError).toBe(true)
      expect(refused.data['error']).toBe('invalid_date')
    })
  })

  it('reads a date-only createdBefore as the end of that day in the business time zone', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })
    await testApp.db.update(leads).set({ createdAt: new Date('2026-12-02T03:00:00.000Z') })

    await withMcpClient(testApp, key, async (call) => {
      // UTC: the lead came in on Dec 2.
      const utc = await call('list_leads', { createdAfter: '2026-12-01', createdBefore: '2026-12-01' })
      expect(utc.data['total']).toBe(0)
      expect((await call('list_leads', { createdAfter: '2026-12-02', createdBefore: '2026-12-02' })).data['total']).toBe(1)

      // New York: 03:00Z on Dec 2 is still the evening of Dec 1.
      await writeTimezone(testApp.db, 'America/New_York')
      const local = await call('list_leads', { createdAfter: '2026-12-01', createdBefore: '2026-12-01' })
      expect(local.data['total']).toBe(1)

      const notADay = await call('list_leads', { createdBefore: '2026-02-30' })
      expect(notADay.isError).toBe(true)
      expect(notADay.data['error']).toBe('invalid_date')
    })
  })

  it('refuses answers nested deeper than the search index can walk', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    let deep: Record<string, unknown> = { bottom: true }
    for (let level = 0; level < MAX_FIELD_DEPTH; level += 1) deep = { nested: deep }

    await withMcpClient(testApp, key, async (call) => {
      const answer = await call('create_lead', { phone: '555-0100', fields: deep })

      expect(answer.isError).toBe(true)
      expect(answer.data).toEqual({ error: 'invalid_fields' })
      expect(await testApp.db.select({ id: leads.id }).from(leads)).toHaveLength(0)
    })
  })

  it('reports a refused call as an error result rather than a protocol failure', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const [lead] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      const answer = await call('move_lead_stage', { leadId: lead?.id, stageId: 9_999 })

      expect(answer.isError).toBe(true)
      expect(answer.data).toEqual({ error: 'invalid_stage' })
    })
  })

  it('files a lead that was never submitted, and sends nothing for it', async () => {
    const onLeadCreated = vi.fn<(lead: CreatedLead) => void>()
    const testApp = await createTestApp({ onLeadCreated })
    await setupAdmin(testApp)
    await configureEmail(testApp)
    const { key, record } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const created = await call('create_lead', {
        name: 'Dana Reed',
        email: 'Dana@Example.com',
        source: 'Phone screen',
        fields: { years_experience: '6', equipment: 'Dry van' },
      })

      expect(created.isError).toBe(false)
      const lead = created.data['lead'] as {
        id: number
        email: string
        source: string
        formId: number | null
        isSpam: boolean
        stageId: number
        fields: Record<string, unknown>
        events: { type: string; actor: string; payload: Record<string, unknown> }[]
      }
      // Lowercased like every other write of this column.
      expect(lead.email).toBe('dana@example.com')
      expect(lead.source).toBe('Phone screen')
      expect(lead.formId).toBeNull()
      expect(lead.isSpam).toBe(false)
      expect(lead.stageId).toBe(await firstStageId(testApp))
      expect(lead.fields['years_experience']).toBe('6')
      expect(lead.events).toHaveLength(1)
      expect(lead.events[0]?.type).toBe('created')
      expect(lead.events[0]?.actor).toBe(`api_key:${record.id}`)

      // The write reaches the search index like any other — one code path, but
      // the only one that inserts a lead without going through intake.
      const found = await call('list_leads', { search: 'dry van' })
      expect((found.data['leads'] as { id: number }[]).map((row) => row.id)).toEqual([lead.id])
    })

    // The acknowledgment thanks a person for a submission, and there was none.
    expect(onLeadCreated).not.toHaveBeenCalled()

    // And withholding the hook is not the whole guarantee: the boot sweep reaches
    // every recent lead with nothing sent against it, so without a durable mark
    // on the timeline the next restart would send both emails after all.
    const sender = recordingSender()
    const swept = await sweepUnsentEmails({
      tenant: testApp.tenant,
      createSender: sender.factory,
      retry: { maxAttempts: 1, jitterRatio: 0 },
    })

    expect(swept).toBe(1)
    expect(sender.sent).toEqual([])
  })

  it('refuses a lead nobody could answer', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const answer = await call('create_lead', { name: 'Dana Reed' })

      expect(answer.isError).toBe(true)
      expect(answer.data).toEqual({ error: 'email_or_phone_required' })
      expect(await testApp.db.select({ id: leads.id }).from(leads)).toHaveLength(0)
    })
  })

  it('files a lead under a named stage and refuses one that does not exist', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const stageList = await call('list_stages')
      const target = (stageList.data['stages'] as { id: number }[])[2]

      const created = await call('create_lead', { phone: '555-0100', stageId: target?.id })
      expect((created.data['lead'] as { stageId: number }).stageId).toBe(target?.id)

      const refused = await call('create_lead', { phone: '555-0101', stageId: 9_999 })
      expect(refused.isError).toBe(true)
      expect(refused.data).toEqual({ error: 'invalid_stage' })
    })
  })

  it('patches contact details, clearing only what is sent as null', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com', phone: '555-0100' })

    await withMcpClient(testApp, key, async (call) => {
      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)

      const patched = await call('update_lead', { leadId: row?.id, phone: null })
      const lead = patched.data['lead'] as { name: string; email: string; phone: string | null }
      expect(lead.phone).toBeNull()
      expect(lead.name).toBe('Dana Reed')
      expect(lead.email).toBe('dana@example.com')

      // The one edit that would leave nobody to answer.
      const refused = await call('update_lead', { leadId: row?.id, email: null })
      expect(refused.isError).toBe(true)
      expect(refused.data).toEqual({ error: 'email_or_phone_required' })
    })
  })

  it('merges details by key, and the timeline names keys but not values', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      await call('update_lead', { leadId: row?.id, details: { start_date: 'Nov 2', licence: 'X123' } })
      const patched = await call('update_lead', { leadId: row?.id, details: { licence: null } })
      const lead = patched.data['lead'] as { details: Record<string, unknown> }
      expect(lead.details).toEqual({ start_date: 'Nov 2' })
    })
    const changes = await testApp.db.select().from(leadEvents).where(eq(leadEvents.type, 'details_changed'))
    expect(changes.map((event) => event.payload)).toEqual(['{"keys":["licence","start_date"]}', '{"keys":["licence"]}'])
    expect(changes.every((event) => event.actor.startsWith('api_key:'))).toBe(true)
  })

  it('attaches, fetches and removes a file', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })
    const bytes = Buffer.from('%PDF-1.7 offer letter')

    await withMcpClient(testApp, key, async (call, client) => {
      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      const added = await call('add_lead_attachment', {
        leadId: row?.id,
        filename: 'offer.pdf',
        contentType: 'application/pdf',
        data: bytes.toString('base64'),
      })
      expect(added.isError).toBe(false)
      const [attachment] = (added.data['lead'] as { attachments: { id: number; filename: string }[] }).attachments
      expect(attachment?.filename).toBe('offer.pdf')

      const fetched = await client.callTool({
        name: 'get_lead_attachment',
        arguments: { leadId: row?.id, attachmentId: attachment?.id },
      })
      expect(fetched.content).toEqual([
        {
          type: 'resource',
          resource: {
            uri: `philo://leads/${row?.id}/attachments/${attachment?.id}`,
            mimeType: 'application/pdf',
            blob: bytes.toString('base64'),
          },
        },
      ])

      const removed = await call('remove_lead_attachment', { leadId: row?.id, attachmentId: attachment?.id })
      expect((removed.data['lead'] as { attachments: unknown[] }).attachments).toEqual([])

      const gone = await call('get_lead_attachment', { leadId: row?.id, attachmentId: attachment?.id })
      expect(gone).toEqual({ isError: true, data: { error: 'attachment_not_found' } })
    })
  })

  it('deletes a lead for good, and says so when it is already gone', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call, client) => {
      const { tools } = await client.listTools()
      const tool = tools.find((candidate) => candidate.name === 'delete_lead')
      expect(tool?.annotations?.destructiveHint).toBe(true)
      expect(tool?.description).toContain('cannot be undone')

      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      expect(await call('delete_lead', { leadId: row?.id })).toEqual({ isError: false, data: { deleted: row?.id } })
      expect(await testApp.db.select().from(leads)).toEqual([])
      expect(await testApp.db.select().from(leadEvents)).toEqual([])

      expect(await call('delete_lead', { leadId: row?.id })).toEqual({ isError: true, data: { error: 'not_found' } })
    })
  })

  it('does not let a note through that the timeline could not hold', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      const answer = await call('add_lead_note', { leadId: row?.id, note: '   ' })

      expect(answer.isError).toBe(true)
      expect(
        await testApp.db.select().from(leadEvents).where(eq(leadEvents.type, 'note_added')),
      ).toHaveLength(0)
    })
  })
})

describe('mcp stage tools', () => {
  type Stage = { id: number; name: string; position: number; isTerminal: boolean; leadCount: number }

  it('creates, renames, reorders and deletes a stage end to end', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const created = await call('create_stage', { name: 'Road test', isTerminal: false })
      expect(created.isError).toBe(false)
      const stage = created.data['stage'] as Stage
      expect(stage).toMatchObject({ name: 'Road test', isTerminal: false, leadCount: 0 })

      const renamed = await call('update_stage', { stageId: stage.id, name: 'Road test booked', isTerminal: true })
      expect(renamed.data['stage']).toMatchObject({ id: stage.id, name: 'Road test booked', isTerminal: true })

      const before = (await call('list_stages')).data['stages'] as Stage[]
      expect(before.at(-1)?.id).toBe(stage.id)
      const order = [stage.id, ...before.filter((s) => s.id !== stage.id).map((s) => s.id)]
      const reordered = await call('reorder_stages', { stageIds: order })
      expect((reordered.data['stages'] as Stage[]).map((s) => s.id)).toEqual(order)

      const deleted = await call('delete_stage', { stageId: stage.id })
      expect(deleted.isError).toBe(false)
      expect((deleted.data['stages'] as Stage[]).map((s) => s.id)).toEqual(order.slice(1))
    })
  })

  it('sets and clears the field a stage asks for on entry — ADR-0024', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const funnelId = ((await call('list_funnels')).data['funnels'] as { id: number }[])[0]!.id
      const field = (
        await call('create_field', { funnelId, key: 'close_reason', label: 'Close reason', type: 'select', options: ['No CDL'] })
      ).data['field'] as { id: number }
      const closed = ((await call('list_stages')).data['stages'] as (Stage & { askFieldId: number | null })[]).at(-1)!
      expect(closed.askFieldId).toBeNull()

      const set = await call('update_stage', { stageId: closed.id, askFieldId: field.id })
      expect(set.data['stage']).toMatchObject({ id: closed.id, askFieldId: field.id })
      const refused = await call('update_stage', { stageId: closed.id, askFieldId: 9999 })
      expect(refused.isError).toBe(true)
      expect(refused.data).toEqual({ error: 'invalid_ask_field' })
      const cleared = await call('update_stage', { stageId: closed.id, askFieldId: null })
      expect(cleared.data['stage']).toMatchObject({ askFieldId: null })
    })
  })

  it('refuses a name the board could not show', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const blank = await call('create_stage', { name: '   ' })
      expect(blank.isError).toBe(true)
      expect(blank.data).toEqual({ error: 'invalid_name' })

      const stageId = await firstStageId(testApp)
      const rename = await call('update_stage', { stageId, name: '   ' })
      expect(rename.data).toEqual({ error: 'invalid_name' })

      const missing = await call('update_stage', { stageId: 9_999, name: 'Ghost' })
      expect(missing.data).toEqual({ error: 'not_found' })
    })
  })

  it('refuses a partial order and moves nothing', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const before = (await call('list_stages')).data['stages'] as Stage[]
      const partial = await call('reorder_stages', { stageIds: before.slice(1).map((s) => s.id) })
      expect(partial.isError).toBe(true)
      expect(partial.data).toEqual({ error: 'invalid_order' })

      const after = (await call('list_stages')).data['stages'] as Stage[]
      expect(after.map((s) => s.id)).toEqual(before.map((s) => s.id))
    })
  })

  it('will not delete a stage holding a lead, or the last stage', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const occupied = await call('delete_stage', { stageId: await firstStageId(testApp) })
      expect(occupied.isError).toBe(true)
      expect(occupied.data).toEqual({ error: 'stage_not_empty' })

      await testApp.db.delete(leads)
      const all = (await call('list_stages')).data['stages'] as Stage[]
      for (const stage of all.slice(1)) {
        expect((await call('delete_stage', { stageId: stage.id })).isError).toBe(false)
      }
      const last = await call('delete_stage', { stageId: all[0]?.id })
      expect(last.data).toEqual({ error: 'last_stage' })
    })
  })
})

describe('mcp funnel tools', () => {
  it('creates a funnel and works its stages, templates and leads by funnelId', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const created = await call('create_funnel', { name: 'Owner-operators' })
      expect(created.isError).toBe(false)
      const funnel = created.data['funnel'] as { id: number; forms: { intakeUrl: string }[] }
      expect(funnel.forms).toHaveLength(1)

      const listed = (await call('list_funnels')).data['funnels'] as { id: number; isDefault: boolean }[]
      expect(listed.map((f) => [f.id, f.isDefault])).toEqual([
        [1, true],
        [funnel.id, false],
      ])

      const stage = await call('create_stage', { funnelId: funnel.id, name: 'Lease review' })
      expect(stage.isError).toBe(false)
      const defaults = (await call('list_stages')).data['stages'] as { name: string }[]
      expect(defaults.map((s) => s.name)).not.toContain('Lease review')

      await call('update_email_template', { funnelId: funnel.id, trigger: 'new_lead_ack', subject: 'Hi from {{funnel.name}}' })
      const preview = await call('preview_email_template', { funnelId: funnel.id, trigger: 'new_lead_ack' })
      expect((preview.data['preview'] as { subject: string }).subject).toBe('Hi from Owner-operators')
      expect((await getEmailTemplate(testApp.tenant, 1, 'new_lead_ack'))?.subject).toBe('Thanks for getting in touch')

      const lead = await call('create_lead', { email: 'pat@example.com', funnelId: funnel.id })
      expect((lead.data['lead'] as { funnelId: number }).funnelId).toBe(funnel.id)

      const updated = await call('update_funnel', { funnelId: funnel.id, notifyRecipients: ['ops@example.com'] })
      expect((updated.data['funnel'] as { notifyRecipients: string[] }).notifyRecipients).toEqual(['ops@example.com'])

      const refused = await call('delete_funnel', { funnelId: funnel.id })
      expect(refused.data['error']).toBe('funnel_not_empty')
    })
  })
})

describe('mcp webhook tools', () => {
  it('registers, lists and deletes a webhook, handing the secret over once', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const created = await call('create_webhook', { url: 'https://hooks.example.com/', events: ['lead.created'] })
      expect(created.isError).toBe(false)
      expect(created.data['secret']).toMatch(/^whsec_/)
      const { id } = created.data['webhook'] as { id: number }

      const listed = await call('list_webhooks')
      expect(JSON.stringify(listed.data)).not.toContain(created.data['secret'] as string)

      const refused = await call('create_webhook', { url: 'ftp://files.example.com/' })
      expect(refused.data['error']).toBe('invalid_url')

      const updated = await call('update_webhook', {
        webhookId: id,
        authHeader: { name: 'Authorization', value: 'Bearer tok_mcp' },
      })
      expect(updated.data['webhook']).toMatchObject({ id, authHeaderName: 'Authorization' })
      expect(JSON.stringify((await call('list_webhooks')).data)).not.toContain('tok_mcp')
      const reserved = await call('update_webhook', { webhookId: id, authHeader: { name: 'Host', value: 'x' } })
      expect(reserved.data['error']).toBe('invalid_auth_header')
      const cleared = await call('update_webhook', { webhookId: id, authHeader: null })
      expect(cleared.data['webhook']).toMatchObject({ authHeaderName: null })

      expect((await call('delete_webhook', { webhookId: id })).isError).toBe(false)
      expect((await call('delete_webhook', { webhookId: id })).data['error']).toBe('not_found')
    })
  })
})

describe('mcp saved view tools — ADR-0024', () => {
  it('saves, changes, lists and deletes a view as the key’s user', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const created = await call('create_view', { name: 'Overdue', query: 'next:overdue', sort: 'nextStep', order: 'asc' })
      expect(created.isError).toBe(false)
      const view = created.data['view'] as { id: number; shared: boolean; canEdit: boolean }
      expect(view).toMatchObject({ shared: false, canEdit: true })

      const updated = await call('update_view', { viewId: view.id, query: 'next:due', shared: true })
      expect(updated.data['view']).toMatchObject({ name: 'Overdue', query: 'next:due', shared: true })
      expect((await call('list_views')).data['views']).toEqual([expect.objectContaining({ id: view.id })])

      expect((await call('create_view', { name: 'Bad', order: 'asc' })).data['error']).toBe('invalid_sort')
      expect((await call('delete_view', { viewId: view.id })).isError).toBe(false)
      expect((await call('delete_view', { viewId: view.id })).data['error']).toBe('view_not_found')
    })
  })
})

describe('mcp email template tools', () => {
  it('edits a template and previews it without saving', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)

    await withMcpClient(testApp, key, async (call) => {
      const listed = await call('list_email_templates')
      expect((listed.data['templates'] as unknown[]).length).toBe(2)

      const saved = await call('update_email_template', {
        trigger: 'new_lead_ack',
        subject: 'Thanks, {{lead.name}}',
      })
      expect(saved.isError).toBe(false)
      expect((saved.data['template'] as { subject: string }).subject).toBe('Thanks, {{lead.name}}')

      const fetched = await call('get_email_template', { trigger: 'new_lead_ack' })
      expect((fetched.data['template'] as { subject: string }).subject).toBe('Thanks, {{lead.name}}')

      // A draft renders against the built-in sample and changes nothing.
      const preview = await call('preview_email_template', {
        trigger: 'new_lead_ack',
        subject: 'Hello {{lead.name}}',
      })
      const rendered = preview.data['preview'] as { subject: string; leadId: number | null }
      expect(rendered.subject).toBe('Hello Sample Applicant')
      expect(rendered.leadId).toBeNull()
      expect((await getEmailTemplate(testApp.tenant, 1, 'new_lead_ack'))?.subject).toBe('Thanks, {{lead.name}}')
    })
  })

  it('refuses source that does not compile, and says what is wrong with it', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    const before = (await getEmailTemplate(testApp.tenant, 1, 'new_lead_notify'))?.body

    await withMcpClient(testApp, key, async (call) => {
      const answer = await call('update_email_template', {
        trigger: 'new_lead_notify',
        body: '{{#if lead.name}}unclosed',
      })

      expect(answer.isError).toBe(true)
      expect(answer.data['error']).toBe('invalid_body_template')
      expect(typeof answer.data['detail']).toBe('string')
    })

    expect((await getEmailTemplate(testApp.tenant, 1, 'new_lead_notify'))?.body).toBe(before)
  })

  it('previews against a real lead when one is named', async () => {
    const testApp = await createTestApp()
    const { key } = await agentKey(testApp)
    await submit(testApp, { name: 'Dana Reed', email: 'dana@example.com' })

    await withMcpClient(testApp, key, async (call) => {
      const [row] = await testApp.db.select({ id: leads.id }).from(leads).limit(1)
      const preview = await call('preview_email_template', {
        trigger: 'new_lead_ack',
        subject: 'Hello {{lead.name}}',
        leadId: row?.id,
      })

      const rendered = preview.data['preview'] as { subject: string; leadId: number | null }
      expect(rendered.subject).toBe('Hello Dana Reed')
      expect(rendered.leadId).toBe(row?.id)
    })
  })
})

describe('roles — ADR-0012', () => {
  /** A user-role account's API key. */
  async function userKey(testApp: TestApp): Promise<string> {
    await agentKey(testApp) // the instance's admin comes first
    const [row] = await testApp.db
      .insert(users)
      .values({ email: 'worker@example.com', passwordHash: 'unused', name: 'Worker', role: 'user' })
      .returning({ id: users.id })
    return (await createApiKey(testApp.tenant, row!.id, 'Worker agent')).key
  }

  /** Arguments every tool's schema accepts, so a call reaches the API. */
  const ARGS: Record<string, Record<string, unknown>> = {
    list_leads: {},
    get_lead: { leadId: 1 },
    get_lead_timeline: { leadId: 1 },
    list_fields: { funnelId: 1 },
    create_field: { funnelId: 1, key: 'years', label: 'Years', type: 'number' },
    update_field: { funnelId: 1, fieldId: 1, label: 'Years' },
    reorder_fields: { funnelId: 1, fieldIds: [1] },
    delete_field: { funnelId: 1, fieldId: 1 },
    fill_field_from_intake: { funnelId: 1, fieldId: 1 },
    set_form_page: { formId: 1, definition: null },
    get_form: { formId: 1 },
    list_checklist_items: { funnelId: 1 },
    create_checklist_item: { funnelId: 1, key: 'licence', question: 'Licence?' },
    update_checklist_item: { funnelId: 1, itemId: 1, question: 'Licence?' },
    reorder_checklist_items: { funnelId: 1, itemIds: [1] },
    delete_checklist_item: { funnelId: 1, itemId: 1 },
    list_stage_rules: { funnelId: 1 },
    create_stage_rule: { funnelId: 1, fromStageId: 1, condition: 'time_in_stage', hours: 24, toStageId: 2 },
    preview_stage_rule: { funnelId: 1, ruleId: 1 },
    enable_stage_rule: { funnelId: 1, ruleId: 1, expectedCount: 0 },
    update_stage_rule: { funnelId: 1, ruleId: 1, enabled: false },
    delete_stage_rule: { funnelId: 1, ruleId: 1 },
    create_lead: { name: 'Pat', email: 'pat@example.com' },
    update_lead: { leadId: 1, name: 'Pat' },
    move_lead_stage: { leadId: 1, stageId: 1 },
    preview_stage_email: { leadId: 1, stageId: 1 },
    preview_bulk_action: { leadIds: [1], action: { type: 'move', stageId: 1 } },
    apply_bulk_action: { items: [{ leadId: 1, hash: 'x' }], action: { type: 'move', stageId: 1 } },
    get_lead_thread: { leadId: 1 },
    send_message: { leadId: 1, subject: 'Hi', body: 'Hello' },
    send_chat_message: { leadId: 1, channel: 'telegram', body: 'Hello' },
    list_lead_channels: { leadId: 1 },
    get_lead_sequence: { leadId: 1 },
    list_booking_types: {},
    get_lead_booking_links: { leadId: 1 },
    get_lead_portal_link: { leadId: 1 },
    issue_lead_portal_link: { leadId: 1 },
    list_lead_bookings: { leadId: 1 },
    get_lead_visits: { leadId: 1 },
    list_chats: {},
    get_chat: { chatId: 1 },
    get_desk: {},
    cancel_booking: { bookingId: 1 },
    stop_lead_sequence: { leadId: 1 },
    get_stage_sequence: { stageId: 1 },
    import_email: { leadId: 1, eml: 'From: a@example.com\r\nSubject: Hi\r\n\r\nHello' },
    list_unmatched_messages: {},
    assign_message: { messageId: 1, leadId: 1 },
    discard_message: { messageId: 1 },
    draft_message: { leadId: 1, subject: 'Hi', body: 'Hello' },
    update_draft: { messageId: 1, body: 'Hello' },
    show_lead: { leadId: 1 },
    discard_draft: { messageId: 1 },
    add_lead_note: { leadId: 1, note: 'hi' },
    add_lead_attachment: { leadId: 1, filename: 'a.txt', data: 'aGk=' },
    get_lead_attachment: { leadId: 1, attachmentId: 1 },
    remove_lead_attachment: { leadId: 1, attachmentId: 1 },
    delete_lead: { leadId: 999 },
    list_stages: {},
    create_stage: { name: 'Screening' },
    update_stage: { stageId: 1, name: 'Renamed' },
    reorder_stages: { stageIds: [1] },
    delete_stage: { stageId: 1 },
    set_stage_sequence: { stageId: 1, enabled: false },
    preview_stage_sequence: { stageId: 1 },
    list_email_templates: {},
    funnel_report: { funnelId: 1 },
    get_email_template: { trigger: 'new_lead_ack' },
    update_email_template: { trigger: 'new_lead_ack', subject: 'Hi' },
    preview_email_template: { trigger: 'new_lead_ack' },
    delete_email_template: { trigger: 'stage_changed:2' },
    list_funnels: {},
    create_funnel: { name: 'Sales' },
    update_funnel: { funnelId: 1, name: 'Renamed' },
    delete_funnel: { funnelId: 1 },
    list_webhooks: {},
    create_webhook: { url: 'https://hooks.example.com/x' },
    update_webhook: { webhookId: 1, authHeader: null },
    test_webhook: { webhookId: 1 },
    delete_webhook: { webhookId: 1 },
    list_conversion_connections: { funnelId: 1 },
    create_conversion_connection: { funnelId: 1, provider: 'meta', config: { datasetId: '1' } },
    update_conversion_connection: { funnelId: 1, connectionId: 1, enabled: false },
    test_conversion_connection: { funnelId: 1, connectionId: 1 },
    delete_conversion_connection: { funnelId: 1, connectionId: 1 },
    suppress_conversions: { email: 'opt-out@example.com' },
    list_conversion_suppressions: {},
    delete_conversion_suppression: { suppressionId: 1 },
    list_views: {},
    create_view: { name: 'Mine' },
    update_view: { viewId: 1, name: 'Renamed' },
    delete_view: { viewId: 1 },
  }

  it('lists a user only the tools a user can call', async () => {
    const testApp = await createTestApp()
    const names = await withMcpClient(testApp, await userKey(testApp), async (_call, client) =>
      (await client.listTools()).tools.map((tool) => tool.name).toSorted(),
    )
    expect(names).toEqual(TOOL_NAMES.filter((name) => !ADMIN_TOOLS.has(name)))
  })

  it("refuses a user's call to an admin tool by name", async () => {
    const testApp = await createTestApp()
    const result = await withMcpClient(testApp, await userKey(testApp), async (_call, client) =>
      client.callTool({ name: 'list_webhooks', arguments: {} }).catch((error: unknown) => ({ thrown: error })),
    )
    // Unknown to this server: either an error result or a protocol error, never data.
    if ('thrown' in result) expect(result.thrown).toBeInstanceOf(Error)
    else expect(result.isError).toBe(true)
  })

  it('tags exactly the tools whose API calls need an admin', async () => {
    // A server built as if for an admin, holding a user's key: what a session
    // would see if the role changed between tools/list and the call. Every
    // admin tool must come back as the API's 403 and no other tool may.
    const testApp = await createTestApp()
    const key = await userKey(testApp)
    const philo = createPhiloClient({
      baseUrl: TEST_PUBLIC_BASE_URL,
      fetch: (input, init) => testApp.app.request(input, init),
      accessToken: () => key,
    })
    const server = createMcpServer(philo, 'admin')
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'philo-tests', version: '0' })
    await client.connect(clientSide)
    try {
      expect(Object.keys(ARGS).toSorted()).toEqual(TOOL_NAMES)
      const adminRequired: string[] = []
      for (const [name, args] of Object.entries(ARGS)) {
        const result = await client.callTool({ name, arguments: args })
        const [first] = result.content as { type: string; text: string }[]
        if (result.isError === true && first?.text.includes('"admin_required"')) adminRequired.push(name)
      }
      expect(adminRequired.toSorted()).toEqual([...ADMIN_TOOLS].toSorted())
    } finally {
      await client.close()
      await server.close()
    }
  })

  it('lists an admin every tool', async () => {
    const testApp = await createTestApp()
    const names = await withMcpClient(testApp, (await agentKey(testApp)).key, async (_call, client) =>
      (await client.listTools()).tools.map((tool) => tool.name).toSorted(),
    )
    expect(names).toEqual(TOOL_NAMES)
  })

  it('refuses a key whose account has no access, as the API does', async () => {
    const testApp = await createTestApp()
    const key = await userKey(testApp)
    await testApp.db.update(users).set({ role: null }).where(eq(users.email, 'worker@example.com'))
    const res = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE, { authorization: `Bearer ${key}` }))
    expect(res.status).toBe(401)
  })
})

describe('external IdP with role scopes — ADR-0012', () => {
  const ISSUER = 'https://idp.example.com/realms/philo'
  const RESOURCE_METADATA = `resource_metadata="${TEST_PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp"`
  let privateKey: CryptoKey
  let idp: ExternalIdp

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256')
    privateKey = pair.privateKey
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }
    idp = {
      issuer: ISSUER,
      audience: ['philo-mcp'],
      clientId: 'philo-web',
      agentClientIds: ['some-agent'],
      scope: 'openid email profile crm:user crm:admin',
      resource: [],
      roles: { userScope: 'crm:user', adminScope: 'crm:admin' },
      agentScope: 'crm:user offline_access',
      keys: createLocalJWKSet({ keys: [jwk] }),
      userinfoEndpoint: async () => undefined,
    }
  })

  const token = (scope: string) =>
    new SignJWT({ azp: 'some-agent', scope, email: 'owner@example.com', email_verified: true })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('philo-mcp')
      .setSubject('owner-sub')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey)

  it.each([
    ['the configured agent scope', () => ({ externalIdp: idp }), ['crm:user', 'offline_access']],
    ['the configured agent scope to any agent client', () => ({ externalIdp: { ...idp, agentClientIds: '*' as const } }), ['crm:user', 'offline_access']],
    ['mcp for the built-in IdP', () => ({}), ['mcp']],
    ['mcp for an external IdP that configured none, as before', () => ({ externalIdp: { ...idp, roles: undefined, agentScope: undefined } }), ['mcp']],
  ])('advertises %s in its protected-resource metadata', async (_label, options, scopes) => {
    const testApp = await createTestApp(options())
    const res = await testApp.app.request('/.well-known/oauth-protected-resource/mcp')
    expect(((await res.json()) as { scopes_supported: string[] }).scopes_supported).toEqual(scopes)
  })

  it("passes the API's insufficient_scope 403 through with its challenge", async () => {
    const testApp = await createTestApp({ externalIdp: idp })
    const res = await testApp.app.request('/mcp', jsonRpcPost(INITIALIZE, { authorization: `Bearer ${await token('openid')}` }))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'insufficient_scope' })
    expect(res.headers.get('WWW-Authenticate')).toBe(
      `Bearer realm="philo", error="insufficient_scope", scope="crm:user", ${RESOURCE_METADATA}`,
    )
  })

  it("lists an admin's agent holding only the user scope the user's tools", async () => {
    const testApp = await createTestApp({ externalIdp: idp })
    // The person is an admin; this agent asked for less.
    await testApp.app.request('/api/v1/auth/session', { headers: { authorization: `Bearer ${await token('crm:admin')}` } })
    const names = await withMcpClient(testApp, await token('crm:user'), async (_call, client) =>
      (await client.listTools()).tools.map((tool) => tool.name).toSorted(),
    )
    expect(names).toEqual(TOOL_NAMES.filter((name) => !ADMIN_TOOLS.has(name)))
    expect(await testApp.db.select({ role: users.role }).from(users)).toEqual([{ role: 'admin' }])
  })
})
