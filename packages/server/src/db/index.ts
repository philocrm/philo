import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Config } from '../config.ts'
import { DB_KIND } from './kind.ts'
import { closePostgres, describePostgres, isPostgres, openPostgres, postgresOpen } from './pg/index.ts'
import * as schema from './sqlite/schema.ts'
import { seed } from './seed.ts'
import { assertNotDowngraded, copyBeforeUpgrade, newestAppliedSqlite } from './upgrade.ts'

/** The SQLite file, inside PHILO_DATA_DIR. Backup is a copy of that directory. */
export const DB_FILENAME = 'philo.db'

/**
 * Committed SQL migrations. Resolved relative to this module so it holds from
 * `src/` (dev, tests) and `dist/` (build, container) alike — both sit two
 * levels under `server/`.
 */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url))

export type Db = ReturnType<typeof drizzle<typeof schema>>

const BUSY_TIMEOUT_MS = 5000

/**
 * Migrations applied once 0009 (FTS5 secure-delete) is in. A database that had
 * fewer was written without `secure_delete`, so its free space may still hold
 * old values — see `openDatabase`.
 */
const ERASURE_MIGRATION_COUNT = 10

function appliedMigrations(sqlite: Database.Database): number {
  const table = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get()
  if (table === undefined) return 0
  return sqlite.prepare<[], { c: number }>('SELECT count(*) AS c FROM __drizzle_migrations').get()?.c ?? 0
}

/**
 * Copies the WAL into the file and empties it, so old page images stop being
 * readable from it — DESIGN.md (Erasure). Never waits: a reader holding the WAL
 * (an online backup) would otherwise block the event loop for the whole busy
 * timeout. Answers whether it completed.
 */
export function truncateWal(db: Db): boolean {
  const sqlite = db.$client
  sqlite.pragma('busy_timeout = 0')
  try {
    const [result] = sqlite.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
    return result !== undefined && result.busy === 0
  } finally {
    sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  }
}

/**
 * Opens the database, brings it up to the current schema, and applies
 * first-boot seeds. Safe to call against a fresh directory or an existing
 * database; both land in the same state.
 */
export function openDatabase(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true })
  const sqlite = new Database(join(dataDir, DB_FILENAME))
  // WAL keeps readers off the writer's back; NORMAL is the durability the
  // SQLite docs pair with it (a crash can lose the last commits, not the file).
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  // Freed space is zeroed rather than left holding what was there, so a deleted
  // lead or attachment cannot be read back out of the file — DESIGN.md (Erasure).
  sqlite.pragma('secure_delete = ON')

  const db = drizzle(sqlite, { schema })
  // SQLite cannot alter most of a table in place, so drizzle-kit migrates by
  // rebuilding it — and a DROP with foreign keys on cascades rows out of every
  // referencing table. `PRAGMA foreign_keys` is a no-op inside a transaction
  // and the migrator runs in one, so the only place to hold it off is here.
  sqlite.pragma('foreign_keys = OFF')
  const before = appliedMigrations(sqlite)
  // ADR-0039: never run against a database a newer version migrated, and keep
  // a copy from before any migration this boot applies.
  assertNotDowngraded(newestAppliedSqlite(sqlite), MIGRATIONS_DIR)
  const copy = copyBeforeUpgrade(sqlite, dataDir, MIGRATIONS_DIR)
  if (copy !== undefined) console.log(`upgrading the database; a copy from before is at ${copy}`)
  migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  // Cascades and restrictions in the schema are inert without this.
  sqlite.pragma('foreign_keys = ON')
  assertReferentialIntegrity(sqlite)

  // Once, on the boot that upgrades a database written before `secure_delete`:
  // what it freed back then was never zeroed, and VACUUM rebuilds the file
  // without it. It cannot run inside the migrator's transaction, hence here.
  if (before > 0 && before < ERASURE_MIGRATION_COUNT) {
    console.log('scrubbing free space left by earlier versions (one-time VACUUM)…')
    sqlite.exec('VACUUM')
  }
  // Picks up a checkpoint that a deletion could not finish before the last shutdown.
  truncateWal(db)

  seed(db)
  return db
}

/**
 * Migrating with foreign keys off means nothing checked the result. A migration
 * that left dangling references would otherwise produce a database claiming an
 * integrity it does not have, and every write after that compounds it — so make
 * it a failed boot instead.
 */
function assertReferentialIntegrity(sqlite: Database.Database): void {
  const violations = sqlite.pragma('foreign_key_check') as unknown[]
  if (violations.length === 0) return
  throw new Error(
    `Database has ${violations.length} foreign key violation(s) after migrating: ${JSON.stringify(violations.slice(0, 5))}`,
  )
}

/**
 * Whether the database can still take queries. A timer can outlive the
 * connection — a shutdown, or a test closing it — and should stop then.
 */
export function isOpen(db: Db): boolean {
  if (isPostgres(db)) return postgresOpen(db)
  return db.$client.open
}

/** Closes the database, SQLite or Postgres. Queries after this fail. */
export async function closeDatabase(db: Db): Promise<void> {
  if (isPostgres(db)) return closePostgres(db)
  if (db.$client.open) db.$client.close()
}

/**
 * After an erasure (ADR-0008): make sure what was deleted stops being
 * readable from the database's files. On SQLite that is a WAL checkpoint,
 * retried while a reader holds the WAL. Never throws and never waits.
 *
 * Postgres keeps no such page images for Philo to clear: dead rows are
 * reclaimed by autovacuum, and its WAL archive and backups are the operator's
 * to retain or expire — DESIGN.md (Erasure).
 */
export function scrubAfterErasure(db: Db, label: string): void {
  if (isPostgres(db)) return
  scrubWal(db, label)
}

/** Between checkpoint attempts while something holds the WAL. */
export const WAL_RETRY_MS = 30_000
/** An hour of retries; past that, the next boot's checkpoint finishes it. */
const MAX_WAL_ATTEMPTS = 120

function scrubWal(db: Db, label: string, attempt = 1): void {
  // A timer can outlive the connection — a shutdown, or a test closing it.
  if (!isOpen(db)) return
  try {
    if (truncateWal(db)) return
  } catch (error: unknown) {
    console.error(`${label}: could not checkpoint the WAL`, error)
    return
  }
  if (attempt === 1) console.warn(`${label}: the WAL is in use, so its old pages linger until a checkpoint completes`)
  if (attempt >= MAX_WAL_ATTEMPTS) return
  setTimeout(() => scrubWal(db, label, attempt + 1), WAL_RETRY_MS).unref()
}

/**
 * Opens the database the config names — ADR-0027: the SQLite file in the data
 * dir, or Postgres. Migrates and seeds either way, so a failed migration fails
 * the boot rather than a later write.
 */
export async function openConfiguredDatabase(config: Pick<Config, 'dataDir' | 'database'>): Promise<Db> {
  // The tables services import were chosen from PHILO_DB when ./schema.ts
  // loaded; a config read from anywhere else must agree with it.
  if (config.database.kind !== DB_KIND) {
    throw new Error(`PHILO_DB=${config.database.kind} must be set in the process environment before Philo loads`)
  }
  if (config.database.kind === 'postgres') {
    mkdirSync(config.dataDir, { recursive: true })
    return openPostgres(config.database.url)
  }
  return openDatabase(config.dataDir)
}

/** What the boot log prints for the database — never a password. */
export function describeDatabase(config: Pick<Config, 'dataDir' | 'database'>): string {
  return config.database.kind === 'postgres'
    ? describePostgres(config.database.url)
    : join(config.dataDir, DB_FILENAME)
}
