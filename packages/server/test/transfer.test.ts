import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip, gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { leadAttachments, leads as leadsTable, users } from '../src/db/schema.ts'
import { exportArchive, importArchive, tablesInOrder, verifyArchive, type ArchiveLine } from '../src/transfer/archive.ts'
import { cleanupTestApps, createTestApp, operatorAuth, setupAdmin, type TestApp } from './support/app.ts'
import { FAKE_S3_KEY_ID, FAKE_S3_SECRET, startFakeS3, type FakeS3 } from './support/fake-s3.ts'

const SERVER_DIR = join(import.meta.dirname, '..')
const dirs: string[] = []
let fake: FakeS3

beforeAll(async () => {
  fake = await startFakeS3()
})

afterAll(async () => {
  await fake.close()
})

afterEach(async () => {
  await cleanupTestApps()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'philo-transfer-'))
  dirs.push(dir)
  return dir
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>
}

/** An instance with an account, settings, two leads, a message and a file. */
async function populated(): Promise<{ testApp: TestApp; authorization: string; leadId: number }> {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  const headers = { authorization, 'content-type': 'application/json' }
  const created = await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'José Example', email: 'jose@example.com', details: { budget: 1200, note: 'café' } }),
  })
  expect(created.status).toBe(201)
  const leadId = ((await json(created)).lead as { id: number }).id
  await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Second', email: 'second@example.com' }),
  })
  const uploaded = await testApp.app.request(`/api/v1/leads/${leadId}/attachments?filename=note.txt`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'text/plain' },
    body: 'the bytes of a file',
  })
  expect(uploaded.status).toBe(201)
  const timezone = await testApp.app.request('/api/v1/settings/schedule', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ timezone: 'Europe/Lisbon' }),
  })
  expect(timezone.status).toBeLessThan(300)
  return { testApp, authorization, leadId }
}

async function exported(testApp: TestApp): Promise<string[]> {
  const lines: string[] = []
  await exportArchive(testApp.tenant, (line) => {
    lines.push(line)
  })
  return lines
}

async function* from(lines: string[]): AsyncIterable<string> {
  yield* lines
}

async function rawCount(testApp: TestApp, table: 'leads'): Promise<number> {
  const rows = await testApp.db.select().from(leadsTable)
  return table === 'leads' ? rows.length : 0
}

/** Every row of every table, as an export writes it, minus what a new export stamps. */
function rowsOf(lines: string[]): Record<string, unknown[]> {
  const rows: Record<string, unknown[]> = {}
  for (const line of lines.map((text) => JSON.parse(text) as ArchiveLine)) {
    if (line.kind === 'row') (rows[line.table] ??= []).push(line.row)
  }
  return rows
}

