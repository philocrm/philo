import type Database from 'better-sqlite3'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/*
 * Upgrades — ADR-0039, roadmap 18.2. Before migrating, Philo refuses a
 * database a newer version already migrated (running it would read tables it
 * doesn't know), and on SQLite keeps a copy of the file from before the
 * migrations it is about to apply.
 */

/** The newest migration this build carries, by its drizzle-kit timestamp. */
export function newestMigration(folder: string): number {
  const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as {
    entries: { when: number }[]
  }
  return Math.max(0, ...journal.entries.map((entry) => entry.when))
}

/** How many migrations this build carries. */
export function migrationCount(folder: string): number {
  const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as { entries: unknown[] }
  return journal.entries.length
}

export class DowngradeError extends Error {}

/** Throws when the database holds a migration newer than any this build has. */
export function assertNotDowngraded(newestApplied: number | null, folder: string): void {
  if (newestApplied === null) return
  if (newestApplied > newestMigration(folder)) {
    throw new DowngradeError(
      'this database was upgraded by a newer version of Philo; run that version (or newer), or restore a backup taken before the upgrade',
    )
  }
}

/** The newest migration a SQLite database has applied, or null for a fresh one. */
export function newestAppliedSqlite(sqlite: Database.Database): number | null {
  const table = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get()
  if (table === undefined) return null
  const row = sqlite
    .prepare<[], { newest: number | null }>('SELECT max(created_at) AS newest FROM __drizzle_migrations')
    .get()
  return row?.newest ?? null
}

/** Copies kept from before upgrades; the oldest go first. */
const KEEP_COPIES = 3
export const PRE_UPGRADE_DIRNAME = 'pre-upgrade'

/**
 * Before applying migrations to a database that has some already, writes a
 * consistent copy of it (`VACUUM INTO`) to `dataDir/pre-upgrade/`, so a failed
 * or unwanted upgrade can be undone by putting the copy back with the older
 * version. Keeps the last three. Answers the copy's path, or undefined when
 * there is nothing to migrate.
 */
export function copyBeforeUpgrade(
  sqlite: Database.Database,
  dataDir: string,
  folder: string,
  now: Date = new Date(),
): string | undefined {
  const applied = newestAppliedSqlite(sqlite)
  if (applied === null || applied >= newestMigration(folder)) return undefined
  const dir = join(dataDir, PRE_UPGRADE_DIRNAME)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const path = join(dir, `philo-${stamp}Z.db`)
  sqlite.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`)
  const copies = readdirSync(dir)
    .filter((name) => /^philo-\d{8}-\d{6}Z\.db$/.test(name))
    .toSorted()
  for (const old of copies.slice(0, Math.max(0, copies.length - KEEP_COPIES))) rmSync(join(dir, old), { force: true })
  return path
}

/** How many migrations the database has applied, on either backend. */
export async function appliedMigrationCount(
  db: {
    $client: unknown
  },
  kind: 'sqlite' | 'postgres',
): Promise<number> {
  if (kind === 'postgres') {
    const client = db.$client as { query: (text: string) => Promise<{ rows: { count: string }[] }> }
    const result = await client.query('SELECT count(*) AS count FROM drizzle.__drizzle_migrations')
    return Number(result.rows[0]?.count ?? 0)
  }
  const sqlite = db.$client as Database.Database
  return sqlite.prepare<[], { count: number }>('SELECT count(*) AS count FROM __drizzle_migrations').get()?.count ?? 0
}
