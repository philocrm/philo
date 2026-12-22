import type { BlobStore } from '@philo/contracts'
import { getTableColumns, getTableName, is, sql, Table } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { getTableConfig as getPgTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import { getTableConfig as getSqliteTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core'
import { createHash } from 'node:crypto'
import { buffer } from 'node:stream/consumers'
import { holdFileDeletes } from '../blobs/upkeep.ts'
import type { Db } from '../db/index.ts'
import { DB_KIND } from '../db/kind.ts'
import * as pgSchema from '../db/pg/schema.ts'
import * as sqliteSchema from '../db/sqlite/schema.ts'
import { transaction } from '../db/transaction.ts'
import { readSnapshot } from '../db/snapshot.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * A whole instance as one portable stream — ADR-0027 (`philo export` /
 * `philo import`). It moves an install between SQLite and Postgres and
 * between the file stores: every row of every table, by the column names
 * services use (the same on both backends, test/pg-schema.test.ts), and the
 * bytes of every file a row names.
 *
 * The stream is JSON lines: a header, then one line per file, then one line
 * per row, tables in foreign-key order. Dates and bytes, which JSON lacks,
 * are written as `{"$date": iso}` and `{"$bytes": base64}`. `tenant_id`
 * (Postgres only) is left out: an import belongs to the business it is
 * imported into.
 */

export const ARCHIVE_FORMAT = 'philo-export'
/** 2 added the closing `end` line, so a cut-off file is refused — ADR-0039. */
export const ARCHIVE_VERSION = 2

export interface ArchiveHeader {
  format: typeof ARCHIVE_FORMAT
  version: number
  exportedAt: string
  /** Each table's columns, by the names services use; an import refuses a stream that differs. */
  tables: Record<string, string[]>
}

export type ArchiveLine =
  | ({ kind: 'header' } & ArchiveHeader)
  | { kind: 'file'; key: string; sha256: string; data: string }
  | { kind: 'row'; table: string; row: Record<string, unknown> }
  /** The last line: what came before it, so a file cut short is caught. */
  | { kind: 'end'; rows: number; files: number }

/** Columns that exist on one backend only and never travel. */
const LOCAL_COLUMNS = new Set(['tenantId'])

interface TableInfo {
  name: string
  table: Table
  columns: string[]
  /** Names of tables this one's foreign keys point at. */
  references: string[]
}

/** The backend's tables, parents before the tables that reference them. */
export function tablesInOrder(): TableInfo[] {
  const module: Record<string, unknown> = DB_KIND === 'postgres' ? pgSchema : sqliteSchema
  const found = new Map<string, TableInfo>()
  for (const value of Object.values(module)) {
    if (!is(value, Table)) continue
    const name = getTableName(value)
    const foreignKeys =
      DB_KIND === 'postgres'
        ? getPgTableConfig(value as PgTable).foreignKeys
        : getSqliteTableConfig(value as SQLiteTable).foreignKeys
    const references = foreignKeys.map((key) => getTableName(key.reference().foreignTable)).filter((to) => to !== name)
    const columns = Object.keys(getTableColumns(value)).filter((column) => !LOCAL_COLUMNS.has(column))
    found.set(name, { name, table: value, columns, references })
  }
  const ordered: TableInfo[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (info: TableInfo): void => {
    if (state.get(info.name) === 'done') return
    if (state.get(info.name) === 'visiting') throw new Error(`foreign keys form a cycle through ${info.name}`)
    state.set(info.name, 'visiting')
    for (const to of info.references) visit(found.get(to)!)
    state.set(info.name, 'done')
    ordered.push(info)
  }
  for (const info of [...found.values()].toSorted((a, b) => a.name.localeCompare(b.name))) visit(info)
  return ordered
}

function encode(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() }
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') }
  return value
}

function decode(value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    const tagged = value as { $date?: unknown; $bytes?: unknown }
    if (typeof tagged.$date === 'string') return new Date(tagged.$date)
    if (typeof tagged.$bytes === 'string') return Buffer.from(tagged.$bytes, 'base64')
  }
  return value
}

/**
 * Writes the instance out, line by line, from one snapshot so the rows agree
 * with each other — ADR-0039. Safe while Philo runs: the snapshot holds up no
 * writer, and no file's bytes are deleted until the export ends.
 */
