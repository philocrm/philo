import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createPhiloClient } from '@philo/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { funnelFields, leads, stages } from '../../../packages/server/src/db/schema.ts'
import { asc, eq } from 'drizzle-orm'
import {
  cleanupTestApps,
  configureEmail,
  createTestApp,
  setupAdmin,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createMcpServer } from '../src/tools.ts'

afterEach(async () => {
  await cleanupTestApps()
})

const CARD = 'ui://philo/card.html'
const CARD_TOOLS = ['draft_message', 'preview_stage_rule', 'show_lead', 'update_draft']

interface Answer {
  isError?: boolean
  content: { text: string }[]
  _meta?: Record<string, Record<string, unknown>>
}

async function withServer<T>(
  body: (client: Client, testApp: TestApp, call: (name: string, args: Record<string, unknown>) => Promise<{ data: any; extra: any }>) => Promise<T>,
): Promise<T> {
  const testApp = await createTestApp()
  await configureEmail(testApp)
  const authorization = await setupAdmin(testApp)
  const philo = createPhiloClient({
    baseUrl: TEST_PUBLIC_BASE_URL,
    fetch: (input, init) => testApp.app.request(input, init),
    accessToken: () => authorization.replace('Bearer ', ''),
  })
  const server = createMcpServer(philo, 'admin', undefined, { appUrl: 'https://app.example.com/' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'philo-tests', version: '0' })
  await client.connect(clientSide)
  try {
    return await body(client, testApp, async (name, args) => {
      const { _meta: meta, ...result } = (await client.callTool({ name, arguments: args })) as unknown as Answer
      expect(result.isError ?? false).toBe(false)
      return { data: JSON.parse(result.content[0]!.text), extra: meta?.['philo/card'] }
    })
  } finally {
    await client.close()
    await server.close()
  }
}

describe('cards — ADR-0044', () => {
  it('puts the card on the tools a person looks at, and serves the page', async () => {
    await withServer(async (client) => {
      const { tools } = await client.listTools()
      const withCard = tools.filter(({ _meta: meta }) => (meta?.['ui'] as { resourceUri?: string } | undefined)?.resourceUri === CARD)
      expect(withCard.map((tool) => tool.name).toSorted()).toEqual(CARD_TOOLS)

      const { contents } = await client.readResource({ uri: CARD })
      expect(contents[0]).toMatchObject({ uri: CARD, mimeType: 'text/html;profile=mcp-app' })
      const html = (contents[0] as { text: string }).text
      expect(html).toMatch(/^<!doctype html>/)
      // Whole in itself, and nothing a lead wrote can become markup.
      expect(html).not.toMatch(/https?:\/\/|innerHTML|insertAdjacentHTML|<link|src=/)
    })
  })

  it('shows a lead by its labels, without what is kept from models', async () => {
    await withServer(async (_client, testApp, call) => {
      const { data } = await call('create_lead', { name: 'Pat', email: 'pat@example.com' })
      const { id, funnelId } = data.lead as { id: number; funnelId: number }
      const field = { pipelineId: funnelId, type: 'text' as const }
      await testApp.db.insert(funnelFields).values([
        { ...field, key: 'route', label: 'Preferred route', position: 0 },
        { ...field, key: 'secret', label: 'Kept back', position: 1, aiExcluded: true },
      ])
      await testApp.db.update(leads).set({ fieldValues: JSON.stringify({ route: 'North', secret: 'x' }) }).where(eq(leads.id, id))
      const shown = await call('show_lead', { leadId: id })
      expect(shown.data.lead).toMatchObject({ id, name: 'Pat', stageName: 'New', answers: [{ label: 'Preferred route', value: 'North' }] })
      expect(shown.data.lead.fieldValues).toBeUndefined()
      expect(shown.extra).toEqual({ link: `https://app.example.com/leads/${id}` })
    })
  })

  it('links a draft to where a person approves it', async () => {
    await withServer(async (_client, _testApp, call) => {
      const { data } = await call('create_lead', { name: 'Pat', email: 'pat@example.com' })
      const draft = await call('draft_message', { leadId: data.lead.id, subject: 'Hello', body: 'Hi Pat' })
      expect(draft.data.message.status).toBe('draft')
      expect(draft.extra).toEqual({ link: `https://app.example.com/leads/${data.lead.id}` })
    })
  })

  it('names the stages of a previewed rule, and marks an edit that is not saved', async () => {
    await withServer(async (_client, testApp, call) => {
      const [first, second, third] = await testApp.db.select().from(stages).orderBy(asc(stages.position))
      const { data } = await call('create_stage_rule', { funnelId: 1, fromStageId: first!.id, condition: 'time_in_stage', hours: 24, toStageId: second!.id })
      const args = { funnelId: 1, ruleId: data.rule.id }
      expect((await call('preview_stage_rule', args)).extra).toEqual({
        link: 'https://app.example.com/funnel/rules',
        edited: false,
        rule: { id: data.rule.id, funnelId: 1, enabled: false, fromStage: first!.name, toStage: second!.name },
      })
      expect((await call('preview_stage_rule', { ...args, toStageId: third!.id })).extra).toMatchObject({ edited: true, rule: { toStage: third!.name } })
    })
  })
})
