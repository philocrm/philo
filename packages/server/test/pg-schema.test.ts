import { PGlite } from '@electric-sql/pglite'
import { getTableColumns, getTableName, is, sql, Table } from 'drizzle-orm'
import { getTableConfig as getPgTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { getTableConfig as getSqliteTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pgSchema from '../src/db/pg/schema.ts'
import * as sqliteSchema from '../src/db/sqlite/schema.ts'

/**
 * ADR-0027: the Postgres schema describes the same tables and columns as the
 * SQLite one services type-check against. These tests hold the two modules
 * in step, then apply the Postgres migrations to an in-process Postgres
 * (PGlite) to show they run and do what SQLite's hand-written ones do.
 */

const PG_MIGRATIONS_DIR = join(import.meta.dirname, '..', 'drizzle-pg')

type Kind = typeof SQLiteTable | typeof PgTable

function tables(module: Record<string, unknown>, kind: Kind): Map<string, Table> {
  const found = new Map<string, Table>()
  for (const [exported, value] of Object.entries(module)) {
    if (is(value, kind)) found.set(exported, value)
  }
  return found
}

const sqliteTables = tables(sqliteSchema, SQLiteTable)
const pgTables = tables(pgSchema, PgTable)

/*
 * Where the two may differ — ADR-0027 tenancy, Postgres only: every Postgres
 * table has `tenant_id`, and keys a person chooses are unique per business
 * rather than per file. Nothing else may differ.
 */
const PG_TENANT_KEYS: Record<string, { primary?: string[]; uniques?: string[] }> = {
  settings: { primary: ['settings_tenant_key_pk'] },
  oauthClients: { primary: ['oauth_clients_tenant_client_pk'] },
  aiBriefs: { primary: ['ai_briefs_tenant_lead_pk'] },
  totpFactors: { primary: ['totp_factors_tenant_user_pk'] },
  users: { uniques: ['users_tenant_email_idx', 'users_tenant_external_subject_idx'] },
}

/** A Postgres table's columns without the tenant's, and a SQLite one's primary key moved where Postgres has it. */
function comparable(exported: string, columns: Record<string, ColumnShape>, pg: boolean): Record<string, ColumnShape> {
  const shaped = shape(columns)
  if (pg) {
    expect(shaped['tenantId'], `${exported}.tenantId`).toMatchObject({ name: 'tenant_id', notNull: true, hasDefault: true })
    delete shaped['tenantId']
  } else if (PG_TENANT_KEYS[exported]?.primary !== undefined) {
    for (const column of Object.values(shaped)) column.primary = false
  }
  return shaped
}

interface ColumnShape {
  name: string
  notNull: boolean
  primary: boolean
  hasDefault: boolean
}

function shape(columns: Record<string, ColumnShape>): Record<string, ColumnShape> {
  return Object.fromEntries(
    Object.entries(columns).map(([key, column]) => [
      key,
      {
        name: column.name,
        // A primary key is NOT NULL on both; only Postgres says so on the column.
        notNull: column.notNull || column.primary,
        primary: column.primary,
        // SQLite counts an integer primary key's rowid as a default.
        hasDefault: column.primary ? false : column.hasDefault,
      },
    ]),
  )
}

interface ForeignKeyLike {
  reference: () => { columns: { name: string }[]; foreignColumns: { name: string }[]; foreignTable: Table }
}

/** A Postgres reference may also carry the tenant (ADR-0029): compared without it. */
function untenanted(columns: { name: string }[]): string[] {
  return columns.map((column) => column.name).filter((name) => name !== 'tenant_id')
}

function references(keys: ForeignKeyLike[]): string[] {
  return keys
    .map((key) => {
      const ref = key.reference()
      const from = untenanted(ref.columns).join(',')
      const to = untenanted(ref.foreignColumns).join(',')
      return `${from}->${getTableName(ref.foreignTable)}(${to})`
    })
    .toSorted()
}

function indexNames(indexes: { config: { name?: string; unique?: boolean } }[], uniqueOnly = false): string[] {
  return indexes
    .filter((index) => !uniqueOnly || index.config.unique === true)
    .map((index) => index.config.name ?? '')
    .toSorted()
}

describe('the Postgres schema module', () => {
  it('exports the same tables under the same names', () => {
    expect([...pgTables.keys()].toSorted()).toEqual([...sqliteTables.keys()].toSorted())
    for (const [exported, table] of sqliteTables) {
      expect(getTableName(pgTables.get(exported)!), exported).toBe(getTableName(table))
    }
  })

  it('gives every table the same columns, nullability and primary keys', () => {
    for (const [exported, table] of sqliteTables) {
      expect(comparable(exported, getTableColumns(pgTables.get(exported)!), true), exported).toEqual(
        comparable(exported, getTableColumns(table), false),
      )
    }
  })

  it('gives every table the same indexes, foreign keys, composite keys and checks', () => {
    for (const [exported, table] of sqliteTables) {
      const lite = getSqliteTableConfig(table as SQLiteTable)
      const pg = getPgTableConfig(pgTables.get(exported)! as PgTable)
      const tenantKeys = PG_TENANT_KEYS[exported] ?? {}
      const pgOnly = new Set(tenantKeys.uniques ?? [])
      expect(indexNames(pg.indexes).filter((name) => !pgOnly.has(name)), exported).toEqual(indexNames(lite.indexes))
      expect(indexNames(pg.indexes, true).filter((name) => !pgOnly.has(name)), exported).toEqual(
        indexNames(lite.indexes, true),
      )
      expect(references(pg.foreignKeys), exported).toEqual(references(lite.foreignKeys))
      expect(pg.primaryKeys.map((key) => key.getName()).toSorted(), exported).toEqual(
        tenantKeys.primary ?? lite.primaryKeys.map((key) => key.getName()).toSorted(),
      )
      expect(pg.checks.map((check) => check.name).toSorted(), exported).toEqual(
        lite.checks.map((check) => check.name).toSorted(),
      )
    }
  })
})

describe('the Postgres migrations', () => {
  const clients: PGlite[] = []
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close()
  })

  async function migrated() {
    const client = new PGlite()
    clients.push(client)
    // What openPostgres sets on every connection: the tenant its rows belong to.
    await client.query("SELECT set_config('philo.tenant_id', 'default', false)")
    const db = drizzle(client, { schema: pgSchema })
    await migrate(db, { migrationsFolder: PG_MIGRATIONS_DIR })
    return db
  }

  it('create every table the schema module names', async () => {
    const db = await migrated()
    const { rows } = await db.execute<{ table_name: string }>(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    )
    const created = new Set(rows.map((row) => row.table_name))
    for (const table of pgTables.values()) expect(created, getTableName(table)).toContain(getTableName(table))
  })

  it('start with one default intake form, as SQLite migration 0002 does', async () => {
    const db = await migrated()
    const forms = await db.select().from(pgSchema.intakeForms)
    expect(forms).toHaveLength(1)
    expect(forms[0]!.name).toBe('Default')
    expect(forms[0]!.formKey).toMatch(/^[0-9a-f]{48}$/)
  })

  it('index lead text for search the way the FTS triggers do: words, every JSON scalar, no keys', async () => {
    const db = await migrated()
    const [pipeline] = await db.insert(pgSchema.pipelines).values({ name: 'Default' }).returning()
    const [stage] = await db
      .insert(pgSchema.stages)
      .values({ pipelineId: pipeline!.id, name: 'New', position: 0 })
      .returning()
    await db.insert(pgSchema.leads).values({
      name: 'Dana Rivers',
      email: 'dana@example.com',
      currentStageId: stage!.id,
      fields: JSON.stringify({ years_experience: 7, notes: { route: 'Overnight' } }),
      details: JSON.stringify({ referral: 'Harbor' }),
      fieldValues: JSON.stringify({ cdl: 'Class A', count: 42 }),
    })
    const matches = async (term: string) => {
      const { rows } = await db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM leads WHERE search @@ to_tsquery('simple', ${term})`,
      )
      return rows[0]!.n
    }
    expect(await matches('dana')).toBe(1)
    expect(await matches('example')).toBe(1)
    expect(await matches('overnight')).toBe(1)
    expect(await matches('7')).toBe(1)
    expect(await matches('harbor')).toBe(1)
    expect(await matches('class')).toBe(1)
    // Keys are not terms, and only text answers in field_values are.
    expect(await matches('years_experience')).toBe(0)
    expect(await matches('route')).toBe(0)
    expect(await matches('42')).toBe(0)
  })

  it('queue the bytes of a deleted attachment for deletion, once', async () => {
    const db = await migrated()
    const [pipeline] = await db.insert(pgSchema.pipelines).values({ name: 'Default' }).returning()
    const [stage] = await db
      .insert(pgSchema.stages)
      .values({ pipelineId: pipeline!.id, name: 'New', position: 0 })
      .returning()
    const [lead] = await db.insert(pgSchema.leads).values({ name: 'Dana', currentStageId: stage!.id }).returning()
    const file = { leadId: lead!.id, filename: 'a.pdf', contentType: 'application/pdf', size: 1, sha256: 'x', actor: 'system' }
    await db.insert(pgSchema.leadAttachments).values([
      { ...file, blobKey: 'key-1' },
      { ...file, blobKey: null },
    ])
    await db.delete(pgSchema.leadAttachments)
    const queued = await db.select().from(pgSchema.blobDeletions)
    expect(queued.map((row) => row.blobKey)).toEqual(['key-1'])
  })
})
