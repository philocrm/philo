import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { Hono } from 'hono'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApiKey } from '../../../packages/server/src/auth/api-keys.ts'
import { users } from '../../../packages/server/src/db/schema.ts'
import {
  cleanupTestApps,
  createTestApp as createServerTestApp,
  TEST_PUBLIC_BASE_URL,
  withServer,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { createMcpApp } from '../src/app.ts'
import { loadPhiloSkills, SKILLS_DIR } from '../src/skills.ts'
import { ADMIN_TOOLS, INSTRUCTIONS } from '../src/tools.ts'

afterEach(async () => {
  await cleanupTestApps()
})

type Skills = Parameters<typeof createMcpApp>[0]['skills']

/** The server and the MCP app on one origin, as apps/standalone composes them. */
async function createTestApp(skills?: Skills): Promise<TestApp> {
  // Opening the database takes a while on Postgres; a rejected `skills`
  // passed in must not count as unhandled before the MCP app takes it.
  if (skills instanceof Promise) skills.catch(() => undefined)
  const server = await createServerTestApp()
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
    ...(skills === undefined ? {} : { skills }),
  })
  const app = new Hono()
  app.route('/', mcp)
  app.route('/', server.app)
  return { ...server, app: app as unknown as TestApp['app'] }
}

async function keyFor(testApp: TestApp, role: 'admin' | 'user'): Promise<string> {
  const [row] = await testApp.db
    .insert(users)
    .values({ email: `${role}@example.com`, passwordHash: 'unused', name: null, role })
    .returning({ id: users.id })
  return (await createApiKey(testApp.tenant, row!.id, 'Agent')).key
}

/** A real client over a real socket: 2025-11-25 by `initialize`, or 2026-07-28 by `server/discover`. */
async function withClient<T>(
  testApp: TestApp,
  key: string,
  era: 'legacy' | 'modern',
  body: (client: Client) => Promise<T>,
): Promise<T> {
  return withServer(testApp, async (baseUrl) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    })
    const client = new Client(
      { name: 'philo-tests', version: '0' },
      { versionNegotiation: { mode: era === 'modern' ? 'auto' : 'legacy' } },
    )
    await client.connect(transport as unknown as Transport)
    try {
      return await body(client)
    } finally {
      await client.close()
    }
  })
}

const SKILL_NAMES = readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .toSorted()