export async function exportArchive(
  ctx: PhiloTenantContext,
  write: (line: string) => Promise<void> | void,
): Promise<{ rows: number; files: number }> {
  const tables = tablesInOrder()
  const header: ArchiveLine = {
    kind: 'header',
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exportedAt: new Date().toISOString(),
    tables: Object.fromEntries(tables.map((info) => [info.name, info.columns])),
  }
  await write(JSON.stringify(header))
  let rows = 0
  let files = 0
  const release = holdFileDeletes(ctx)
  try {
    await readSnapshot(ctx, async (tx) => {
      // Files first, so an import stores the bytes before any row names them.
      for (const info of tables) {
        if (!info.columns.includes('blobKey')) continue
        const column = getTableColumns(info.table)['blobKey']!
        const keyed = (await tx.select({ key: column }).from(info.table as never)) as { key: string | null }[]
        for (const { key } of keyed) {
          if (key === null) continue
          const body = await ctx.blobs.get(key)
          if (body === undefined) throw new Error(`file ${key} named by ${info.name} is missing from the file store`)
          const data = await buffer(body)
          const line: ArchiveLine = {
            kind: 'file',
            key,
            sha256: createHash('sha256').update(data).digest('hex'),
            data: data.toString('base64'),
          }
          await write(JSON.stringify(line))
          files += 1
        }
      }
      for (const info of tables) {
        const selected = (await tx.select().from(info.table as never)) as Record<string, unknown>[]
        for (const row of selected) {
          const out: Record<string, unknown> = {}
          for (const column of info.columns) out[column] = encode(row[column])
          await write(JSON.stringify({ kind: 'row', table: info.name, row: out } satisfies ArchiveLine))
          rows += 1
        }
      }
    })
  } finally {
    release()
  }
  await write(JSON.stringify({ kind: 'end', rows, files } satisfies ArchiveLine))
  return { rows, files }
}

/** Rows that mean an instance is in use; an import goes only into one that has none. */
const IN_USE = ['users', 'leads', 'lead_messages']

const BATCH = 100

/**
 * Reads an export into this instance, which must be fresh: migrated and
 * seeded, with no account, lead or message yet. The seeded defaults are
 * replaced by the export's. Files go to the file store first; the rows then
 * land in one transaction, so a failed import leaves the database as it was
 * (and at worst some files the hourly sweep removes).
 */
export async function importArchive(
  ctx: PhiloTenantContext,
  lines: AsyncIterable<string>,
): Promise<{ rows: number; files: number }> {
  const tables = tablesInOrder()
  const byName = new Map(tables.map((info) => [info.name, info]))
  const iterator = lines[Symbol.asyncIterator]()

  const first = await iterator.next()
  if (first.done === true) throw new ImportError('the export is empty')
  const header = parse(first.value)
  if (header.kind !== 'header' || header.format !== ARCHIVE_FORMAT) throw new ImportError('not a Philo export')
  if (header.version !== ARCHIVE_VERSION) throw new ImportError(`export format ${header.version} is not supported`)
  checkColumns(header.tables, tables)

  for (const name of IN_USE) {
    const [found] = await rawRows(ctx.db, sql`SELECT 1 AS one FROM ${sql.identifier(name)} LIMIT 1`)
    if (found !== undefined)
      throw new ImportError(`this instance already has ${name.replace('_', ' ')}; import into a fresh one`)
  }

  let files = 0
  let pending: ArchiveLine | undefined
  for (;;) {
    const next = await iterator.next()
    if (next.done === true) break
    const line = parse(next.value)
    if (line.kind !== 'file') {
      pending = line
      break
    }
    await storeFile(ctx.blobs, line)
    files += 1
  }

  let rows = 0
  await transaction(ctx, async (tx) => {
    for (const info of tables.toReversed()) await tx.delete(info.table as never)
    let batch: Record<string, unknown>[] = []
    let current: TableInfo | undefined
    const flush = async (): Promise<void> => {
      if (current !== undefined && batch.length > 0) await tx.insert(current.table as never).values(batch as never)
      rows += batch.length
      batch = []
    }
    const seen = new Set<string>()
    let end: Extract<ArchiveLine, { kind: 'end' }> | undefined
    const take = async (line: ArchiveLine): Promise<void> => {
      if (end !== undefined) throw new ImportError('the export is damaged: lines after its end')
      if (line.kind === 'end') {
        end = line
        return
      }
      if (line.kind !== 'row') throw new ImportError('files must come before rows')
      if (current?.name !== line.table) {
        await flush()
        const info = byName.get(line.table)
        if (info === undefined) throw new ImportError(`unknown table ${line.table}`)
        if (seen.has(info.name)) throw new ImportError(`rows of ${info.name} are not together`)
        seen.add(info.name)
        current = info
      }
      const row: Record<string, unknown> = {}
      for (const column of current.columns) row[column] = decode(line.row[column])
      batch.push(row)
      if (batch.length >= BATCH) await flush()
    }
    if (pending !== undefined) await take(pending)
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) break
      await take(parse(next.value))
    }
    await flush()
    if (end === undefined) throw new ImportError('the export is incomplete: it stops before its end')
    if (end.rows !== rows || end.files !== files) throw new ImportError('the export is damaged: lines are missing')
    if (DB_KIND === 'postgres') {
      // Identity columns carry on after the highest imported id.
      for (const info of tables) {
        if (!info.columns.includes('id')) continue
        const name = info.name
        await (tx as unknown as NodePgDatabase).execute(
          sql`SELECT setval(seq::regclass, coalesce((SELECT max("id") FROM ${sql.identifier(name)}), 0) + 1, false)
              FROM pg_get_serial_sequence(${`"${name}"`}, 'id') AS seq WHERE seq IS NOT NULL`,
        )
      }
    }
  })
  return { rows, files }
}

