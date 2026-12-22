import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { SINGLE_TENANT_ID } from '../../tenancy/single-tenant.ts'
import type { Db } from '../index.ts'
import { seedAsync } from '../seed.ts'
import * as schema from './schema.ts'
import { assertNotDowngraded } from '../upgrade.ts'

/**
 * Committed Postgres migrations — drizzle-pg/, three levels above this module
 * from `src/` and `dist/` alike.
 */
export const PG_MIGRATIONS_DIR = fileURLToPath(new URL('../../../drizzle-pg', import.meta.url))

const pools = new WeakMap<Db, Pool>()

/**
 * Opens a Postgres database (ADR-0027), brings it up to the current schema
 * and applies the first-boot seeds — what `openDatabase` does for a SQLite
 * file. The handle belongs to one tenant, `tenantId`: Postgres shows it no
 * other tenant's rows (ADR-0027). The handle is typed as the SQLite one, as the tables are
 * (../schema.ts); everything past this module reaches it through the same
 * query builder calls.
 */
export interface OpenPostgresOptions {
  /**
   * Bring the schema up to date. Off for a second tenant's handle on a
   * database boot already migrated — ADR-0030: migrations run once, not per tenant.
   */
  migrate?: boolean | undefined
  /** Most connections the handle holds at once. Unset: the driver's default. */
  maxConnections?: number | undefined
}

export async function openPostgres(
  url: string,
  tenantId: string = SINGLE_TENANT_ID,
  options: OpenPostgresOptions = {},
): Promise<Db> {
  const pool = new Pool({ connectionString: url, max: options.maxConnections })
  // Every connection is the tenant's: row-level security (drizzle-pg/0003)
  // and the tenant_id defaults read this setting, so the handle sees and
  // writes only this business's rows. It is the first statement each new
  // connection runs, before any query the pool hands it.
  pool.on('connect', (client) => {
    client.query("SELECT set_config('philo.tenant_id', $1, false)", [tenantId]).catch((error: unknown) => {
      console.error('postgres: could not set the tenant on a connection', error)
    })
  })
  // An idle connection the server dropped must not take the process down.
  pool.on('error', (error) => console.error('postgres: idle connection failed', error))
  try {
    const db = drizzle({ client: pool, schema })
    if (options.migrate ?? true) {
      // ADR-0039: never run against a database a newer version migrated.
      assertNotDowngraded(await newestAppliedPostgres(pool), PG_MIGRATIONS_DIR)
      await migrate(db, { migrationsFolder: PG_MIGRATIONS_DIR })
    }
    const role = await pool.query<{ exempt: boolean }>(
      'SELECT rolsuper OR rolbypassrls AS exempt FROM pg_roles WHERE rolname = current_user',
    )
    if (role.rows[0]?.exempt === true) {
      console.warn(
        'postgres: connected as a superuser or BYPASSRLS role, which row-level security does not apply to; connect as an ordinary role (docs/DEPLOYMENT.md, Postgres)',
      )
    }
    const typed = db as unknown as Db
    pools.set(typed, pool)
    await seedAsync(typed)
    return typed
  } catch (error: unknown) {
    await pool.end()
    throw error
  }
}

/** The newest migration a Postgres database has applied, or null for a fresh one. */
export async function newestAppliedPostgres(pool: Pool): Promise<number | null> {
  const table = await pool.query<{ found: string | null }>("SELECT to_regclass('drizzle.__drizzle_migrations') AS found")
  const found = table.rows[0]?.found
  if (found === null || found === undefined) return null
  const row = await pool.query<{ newest: string | null }>('SELECT max(created_at) AS newest FROM drizzle.__drizzle_migrations')
  const newest = row.rows[0]?.newest
  return newest === null || newest === undefined ? null : Number(newest)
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
