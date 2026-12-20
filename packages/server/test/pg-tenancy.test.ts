import { eq, sql } from 'drizzle-orm'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, type Db } from '../src/db/index.ts'
import { DB_KIND } from '../src/db/kind.ts'
import { openPostgres } from '../src/db/pg/index.ts'
import { leads, oauthClients, pipelines, settings, stages, users } from '../src/db/schema.ts'
import { getClient, registerClient } from '../src/oauth/clients.ts'
import { ensureFirstPartyClient, FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import { cleanupTestApps, createTestApp, rawRows, type TestApp } from './support/app.ts'

/*
 * ADR-0027 isolation on Postgres: every table carries tenant_id, and
 * row-level security shows a connection only its own business's rows. The
 * open-source build has one business, so a second one here is opened by
 * hand on the same database, as a hosted provider would.
 */

const opened: Db[] = []

afterEach(async () => {
  for (const db of opened.splice(0)) await closeDatabase(db)
  await cleanupTestApps()
})

async function twoBusinesses(): Promise<{ testApp: TestApp; other: Db }> {
  const testApp = await createTestApp()
  const other = await openPostgres(testApp.env['PHILO_DATABASE_URL']!, 'other-business')
  opened.push(other)
  return { testApp, other }
}

async function addLead(db: Db, email: string): Promise<number> {
  const [stage] = await db.select({ id: stages.id }).from(stages).limit(1)
  const [row] = await db
    .insert(leads)
    .values({ currentStageId: stage!.id, email, source: 'test' })
    .returning({ id: leads.id })
  return row!.id
}

/** The first-party client's URI as one business sees it. */
async function firstParty(db: Db): Promise<(string | null)[]> {
  const rows = await db
    .select({ uri: oauthClients.clientUri })
    .from(oauthClients)
    .where(eq(oauthClients.clientId, FIRST_PARTY_CLIENT_ID))
  return rows.map((row) => row.uri)
}

describe.runIf(DB_KIND === 'postgres')('tenant isolation on Postgres', () => {
  it('guards every table with a forced row-level security policy', async () => {
    const testApp = await createTestApp()
    const tables = await rawRows<{ relname: string; rls: boolean; forced: boolean; policies: string }>(
      testApp.db,
      sql`SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
            (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.policyname = 'philo_tenant')::text AS policies
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    )
    expect(tables.length).toBeGreaterThan(20)
    for (const table of tables) {
      expect(table, table.relname).toMatchObject({ rls: true, forced: true, policies: '1' })
    }
    const missing = await rawRows<{ table_name: string }>(
      testApp.db,
      sql`SELECT t.table_name FROM information_schema.tables t
          WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
            AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
              WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'tenant_id')`,
    )
    expect(missing).toEqual([])
  })

  it('shows each business only its own rows, with no WHERE needed', async () => {
    const { testApp, other } = await twoBusinesses()
    const mine = await addLead(testApp.db, 'mine@example.com')
    const theirs = await addLead(other, 'theirs@example.com')

    expect((await testApp.db.select({ id: leads.id }).from(leads)).map((row) => row.id)).toEqual([mine])
    expect((await other.select({ id: leads.id }).from(leads)).map((row) => row.id)).toEqual([theirs])
    // Each was seeded a funnel of its own when it first opened.
    expect(await testApp.db.select().from(pipelines)).toHaveLength(1)
    expect(await other.select().from(pipelines)).toHaveLength(1)

    // An update or delete without a WHERE reaches only the caller's rows.
    await testApp.db.update(leads).set({ email: 'changed@example.com' })
    await testApp.db.delete(leads).where(eq(leads.id, theirs))
    const [kept] = await other.select({ email: leads.email }).from(leads)
    expect(kept?.email).toBe('theirs@example.com')
  })

  it('keeps chosen keys unique within a business, not across them', async () => {
    const { testApp, other } = await twoBusinesses()
    for (const db of [testApp.db, other]) {
      await db.insert(settings).values({ key: 'shared.key', value: 'x' })
      await db.insert(users).values({ email: 'same@example.com', passwordHash: 'x', role: 'admin' })
    }
    await expect(testApp.db.insert(users).values({ email: 'same@example.com', passwordHash: 'x' })).rejects.toThrow()
  })

  it('gives each business its own sign-in clients, the first-party one under the same id', async () => {
    const { testApp, other } = await twoBusinesses()
    const theirs = { ...testApp.tenant, tenantId: 'other-business', db: other }
    await ensureFirstPartyClient(testApp.tenant, 'https://a.example.com')
    await ensureFirstPartyClient(theirs, 'https://b.example.com')
    // Twice: the upsert finds the business's own row, not the other's.
    await ensureFirstPartyClient(theirs, 'https://b.example.com')
    expect(await firstParty(testApp.db)).toEqual(['https://a.example.com'])
    expect(await firstParty(other)).toEqual(['https://b.example.com'])

    const registered = await registerClient(theirs, {
      client_name: 'Agent',
      redirect_uris: ['https://agent.example.com/callback'],
      token_endpoint_auth_method: 'none',
    })
    expect(registered.ok).toBe(true)
    const clientId = registered.ok ? registered.value.client_id : ''
    expect(await getClient(theirs, clientId)).toBeDefined()
    expect(await getClient(testApp.tenant, clientId)).toBeUndefined()
  })

  it("refuses a row written into another business's name", async () => {
    const { testApp } = await twoBusinesses()
    const error = await rawRows(
      testApp.db,
      sql`INSERT INTO settings (tenant_id, key, value) VALUES ('other-business', 'k', 'v')`,
    ).catch((caught: unknown) => caught)
    expect(String((error as Error).cause)).toMatch(/row-level security/)
  })

  it('fails every query on a connection that names no business', async () => {
    const testApp = await createTestApp()
    const client = new Client({ connectionString: testApp.env['PHILO_DATABASE_URL']! })
    await client.connect()
    try {
      await expect(client.query('SELECT * FROM leads')).rejects.toThrow(/philo\.tenant_id/)
    } finally {
      await client.end()
    }
  })
})
