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

function references(keys: ForeignKeyLike[]): string[] {
  return keys
    .map((key) => {
      const ref = key.reference()
      const from = ref.columns.map((column) => column.name).join(',')
      const to = ref.foreignColumns.map((column) => column.name).join(',')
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
      expect(shape(getTableColumns(pgTables.get(exported)!)), exported).toEqual(shape(getTableColumns(table)))
    }
  })

  it('gives every table the same indexes, foreign keys, composite keys and checks', () => {
    for (const [exported, table] of sqliteTables) {
      const lite = getSqliteTableConfig(table as SQLiteTable)
      const pg = getPgTableConfig(pgTables.get(exported)! as PgTable)
      expect(indexNames(pg.indexes), exported).toEqual(indexNames(lite.indexes))
      expect(indexNames(pg.indexes, true), exported).toEqual(indexNames(lite.indexes, true))
      expect(references(pg.foreignKeys), exported).toEqual(references(lite.foreignKeys))
      expect(pg.primaryKeys.map((key) => key.getName()).toSorted(), exported).toEqual(
        lite.primaryKeys.map((key) => key.getName()).toSorted(),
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
