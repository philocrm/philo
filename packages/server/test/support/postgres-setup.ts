import { closeDatabase } from '../../src/db/index.ts'
import { openPostgres } from '../../src/db/pg/index.ts'
import { APP_ROLE, appDatabaseUrl, ensureAppRole, TEMPLATE_DATABASE, withAdmin } from './postgres.ts'

/**
 * Vitest global setup: with PHILO_DB=postgres, migrates and seeds the template
 * every test database is copied from (./postgres.ts). A no-op on SQLite.
 */
export async function setup(): Promise<void> {
  if (process.env['PHILO_DB'] !== 'postgres') return
  await withAdmin(async (client) => {
    const stale = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'philo_test_%'")
    for (const { datname } of stale.rows) await client.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`)
    await ensureAppRole(client)
    await client.query(`CREATE DATABASE ${TEMPLATE_DATABASE} OWNER ${APP_ROLE}`)
  })
  const db = await openPostgres(appDatabaseUrl(TEMPLATE_DATABASE))
  await closeDatabase(db)
}