/** What a check of an export found — ADR-0039. */
export interface ArchiveCheck {
  exportedAt: string
  rows: number
  files: number
  /** Whether this version of Philo can import it: the same tables and columns. */
  importable: boolean
}

/**
 * Reads an export through without writing anything — ADR-0039: the header,
 * every line, every file against its digest, and the closing count. Throws
 * an `ImportError` naming the first problem.
 */
export async function verifyArchive(lines: AsyncIterable<string>): Promise<ArchiveCheck> {
  const iterator = lines[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done === true) throw new ImportError('the export is empty')
  const header = parse(first.value)
  if (header.kind !== 'header' || header.format !== ARCHIVE_FORMAT) throw new ImportError('not a Philo export')
  if (header.version !== ARCHIVE_VERSION) throw new ImportError(`export format ${header.version} is not supported`)
  let importable = true
  try {
    checkColumns(header.tables, tablesInOrder())
  } catch {
    importable = false
  }
  let rows = 0
  let files = 0
  let end: Extract<ArchiveLine, { kind: 'end' }> | undefined
  for (;;) {
    const next = await iterator.next()
    if (next.done === true) break
    const line = parse(next.value)
    if (end !== undefined) throw new ImportError('the export is damaged: lines after its end')
    if (line.kind === 'file') {
      if (rows > 0) throw new ImportError('files must come before rows')
      const data = Buffer.from(line.data, 'base64')
      if (createHash('sha256').update(data).digest('hex') !== line.sha256) {
        throw new ImportError(`the export is damaged: file ${line.key} does not match its digest`)
      }
      files += 1
    } else if (line.kind === 'row') {
      if (typeof line.table !== 'string' || typeof line.row !== 'object' || line.row === null) {
        throw new ImportError('the export is damaged: a row is malformed')
      }
      rows += 1
    } else if (line.kind === 'end') {
      end = line
    } else {
      throw new ImportError('the export is damaged: a line of an unknown kind')
    }
  }
  if (end === undefined) throw new ImportError('the export is incomplete: it stops before its end')
  if (end.rows !== rows || end.files !== files) throw new ImportError('the export is damaged: lines are missing')
  return { exportedAt: header.exportedAt, rows, files, importable }
}

/** A refusal to import, with a message meant for the operator. */
export class ImportError extends Error {}

function parse(text: string): ArchiveLine {
  try {
    return JSON.parse(text) as ArchiveLine
  } catch {
    throw new ImportError('the export is damaged: a line is not JSON')
  }
}

function checkColumns(exported: Record<string, string[]>, tables: TableInfo[]): void {
  const here = Object.fromEntries(tables.map((info) => [info.name, info.columns.toSorted()]))
  const there = Object.fromEntries(Object.entries(exported).map(([name, columns]) => [name, columns.toSorted()]))
  if (JSON.stringify(Object.entries(here).toSorted()) !== JSON.stringify(Object.entries(there).toSorted())) {
    throw new ImportError(
      'the export was made by a different version of Philo; export and import with the same version',
    )
  }
}

async function storeFile(blobs: BlobStore, line: Extract<ArchiveLine, { kind: 'file' }>): Promise<void> {
  const data = Buffer.from(line.data, 'base64')
  if (createHash('sha256').update(data).digest('hex') !== line.sha256) {
    throw new ImportError(`the export is damaged: file ${line.key} does not match its digest`)
  }
  // Keys are random, so one already there is this file from an earlier,
  // interrupted import.
  const existing = await blobs.get(line.key)
  if (existing !== undefined) {
    await existing.cancel()
    return
  }
  await blobs.put(line.key, data)
}

async function rawRows(db: Db, query: ReturnType<typeof sql>): Promise<unknown[]> {
  if (DB_KIND === 'postgres') return (await (db as unknown as NodePgDatabase).execute(query)).rows
  return db.all(query)
}
