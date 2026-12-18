import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import type { Db } from '../index.ts'
import { seedAsync } from '../seed.ts'
import * as schema from './schema.ts'

/**
 * Committed Postgres migrations — drizzle-pg/, three levels above this module
 * from `src/` and `dist/` alike.
 */
export const PG_MIGRATIONS_DIR = fileURLToPath(new URL('../../../drizzle-pg', import.meta.url))

const pools = new WeakMap<Db, Pool>()

/**
 * Opens a Postgres database (ADR-0027), brings it up to the current schema
 * and applies the first-boot seeds — what `openDatabase` does for a SQLite
 * file. The handle is typed as the SQLite one, as the tables are
 * (../schema.ts); everything past this module reaches it through the same
 * query builder calls.
 */
export async function openPostgres(url: string): Promise<Db> {
  const pool = new Pool({ connectionString: url })
  // An idle connection the server dropped must not take the process down.
  pool.on('error', (error) => console.error('postgres: idle connection failed', error))
  try {
    const db = drizzle({ client: pool, schema })
    await migrate(db, { migrationsFolder: PG_MIGRATIONS_DIR })
    const typed = db as unknown as Db
    pools.set(typed, pool)
    await seedAsync(typed)
    return typed
  } catch (error: unknown) {
    await pool.end()
    throw error
  }
}

/** Whether `db` is a Postgres handle this module opened. */
export function isPostgres(db: Db): boolean {
  return pools.has(db)
}

/** Whether a Postgres handle can still take queries. */
export function postgresOpen(db: Db): boolean {
  const pool = pools.get(db)
  return pool !== undefined && !pool.ended && !pool.ending
}

/** Closes a Postgres handle's connections; queries after this fail. */
export async function closePostgres(db: Db): Promise<void> {
  const pool = pools.get(db)
  if (pool !== undefined && !pool.ended && !pool.ending) await pool.end()
}

/** Where a Postgres handle points, without its password — for the boot log. */
export function describePostgres(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.password = ''
    return parsed.toString()
  } catch {
    return 'postgres (unparseable PHILO_DATABASE_URL)'
  }
}

/** Whether a Postgres handle has a query out or waiting for a connection — for tests that wait for quiet. */
export function postgresBusy(db: Db): boolean {
  const pool = pools.get(db)
  return pool !== undefined && (pool.idleCount < pool.totalCount || pool.waitingCount > 0)
}