describe('export and import', () => {
  it('moves every row and file into a fresh instance, which then carries on', async () => {
    const { testApp, leadId } = await populated()
    const lines = await exported(testApp)
    expect(JSON.parse(lines[0]!)).toMatchObject({ kind: 'header', format: 'philo-export', version: 2 })
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ kind: 'end' })

    const target = await createTestApp()
    const counts = await importArchive(target.tenant, from(lines))
    expect(counts.files).toBe(1)
    expect(rowsOf(await exported(target))).toEqual(rowsOf(lines))

    // The file is in the new store, the imported admin signs in, and search finds the lead.
    const [row] = await target.db.select().from(leadAttachments)
    const body = await target.blobs.get(row!.blobKey!)
    expect(body).toBeDefined()
    expect(Buffer.from(await new Response(body).arrayBuffer()).toString()).toBe('the bytes of a file')

    // New rows take ids after the imported ones.
    const [admin] = await target.db.select({ id: users.id }).from(users)
    const authorization = await operatorAuth(target, admin!.id)
    const next = await target.app.request('/api/v1/leads', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'third@example.com' }),
    })
    expect(next.status).toBe(201)
    expect(((await json(next)).lead as { id: number }).id).toBeGreaterThan(leadId + 1)
    const search = await target.app.request('/api/v1/leads?search=jose', { headers: { authorization } })
    expect(((await json(search)).leads as { id: number }[]).map((lead) => lead.id)).toEqual([leadId])
  })

  it('refuses an instance already in use, and leaves it as it was', async () => {
    const { testApp } = await populated()
    const lines = await exported(testApp)
    const before = rowsOf(await exported(testApp))
    await expect(importArchive(testApp.tenant, from(lines))).rejects.toThrow(/already has users/)
    expect(rowsOf(await exported(testApp))).toEqual(before)
  })

  it('refuses an export from another version, or a damaged one', async () => {
    const { testApp } = await populated()
    const lines = await exported(testApp)
    const header = JSON.parse(lines[0]!) as { tables: Record<string, string[]> }
    header.tables['leads'] = [...header.tables['leads']!, 'aColumnFromTheFuture']
    const target = await createTestApp()
    await expect(importArchive(target.tenant, from([JSON.stringify(header), ...lines.slice(1)]))).rejects.toThrow(
      /different version/,
    )
    const damaged = lines.map((line) => {
      const parsed = JSON.parse(line) as ArchiveLine
      return parsed.kind === 'file' ? JSON.stringify({ ...parsed, data: Buffer.from('tampered').toString('base64') }) : line
    })
    await expect(importArchive(target.tenant, from(damaged))).rejects.toThrow(/does not match its digest/)
    await expect(importArchive(target.tenant, from(['not json']))).rejects.toThrow(/not JSON/)
  })

  it('refuses an export cut short, and the check finds the same problems without writing', async () => {
    const { testApp } = await populated()
    const lines = await exported(testApp)
    const target = await createTestApp()
    await expect(importArchive(target.tenant, from(lines.slice(0, -2)))).rejects.toThrow(/stops before its end/)
    const before = await rawCount(target, 'leads')
    expect(await verifyArchive(from(lines))).toMatchObject({ files: 1, importable: true })
    await expect(verifyArchive(from(lines.slice(0, -1)))).rejects.toThrow(/stops before its end/)
    await expect(verifyArchive(from([...lines.slice(0, -2), lines.at(-1)!]))).rejects.toThrow(/lines are missing/)
    const tampered = lines.map((line) => {
      const parsed = JSON.parse(line) as ArchiveLine
      return parsed.kind === 'file' ? JSON.stringify({ ...parsed, data: Buffer.from('x').toString('base64') }) : line
    })
    await expect(verifyArchive(from(tampered))).rejects.toThrow(/does not match its digest/)
    expect(await rawCount(target, 'leads')).toBe(before)
  })

  it('exports a consistent snapshot while the instance keeps writing', async () => {
    const { testApp, authorization } = await populated()
    const lines: string[] = []
    let wrote = false
    await exportArchive(testApp.tenant, async (line) => {
      lines.push(line)
      if (!wrote && (JSON.parse(line) as ArchiveLine).kind === 'file') {
        wrote = true
        // A write in the middle of the export neither waits for it nor shows up in it.
        const created = await testApp.app.request('/api/v1/leads', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Late', email: 'late@example.com' }),
        })
        expect(created.status).toBe(201)
      }
    })
    const names = (rowsOf(lines)['leads'] ?? []).map((row) => (row as { name: string }).name)
    expect(names.toSorted()).toEqual(['José Example', 'Second'])
    expect(await verifyArchive(from(lines))).toMatchObject({ rows: Object.values(rowsOf(lines)).flat().length })
  })

  it('orders tables so every foreign key points at rows already imported', () => {
    const seen = new Set<string>()
    for (const table of tablesInOrder()) {
      for (const to of table.references) expect(seen.has(to), `${table.name} -> ${to}`).toBe(true)
      seen.add(table.name)
    }
    expect(seen.size).toBeGreaterThan(20)
  })

  // The commands, run as an operator would: this test's database is exported,
  // imported by `philo import` into SQLite with files in S3, exported from
  // there by `philo export`, and imported back here. Nothing may change on
  // the way.
  it('round-trips through the commands, across databases and file stores', async () => {
    const { testApp } = await populated()
    const lines = await exported(testApp)
    const dir = tempDir()
    const first = join(dir, 'first.philo.gz')
    const second = join(dir, 'second.philo.gz')
    writeFileSync(first, gzipSync(`${lines.join('\n')}\n`))

    // On Postgres runs the commands use SQLite, crossing both ways; on SQLite
    // runs they stay on SQLite and cross only the file stores.
    const env = {
      PHILO_DATA_DIR: join(dir, 'data'),
      PHILO_STORAGE: 's3',
      PHILO_S3_BUCKET: fake.bucket,
      PHILO_S3_ENDPOINT: fake.endpoint,
      PHILO_S3_PREFIX: 'moved/',
      PHILO_S3_ACCESS_KEY_ID: FAKE_S3_KEY_ID,
      PHILO_S3_SECRET_ACCESS_KEY: FAKE_S3_SECRET,
    }
    for (const args of [
      ['import', first],
      ['export', second],
    ]) {
      // Asynchronously: the fake S3 answers from this process.
      const run = await promisify(execFile)(process.execPath, ['src/cli.ts', ...args], {
        cwd: SERVER_DIR,
        env: { PATH: process.env['PATH'], ...env },
        encoding: 'utf8',
      })
      expect(run.stderr, args.join(' ')).toMatch(/^(Imported|Exported) /)
    }
    expect([...fake.objects.keys()].every((key) => key.startsWith('moved/'))).toBe(true)
    expect(fake.objects.size).toBe(1)

    const back: string[] = []
    for await (const line of createInterface({ input: createReadStream(second).pipe(createGunzip()) })) back.push(line)
    expect(rowsOf(back)).toEqual(rowsOf(lines))
    const target = await createTestApp()
    await importArchive(target.tenant, from(back))
    expect(rowsOf(await exported(target))).toEqual(rowsOf(lines))
  })
})
