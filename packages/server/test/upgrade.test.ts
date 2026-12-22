import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, MIGRATIONS_DIR, openDatabase } from '../src/db/index.ts'
import { DB_KIND } from '../src/db/kind.ts'
import {
  copyBeforeUpgrade,
  DowngradeError,
  migrationCount,
  newestMigration,
  PRE_UPGRADE_DIRNAME,
} from '../src/db/upgrade.ts'
import { openPostgres, PG_MIGRATIONS_DIR } from '../src/db/pg/index.ts'
import { Client } from 'pg'
import { createTestDatabase, databaseUrl } from './support/postgres.ts'
import { checkForUpdate, isNewer, RELEASES_URL } from '../src/update-check.ts'
import { VERSION } from '../src/version.ts'
import { cleanupTestApps, createTestApp, setupAdmin } from './support/app.ts'

// Upgrades and server status — ADR-0039, roadmap 18.2.

const dirs: string[] = []

afterEach(async () => {
  await cleanupTestApps()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'philo-upgrade-'))
  dirs.push(dir)
  return dir
}

describe.runIf(DB_KIND === 'sqlite')('upgrading a SQLite database', () => {
  it('refuses a database a newer version migrated', async () => {
    const dir = tempDir()
    await closeDatabase(openDatabase(dir))
    const sqlite = new Database(join(dir, 'philo.db'))
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('from-the-future', newestMigration(MIGRATIONS_DIR) + 1)
    sqlite.close()
    expect(() => openDatabase(dir)).toThrow(DowngradeError)
  })

  it('copies the file before applying migrations, keeping the last three', () => {
    const dir = tempDir()
    const sqlite = new Database(':memory:')
    sqlite.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC)')
    expect(copyBeforeUpgrade(sqlite, dir, MIGRATIONS_DIR)).toBeUndefined()
    sqlite.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('old', 1)
    for (const day of [1, 2, 3, 4]) {
      const copy = copyBeforeUpgrade(sqlite, dir, MIGRATIONS_DIR, new Date(`2026-03-0${day}T00:00:00Z`))
      expect(copy !== undefined && existsSync(copy)).toBe(true)
    }
    expect(readdirSync(join(dir, PRE_UPGRADE_DIRNAME)).toSorted()).toEqual([
      'philo-20260302-000000Z.db',
      'philo-20260303-000000Z.db',
      'philo-20260304-000000Z.db',
    ])
    sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('new', newestMigration(MIGRATIONS_DIR))
    expect(copyBeforeUpgrade(sqlite, dir, MIGRATIONS_DIR)).toBeUndefined()
    sqlite.close()
  })
})

describe.runIf(DB_KIND === 'postgres')('upgrading a Postgres database', () => {
  it('refuses a database a newer version migrated', async () => {
    const url = await createTestDatabase()
    const name = new URL(url).pathname.slice(1)
    const admin = new Client({ connectionString: databaseUrl(name) })
    await admin.connect()
    try {
      await admin.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [
        'from-the-future',
        newestMigration(PG_MIGRATIONS_DIR) + 1,
      ])
    } finally {
      await admin.end()
    }
    await expect(openPostgres(url)).rejects.toThrow(DowngradeError)
  })
})

describe('the update check', () => {
  it('compares versions', () => {
    expect(isNewer('0.13.0', '0.12.9')).toBe(true)
    expect(isNewer('v1.0.0', '0.99.0')).toBe(true)
    expect(isNewer('0.12.0', '0.12.0')).toBe(false)
    expect(isNewer('0.12.0', '0.12.1')).toBe(false)
    expect(isNewer('nightly', '0.12.0')).toBe(false)
  })

  it('reads the latest release, and keeps what it knew when offline', async () => {
    const asked: string[] = []
    const answering = (async (url: string) => {
      asked.push(url)
      return new Response(JSON.stringify({ tag_name: 'v999.0.0' }), { status: 200 })
    }) as unknown as typeof fetch
    expect(await checkForUpdate(answering, new Date('2026-03-01T00:00:00Z'))).toEqual({
      latest: '999.0.0',
      available: true,
      checkedAt: '2026-03-01T00:00:00.000Z',
    })
    expect(asked).toEqual([RELEASES_URL])
    const offline = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect((await checkForUpdate(offline)).latest).toBe('999.0.0')
  })
})

describe('server status', () => {
  it('shows an admin the version, backends, migrations and jobs', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const res = await testApp.app.request('/api/v1/settings/status', { headers: { authorization } })
    expect(res.status).toBe(200)
    const { status } = (await res.json()) as { status: Record<string, unknown> }
    const folder = DB_KIND === 'postgres' ? join(MIGRATIONS_DIR, '..', 'drizzle-pg') : MIGRATIONS_DIR
    expect(status).toMatchObject({
      version: VERSION,
      database: DB_KIND,
      files: 'disk',
      migrations: { applied: migrationCount(folder), known: migrationCount(folder) },
      backups: { target: null, last: null },
    })
    expect(Array.isArray(status['jobs'])).toBe(true)
  })
})
