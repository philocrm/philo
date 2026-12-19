import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/index.ts'
import { DB_FILENAME, MIGRATIONS_DIR, openDatabase } from '../src/db/index.ts'
import { DEFAULT_EMAIL_TEMPLATES, SEEDED_AT_KEY } from '../src/db/seed.ts'
import { apiKeyDisplayPrefix, generateApiKey, hashApiKey } from '../src/auth/api-keys.ts'
import { resolvePrincipal } from '../src/auth/middleware.ts'
import { BLOB_DIRNAME, FsBlobStore } from '../src/blobs/fs-store.ts'
import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { emailTemplates, intakeForms, leadEvents, leads, pipelines, settings, stages, users } from '../src/db/schema.ts'

interface Journal {
  entries: { idx: number; tag: string }[]
}

const tempDirs: string[] = []
const open: Db[] = []

afterEach(() => {
  for (const db of open.splice(0)) db.$client.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function openTracked(dataDir: string): Db {
  const db = openDatabase(dataDir)
  open.push(db)
  return db
}

const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as Journal

/** A copy of the migrations folder truncated to its first `count` migrations. */
function partialMigrationsDir(count: number): string {
  const dir = tempDir('philo-migrations-')
  mkdirSync(join(dir, 'meta'))
  const entries = journal.entries.slice(0, count)
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const entry of entries) {
    copyFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`))
  }
  return dir
}

/**
 * A database left at the first migration, already seeded and then worked in —
 * what an operator upgrading an installed instance actually hands the new
 * build. Its stage was renamed and its pipeline is not the seeded default, so
 * anything that re-seeds over an existing install shows up here.
 */
function seedSchemaDatabase(dataDir: string): void {
  const sqlite = new Database(join(dataDir, DB_FILENAME))
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite)
  migrate(db, { migrationsFolder: partialMigrationsDir(1) })

  const now = new Date()
  // Raw SQL: today's `pipelines` has funnel-settings columns this schema lacks.
  const pipelineId = Number(
    sqlite.prepare('INSERT INTO pipelines (name, created_at) VALUES (?, ?)').run('Recruiting', +now).lastInsertRowid,
  )
  // Raw SQL: today's `stages` has an `ask_field_id` this schema lacks.
  const stage = {
    id: Number(
      sqlite.prepare('INSERT INTO stages (pipeline_id, name, position) VALUES (?, ?, ?)').run(pipelineId, 'Applied', 0)
        .lastInsertRowid,
    ),
  }
  // Raw SQL, because the Drizzle schema describes today's `leads` and would name
  // columns the first migration never created.
  sqlite
    .prepare(
      'INSERT INTO leads (name, email, current_stage_id, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run('Dana Rivers', 'dana@example.com', stage.id, JSON.stringify({ endorsements: 'hazmat' }), +now, +now)
  sqlite
    .prepare("INSERT INTO lead_events (lead_id, type, payload, actor, created_at) VALUES (1, 'created', '{}', 'system', ?)")
    .run(+now)
  // Raw SQL for the same reason: today's `email_templates` has a funnel column.
  for (const template of DEFAULT_EMAIL_TEMPLATES) {
    sqlite
      .prepare('INSERT INTO email_templates (trigger, subject, body, updated_at) VALUES (?, ?, ?, ?)')
      .run(template.trigger, template.subject, template.body, +now)
  }
  db.insert(settings).values({ key: SEEDED_AT_KEY, value: now.toISOString(), updatedAt: now }).run()

  // Guards the fixture: if the first migration ever grows a search index, these
  // upgrade tests would silently stop exercising an upgrade at all.
  const fts = sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'leads_fts'").get()
  if (fts !== undefined) throw new Error('the seed schema already has leads_fts')
  sqlite.close()
}

/** Ids of the leads matching an FTS5 query. */
function search(db: Db, query: string): number[] {
  return db.$client
    .prepare<[string], { id: number }>(
      'SELECT l.id AS id FROM leads_fts JOIN leads l ON l.id = leads_fts.rowid WHERE leads_fts MATCH ?',
    )
    .all(query)
    .map((row) => row.id)
}

function appliedMigrations(db: Db): number {
  const row = db.$client
    .prepare<[], { count: number }>('SELECT count(*) AS count FROM __drizzle_migrations')
    .get()
  return row?.count ?? 0
}

describe('upgrading an existing database', () => {
  it('applies the migrations the old database is missing', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    expect(appliedMigrations(db)).toBe(journal.entries.length)
  })

  it('keeps the rows written before the upgrade', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    expect(db.select().from(leads).all()).toMatchObject([
      { name: 'Dana Rivers', email: 'dana@example.com', details: '{}' },
    ])
    expect(db.select().from(stages).all()).toMatchObject([{ name: 'Applied' }])
    // The timeline hangs off `leads` by a cascading foreign key, so it is the
    // first thing a careless rebuild of that table would lose.
    expect(db.select().from(leadEvents).all()).toHaveLength(1)
  })

  it('backfills pre-existing leads into the search index', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    expect(search(openTracked(dataDir), 'hazmat')).toHaveLength(1)
  })

  it('indexes leads written after the upgrade', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    const [stage] = db.select().from(stages).limit(1).all()
    db.insert(leads).values({ name: 'Sam Brooks', currentStageId: stage!.id }).run()
    expect(search(db, 'Brooks')).toHaveLength(1)
  })

  it('indexes details added after the upgrade', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    db.update(leads).set({ details: JSON.stringify({ callback: 'tuesday' }) }).run()
    expect(search(db, 'tuesday')).toHaveLength(1)
    expect(search(db, 'hazmat')).toHaveLength(1)
  })

  it('does not re-seed an install that was already seeded', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    expect(db.select().from(pipelines).all()).toMatchObject([{ name: 'Recruiting' }])
    expect(db.select().from(stages).all()).toMatchObject([{ name: 'Applied' }])
    expect(db.select().from(emailTemplates).all()).toHaveLength(DEFAULT_EMAIL_TEMPLATES.length)
  })
})

describe('the default intake form', () => {
  it('reaches an install upgraded from an earlier schema', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    expect(db.select().from(intakeForms).all()).toMatchObject([{ name: 'Default' }])
  })

  it('is not added to an install that already made its own', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite
      .prepare('INSERT INTO intake_forms (name, form_key, created_at) VALUES (?, ?, ?)')
      .run('Careers', 'existing-key', Date.now())
    sqlite.close()

    const db = openTracked(dataDir)
    expect(db.select().from(intakeForms).all()).toMatchObject([{ formKey: 'existing-key' }])
  })
})

describe('upgrading to multiple funnels', () => {
  it('puts the existing form and templates in the existing funnel', () => {
    const dataDir = tempDir('philo-upgrade-')
    seedSchemaDatabase(dataDir)
    const db = openTracked(dataDir)
    const [pipeline] = db.select().from(pipelines).all()
    expect(pipeline).toMatchObject({ name: 'Recruiting', fromName: '', replyTo: '', notifyRecipients: '[]' })
    expect(db.select().from(intakeForms).all().map((form) => form.pipelineId)).toEqual([pipeline!.id])
    const templates = db.select().from(emailTemplates).all()
    expect(templates.map((template) => template.trigger)).toEqual(
      DEFAULT_EMAIL_TEMPLATES.map((template) => template.trigger),
    )
    expect(templates.every((template) => template.pipelineId === pipeline!.id)).toBe(true)
  })

  it("gives a fresh install's form the seeded funnel", () => {
    const db = openTracked(tempDir('philo-fresh-'))
    const [pipeline] = db.select().from(pipelines).all()
    expect(db.select().from(intakeForms).all().map((form) => form.pipelineId)).toEqual([pipeline!.id])
  })
})

describe('re-running migrations', () => {
  it('is a no-op on an already current database', () => {
    const dataDir = tempDir('philo-upgrade-')
    const first = openTracked(dataDir)
    const applied = appliedMigrations(first)
    first.$client.close()

    const second = openTracked(dataDir)
    expect(appliedMigrations(second)).toBe(applied)
    expect(second.select().from(pipelines).all()).toHaveLength(1)
  })

  it('applies every migration in the journal on a fresh database', () => {
    const db = openTracked(tempDir('philo-fresh-'))
    expect(appliedMigrations(db)).toBe(journal.entries.length)
    expect(journal.entries.length).toBeGreaterThan(1)
  })
})

describe('API key ownership (ADR-0007)', () => {
  it('gives a key minted before the change to the instance\'s account', () => {
    const dataDir = tempDir('philo-keys-')
    const before = journal.entries.findIndex((entry) => entry.tag.endsWith('_api_key_owner'))
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(before) })
    sqlite.prepare("INSERT INTO users (email, password_hash, created_at, updated_at) VALUES ('owner@example.com', 'x', 0, 0)").run()
    sqlite
      .prepare("INSERT INTO api_keys (name, key_hash, key_prefix, created_at) VALUES ('Cron job', 'hash', 'philo_abcd', 0)")
      .run()
    sqlite.close()

    const db = openTracked(dataDir)
    const rows = db.$client.prepare('SELECT user_id AS userId FROM api_keys').all()
    expect(rows).toEqual([{ userId: 1 }])
  })
})

describe('roles (ADR-0012)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_user_roles'))!

  it('adds the columns in place, never rebuilding users', () => {
    // A rebuild drops `users`, and the drop cascades to every key, token and
    // push subscription the moment foreign keys are on.
    const sql = readFileSync(join(MIGRATIONS_DIR, `${migration.tag}.sql`), 'utf8')
    expect(sql).not.toMatch(/DROP TABLE|CREATE TABLE|RENAME/i)
  })

  it('makes every existing account an admin and keeps what it holds', async () => {
    const dataDir = tempDir('philo-roles-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    sqlite.prepare("INSERT INTO users (email, password_hash, created_at, updated_at) VALUES ('owner@example.com', 'x', 0, 0)").run()
    const key = generateApiKey()
    sqlite
      .prepare('INSERT INTO api_keys (name, key_hash, key_prefix, created_at, user_id) VALUES (?, ?, ?, 0, 1)')
      .run('Cron job', hashApiKey(key), apiKeyDisplayPrefix(key))
    sqlite
      .prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (1, 'https://push.example.com/1', 'p', 'a', 0)")
      .run()
    sqlite
      .prepare("INSERT INTO oauth_clients (client_id, redirect_uris, token_endpoint_auth_method, created_at) VALUES ('c1', '[]', 'none', 0)")
      .run()
    sqlite
      .prepare("INSERT INTO refresh_tokens (token_hash, client_id, user_id, scope, created_at, expires_at) VALUES ('rt', 'c1', 1, 'mcp', 0, 1)")
      .run()
    sqlite.close()

    const before = Date.now()
    const db = openTracked(dataDir)
    const count = (table: string) =>
      (db.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
    expect([count('api_keys'), count('push_subscriptions'), count('refresh_tokens')]).toEqual([1, 1, 1])
    const [owner] = db.select({ role: users.role, confirmed: users.roleConfirmedAt, disabled: users.disabledAt }).from(users).all()
    expect(owner?.role).toBe('admin')
    expect(owner?.disabled).toBeNull()
    // Confirmed at upgrade time, so an external-IdP account's keys get the full window.
    expect(owner!.confirmed!.getTime()).toBeGreaterThanOrEqual(before - 1000)

    const tenant = (await SingleTenantProvider.open(db, new FsBlobStore(join(dataDir, BLOB_DIRNAME)), {
      dataDir,
      urls: { publicBaseUrl: 'https://crm.example.com', appUrl: 'https://crm.example.com', mcpUrl: 'https://crm.example.com/mcp' },
    })).resolve()
    const principal = await resolvePrincipal({ tenant, trustProxy: false }, key)
    expect(principal).toMatchObject({ role: 'admin', actor: 'api_key:1' })
  })
})

describe('stage timers (ADR-0014)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_stage_timers'))!

  it('adds the columns in place, never rebuilding leads', () => {
    // A rebuild of `leads` drops the FTS triggers — CONTRIBUTING.md.
    const sql = readFileSync(join(MIGRATIONS_DIR, `${migration.tag}.sql`), 'utf8')
    expect(sql).not.toMatch(/DROP TABLE|CREATE TABLE|RENAME/i)
  })

  it('backfills time in stage from the latest stage change, else creation, and no contact', () => {
    const dataDir = tempDir('philo-timers-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    const pipelineId = sqlite.prepare("INSERT INTO pipelines (name, created_at) VALUES ('Default', 0)").run().lastInsertRowid
    const stage = sqlite.prepare("INSERT INTO stages (pipeline_id, name, position) VALUES (?, 'New', 0)").run(pipelineId).lastInsertRowid
    const insertLead = sqlite.prepare(
      "INSERT INTO leads (email, current_stage_id, fields, details, is_spam, created_at, updated_at) VALUES (?, ?, '{}', '{}', 0, ?, ?)",
    )
    const moved = insertLead.run('moved@example.com', stage, 1_000, 1_000).lastInsertRowid
    const never = insertLead.run('never@example.com', stage, 2_000, 2_000).lastInsertRowid
    const event = sqlite.prepare("INSERT INTO lead_events (lead_id, type, payload, actor, created_at) VALUES (?, ?, '{}', 'system', ?)")
    event.run(moved, 'created', 1_000)
    event.run(moved, 'stage_changed', 5_000)
    event.run(moved, 'stage_changed', 9_000)
    event.run(moved, 'note_added', 12_000)
    event.run(never, 'created', 2_000)
    sqlite.close()

    const db = openTracked(dataDir)
    const rows = db
      .select({ email: leads.email, entered: leads.stageEnteredAt, contact: leads.lastContactAt })
      .from(leads)
      .all()
      .map((row) => ({ email: row.email, entered: row.entered.getTime(), contact: row.contact }))
    expect(rows).toEqual([
      { email: 'moved@example.com', entered: 9_000, contact: null },
      { email: 'never@example.com', entered: 2_000, contact: null },
    ])
  })
})

describe('typed fields (ADR-0014)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_typed_fields'))!

  it('adds the lead columns in place, never rebuilding leads', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, `${migration.tag}.sql`), 'utf8')
    expect(sql).not.toMatch(/DROP TABLE `leads`|CREATE TABLE `leads`|RENAME/i)
  })

  it('keeps existing leads searchable, with empty values and no issues', () => {
    const dataDir = tempDir('philo-fields-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    const pipelineId = sqlite.prepare("INSERT INTO pipelines (name, created_at) VALUES ('Default', 0)").run().lastInsertRowid
    const stage = sqlite.prepare("INSERT INTO stages (pipeline_id, name, position) VALUES (?, 'New', 0)").run(pipelineId).lastInsertRowid
    sqlite
      .prepare(
        "INSERT INTO leads (name, email, current_stage_id, fields, details, is_spam, created_at, updated_at) VALUES ('Quincy Old', 'q@example.com', ?, '{\"answer\":\"zebra\"}', '{}', 0, 0, 0)",
      )
      .run(stage)
    sqlite.close()

    const db = openTracked(dataDir)
    const [lead] = db.select({ values: leads.fieldValues, issues: leads.fieldIssues }).from(leads).all()
    expect(lead).toEqual({ values: '{}', issues: '[]' })
    const hits = db.$client.prepare("SELECT rowid FROM leads_fts WHERE leads_fts MATCH 'zebra'").all()
    expect(hits).toHaveLength(1)
    // A malformed write is refused by the column's own CHECK.
    expect(() => db.$client.prepare("UPDATE leads SET field_values = 'nope'").run()).toThrow(/CHECK/)
  })
})

describe('screening checklists (ADR-0014)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_screening_checklists'))!

  it('adds the lead column in place, never rebuilding leads', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, `${migration.tag}.sql`), 'utf8')
    expect(sql).not.toMatch(/DROP TABLE `leads`|CREATE TABLE `leads`|RENAME|leads_fts/i)
  })

  it('gives existing leads an empty checklist and keeps them searchable', () => {
    const dataDir = tempDir('philo-checklist-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    const pipelineId = sqlite.prepare("INSERT INTO pipelines (name, created_at) VALUES ('Default', 0)").run().lastInsertRowid
    const stage = sqlite.prepare("INSERT INTO stages (pipeline_id, name, position) VALUES (?, 'New', 0)").run(pipelineId).lastInsertRowid
    sqlite
      .prepare(
        "INSERT INTO leads (name, email, current_stage_id, fields, details, is_spam, created_at, updated_at) VALUES ('Quincy Old', 'q@example.com', ?, '{\"answer\":\"zebra\"}', '{}', 0, 0, 0)",
      )
      .run(stage)
    sqlite.close()

    const db = openTracked(dataDir)
    const [lead] = db.select({ checklist: leads.checklist }).from(leads).all()
    expect(lead).toEqual({ checklist: '{}' })
    expect(db.$client.prepare("SELECT rowid FROM leads_fts WHERE leads_fts MATCH 'zebra'").all()).toHaveLength(1)
    expect(() => db.$client.prepare("UPDATE leads SET checklist = 'nope'").run()).toThrow(/CHECK/)
  })
})

describe('lead attribution (ADR-0018)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_lead_attribution'))!

  it('adds the lead column in place, never rebuilding leads or touching search', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, `${migration.tag}.sql`), 'utf8')
    expect(sql).not.toMatch(/DROP TABLE `leads`|CREATE TABLE `leads`|RENAME|leads_fts/i)
  })

  it('backfills UTM tags and click ids from fields, under the intake caps', () => {
    const dataDir = tempDir('philo-attribution-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    const pipelineId = sqlite.prepare("INSERT INTO pipelines (name, created_at) VALUES ('Default', 0)").run().lastInsertRowid
    const stage = sqlite.prepare("INSERT INTO stages (pipeline_id, name, position) VALUES (?, 'New', 0)").run(pipelineId).lastInsertRowid
    const insert = sqlite.prepare(
      "INSERT INTO leads (email, current_stage_id, fields, details, is_spam, created_at, updated_at) VALUES (?, ?, ?, '{}', 0, 0, 0)",
    )
    insert.run('tagged@example.com', stage, JSON.stringify({
      utm_source: '  Facebook ',
      utm_campaign: 'x'.repeat(201),
      utm_medium: ['cpc', 'email'],
      utm_term: 'bad\u0007value',
      utm_content: '',
      fbclid: 'IwAR-abc_123',
      gclid: 'not a click id',
      li_fat_id: 'li.1~2',
      answer: 'zebra',
    }))
    insert.run('plain@example.com', stage, JSON.stringify({ answer: 'zebra' }))
    sqlite.close()

    const db = openTracked(dataDir)
    const rows = db.select({ email: leads.email, attribution: leads.attribution }).from(leads).all()
    expect(rows.map((row) => ({ email: row.email, attribution: JSON.parse(row.attribution) as unknown }))).toEqual([
      { email: 'tagged@example.com', attribution: { utmSource: 'Facebook', fbclid: 'IwAR-abc_123', liFatId: 'li.1~2' } },
      { email: 'plain@example.com', attribution: {} },
    ])
    // Still searchable, and a malformed write is refused by the column's own CHECK.
    expect(db.$client.prepare("SELECT rowid FROM leads_fts WHERE leads_fts MATCH 'zebra'").all()).toHaveLength(2)
    expect(() => db.$client.prepare("UPDATE leads SET attribution = 'nope'").run()).toThrow(/CHECK/)
  })
})

describe('contact fields (ADR-0023)', () => {
  const migration = journal.entries.find((entry) => entry.tag.endsWith('_conversion_send_once'))!

  it('keeps what each existing connection sent', () => {
    const dataDir = tempDir('philo-contact-fields-')
    const sqlite = new Database(join(dataDir, DB_FILENAME))
    sqlite.pragma('foreign_keys = ON')
    migrate(drizzle(sqlite), { migrationsFolder: partialMigrationsDir(migration.idx) })
    const pipelineId = sqlite.prepare("INSERT INTO pipelines (name, created_at) VALUES ('Default', 0)").run().lastInsertRowid
    const insert = sqlite.prepare(
      "INSERT INTO conversion_connections (pipeline_id, provider, send_contact, actor, created_at) VALUES (?, ?, ?, 'user:1', 0)",
    )
    insert.run(pipelineId, 'meta', 1)
    insert.run(pipelineId, 'google', 0)
    sqlite.close()

    const db = openTracked(dataDir)
    expect(db.$client.prepare('SELECT provider, contact_fields AS fields FROM conversion_connections ORDER BY id').all()).toEqual([
      { provider: 'meta', fields: '["email","phone"]' },
      { provider: 'google', fields: '[]' },
    ])
  })
})