describe('the skills folder — ADR-0025', () => {
  it('loads under strict checks, one skill per folder', async () => {
    const catalog = await loadPhiloSkills()
    expect(catalog.entries.map((skill) => skill.frontmatter['name']).toSorted()).toEqual(SKILL_NAMES)
    for (const skill of catalog.entries) {
      expect(skill.uri).toBe(`skill://philo/${String(skill.frontmatter['name'])}/SKILL.md`)
    }
  })

  it('keeps every description within the Agent Skills limit and names its trigger', async () => {
    const catalog = await loadPhiloSkills()
    for (const skill of catalog.entries) {
      const description = String(skill.frontmatter['description'])
      expect(description.length).toBeGreaterThan(0)
      expect(description.length).toBeLessThanOrEqual(1024)
      expect(description).toMatch(/\bUse\b/)
    }
  })

  it('is named, by URI, in the server instructions', () => {
    const named = [...INSTRUCTIONS.matchAll(/skill:\/\/philo\/([a-z0-9-]+)\/SKILL\.md/g)].map((m) => m[1]).toSorted()
    expect(named).toEqual(SKILL_NAMES)
  })

  it('names only tools this server has', () => {
    const tools = new Set(readFileSync(join(SKILLS_DIR, '..', 'src', 'tools.ts'), 'utf8').match(/(?<=registerTool\(\s*')[a-z_]+/g))
    expect(tools.size).toBeGreaterThan(50)
    // Snake-case arguments and error codes that read like tool names.
    const args = new Set(['send_email', 'email_hash', 'preview_changed'])
    for (const name of SKILL_NAMES) {
      const folder = join(SKILLS_DIR, name)
      const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
      for (const file of files) {
        const text = readFileSync(join(file.parentPath, file.name), 'utf8')
        // A backticked snake_case word followed by nothing argument-like is a tool name.
        for (const [, word] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
          if (args.has(word!)) continue
          if (word!.startsWith('list_') || word!.startsWith('get_') || /^(create|update|delete|add|move|preview|send|draft|discard|assign|import|enable|reorder|fill|remove|suppress|test)_/.test(word!)) {
            expect(tools, `${name}/${file.name} names ${word}`).toContain(word)
          }
        }
      }
    }
  })

  it('marks the skill about admin work as such', async () => {
    const catalog = await loadPhiloSkills()
    for (const skill of catalog.entries) {
      const text = readFileSync(join(SKILLS_DIR, String(skill.frontmatter['name']), 'SKILL.md'), 'utf8')
      const adminTools = [...ADMIN_TOOLS].filter((tool) => text.includes(`\`${tool}\``))
      const mostlyAdmin = adminTools.length >= 5
      expect(String(skill.frontmatter['description']).startsWith('For Philo admins.'), String(skill.frontmatter['name'])).toBe(
        mostlyAdmin,
      )
    }
  })
})

describe('serving skills over MCP — ADR-0025', () => {
  for (const era of ['legacy', 'modern'] as const) {
    it(`lists, gets and reads them, digests checked (${era})`, async () => {
      const testApp = await createTestApp()
      const key = await keyFor(testApp, 'admin')
      await withClient(testApp, key, era, async (client) => {
        const skills = new SkillsClient(client)
        expect(skills.supported).toBe(true)
        const listing = await skills.list()
        expect(listing.invalid).toEqual([])
        expect(listing.skills.map((s) => s.frontmatter['name']).toSorted()).toEqual(SKILL_NAMES)

        const entry = listing.skills.find((s) => s.frontmatter['name'] === 'find-leads')!
        const main = await skills.read(entry)
        expect(main.verified).toBe(true)
        expect(main.body).toContain('list_leads')
        // A supporting file, resolved against the skill's root and checked against the manifest.
        const reference = await skills.read(entry, 'references/search-syntax.md')
        expect(reference.verified).toBe(true)
        expect(reference.text).toContain('fieldFilters')

        const { skill } = await skills.get(entry.uri)
        expect(skill).toEqual(entry)
      })
    })
  }

  it('answers tools on the 2026-07-28 revision as on 2025-11-25', async () => {
    const testApp = await createTestApp()
    const key = await keyFor(testApp, 'admin')
    const names = async (era: 'legacy' | 'modern') =>
      withClient(testApp, key, era, async (client) => (await client.listTools()).tools.map((t) => t.name).toSorted())
    expect(await names('modern')).toEqual(await names('legacy'))
    await withClient(testApp, key, 'modern', async (client) => {
      const result = await client.callTool({ name: 'list_funnels', arguments: {} })
      expect(result.isError).not.toBe(true)
      const [first] = result.content as { type: string; text: string }[]
      expect(JSON.parse(first!.text)).toHaveProperty('funnels')
    })
  })

  it('serves a user the same skills, and still no admin tools', async () => {
    const testApp = await createTestApp()
    await keyFor(testApp, 'admin')
    const key = await keyFor(testApp, 'user')
    await withClient(testApp, key, 'modern', async (client) => {
      const listing = await new SkillsClient(client).list()
      expect(listing.skills.map((s) => s.frontmatter['name']).toSorted()).toEqual(SKILL_NAMES)
      const tools = (await client.listTools()).tools.map((t) => t.name)
      expect(tools.filter((name) => ADMIN_TOOLS.has(name))).toEqual([])
    })
  })

  it('refuses an unknown skill with invalid params', async () => {
    const testApp = await createTestApp()
    const key = await keyFor(testApp, 'admin')
    await withClient(testApp, key, 'modern', async (client) => {
      await expect(new SkillsClient(client).get('skill://philo/nope/SKILL.md')).rejects.toMatchObject({ code: -32602 })
    })
  })

  it('keeps the tools when the skills will not load', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const testApp = await createTestApp(Promise.reject(new Error('unreadable')))
      const key = await keyFor(testApp, 'admin')
      await withClient(testApp, key, 'modern', async (client) => {
        expect(new SkillsClient(client).supported).toBe(false)
        expect((await client.listTools()).tools.length).toBeGreaterThan(50)
      })
      expect(error).toHaveBeenCalledWith(expect.stringContaining('serving no skills'), expect.any(Error))
    } finally {
      error.mockRestore()
    }
  })
})
