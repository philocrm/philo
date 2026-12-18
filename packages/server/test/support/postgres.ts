import { Client } from 'pg'

/*
 * Postgres for the test suite — ADR-0027. With PHILO_DB=postgres, every test
 * app gets a database of its own, copied from a template that
 * ./postgres-setup.ts migrates and seeds once per run. PHILO_TEST_DATABASE_URL
 * names a server and a database to connect to for creating the copies; the
 * role needs CREATEDB.
 */

export const TEMPLATE_DATABASE = 'philo_test_template'

/**
 * The role test apps connect as: not a superuser and without BYPASSRLS, as
 * Philo must run (ADR-0027), so row-level security holds in every test. It
 * owns the template, so it migrates it, and every copy.
 */
export const APP_ROLE = 'philo_test_app'
const APP_PASSWORD = 'philo-test'

export function adminUrl(): string {
  const url = process.env['PHILO_TEST_DATABASE_URL']
  if (url === undefined || url === '') throw new Error('PHILO_DB=postgres tests need PHILO_TEST_DATABASE_URL')
  return url
}

/** The admin URL pointed at another database on the same server. */
export function databaseUrl(name: string): string {
  const url = new URL(adminUrl())
  url.pathname = `/${name}`
  return url.toString()
}

/** A database on the same server as the app role sees it. */
export function appDatabaseUrl(name: string): string {
  const url = new URL(databaseUrl(name))
  url.username = APP_ROLE
  url.password = APP_PASSWORD
  return url.toString()
}

/** Creates the app role, or resets its password; run with the admin connection. */
export async function ensureAppRole(client: Client): Promise<void> {
  const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE])
  const verb = found.rowCount === 0 ? 'CREATE' : 'ALTER'
  await client.query(`${verb} ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${APP_PASSWORD}'`)
}

let counter = 0
const created: string[] = []

export async function withAdmin<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl() })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

/**
 * A new database copied from the template, with a form key of its own — the
 * template's is shared by every copy, and a fresh install never shares one.
 * Answers its URL; `dropTestDatabases` removes it.
 */
export async function createTestDatabase(): Promise<string> {
  counter += 1
  const name = `philo_test_${process.pid}_${counter}`
  await withAdmin((client) => client.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DATABASE} OWNER ${APP_ROLE}`))
  created.push(name)
  const client = new Client({ connectionString: databaseUrl(name) })
  await client.connect()
  try {
    await client.query(
      "UPDATE intake_forms SET form_key = replace(gen_random_uuid()::text, '-', '') || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)",
    )
  } finally {
    await client.end()
  }
  return appDatabaseUrl(name)
}

/** Drops every database `createTestDatabase` made, connections and all. */
export async function dropTestDatabases(): Promise<void> {
  const names = created.splice(0)
  if (names.length === 0) return
  await withAdmin(async (client) => {
    for (const name of names) await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  })
}
