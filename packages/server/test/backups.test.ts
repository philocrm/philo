import { AwsClient } from 'aws4fetch'
import { createReadStream, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  backupIfDue,
  backupTargetFor,
  readLastBackup,
  registerBackupTarget,
  runBackup,
  updateBackupSchedule,
  verifyBackupFile,
} from '../src/backups/service.ts'
import { backupName, DiskBackupTarget, S3BackupTarget, type BackupTarget } from '../src/backups/target.ts'
import type { S3StoreConfig } from '../src/blobs/s3-store.ts'
import { loadConfig } from '../src/config.ts'
import { leads } from '../src/db/schema.ts'
import { importArchive } from '../src/transfer/archive.ts'
import { cleanupTestApps, createTestApp, setupAdmin, type TestApp } from './support/app.ts'
import { FAKE_S3_KEY_ID, FAKE_S3_SECRET, startFakeS3, type FakeS3 } from './support/fake-s3.ts'

// Backups — ADR-0039, roadmap 18.1.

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
  fake.objects.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'philo-backups-'))
  dirs.push(dir)
  return dir
}

async function withLead(testApp: TestApp): Promise<string> {
  const authorization = await setupAdmin(testApp)
  const created = await testApp.app.request('/api/v1/leads', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Avery Example', email: 'avery@example.com' }),
  })
  expect(created.status).toBe(201)
  return authorization
}

async function linesOf(file: string): Promise<string[]> {
  const lines: string[] = []
  for await (const line of createInterface({ input: createReadStream(file).pipe(createGunzip()) })) lines.push(line)
  return lines
}

async function* from(lines: string[]): AsyncIterable<string> {
  yield* lines
}

describe('backups', () => {
  it('backs up from the settings page, and the backup restores into a fresh instance', async () => {
    const dir = tempDir()
    const testApp = await createTestApp({ backupTarget: new DiskBackupTarget(dir) })
    const authorization = await withLead(testApp)
    const started = await testApp.app.request('/api/v1/settings/backups/run', {
      method: 'POST',
      headers: { authorization },
    })
    expect(started.status).toBe(202)
    const view = async () =>
      (
        (await (await testApp.app.request('/api/v1/settings/backups', { headers: { authorization } })).json()) as {
          backups: {
            running: boolean
            target: string
            last: { ok: boolean; name: string } | null
            held: { name: string }[]
          }
        }
      ).backups
    await vi.waitFor(async () => expect((await view()).last?.ok).toBe(true))
    const backups = await view()
    expect(backups.target).toBe(dir)
    expect(backups.held.map((one) => one.name)).toEqual([backups.last!.name])

    const file = join(dir, backups.last!.name)
    expect(await verifyBackupFile(file)).toMatchObject({ files: 0, importable: true })
    const fresh = await createTestApp()
    await importArchive(fresh.tenant, from(await linesOf(file)))
    expect((await fresh.db.select().from(leads)).map((lead) => lead.name)).toEqual(['Avery Example'])
  })

  it('keeps only the set number, newest first', async () => {
    const dir = tempDir()
    const testApp = await createTestApp({ backupTarget: new DiskBackupTarget(dir) })
    await withLead(testApp)
    expect((await updateBackupSchedule(testApp.tenant, { keep: 2 })).ok).toBe(true)
    for (const day of [1, 2, 3]) {
      const run = await runBackup(testApp.tenant, {
        scheduled: false,
        now: () => new Date(`2026-03-0${day}T03:00:00Z`),
      })
      expect(run.ok && run.value.ok).toBe(true)
    }
    expect(readdirSync(dir).toSorted()).toEqual([
      backupName(new Date('2026-03-02T03:00:00Z')),
      backupName(new Date('2026-03-03T03:00:00Z')),
    ])
  })

  it('runs once a day in the set local hour, only when on', async () => {
    const dir = tempDir()
    const testApp = await createTestApp({ backupTarget: new DiskBackupTarget(dir) })
    await withLead(testApp)
    const deps = { tenant: testApp.tenant }
    const at = new Date('2026-03-01T05:10:00Z')
    expect(await backupIfDue(deps, at)).toBeUndefined()
    await updateBackupSchedule(testApp.tenant, { enabled: true, hour: 5 })
    expect(await backupIfDue(deps, new Date('2026-03-01T04:10:00Z'))).toBeUndefined()
    expect((await backupIfDue(deps, at))?.ok).toBe(true)
    expect(await backupIfDue(deps, new Date('2026-03-01T05:20:00Z'))).toBeUndefined()
    expect((await backupIfDue(deps, new Date('2026-03-02T05:00:00Z')))?.ok).toBe(true)
    expect(readdirSync(dir)).toHaveLength(2)
  })

  it('catches up when the hour was missed, and a manual backup does not start a second one', async () => {
    const dir = tempDir()
    const testApp = await createTestApp({ backupTarget: new DiskBackupTarget(dir) })
    await withLead(testApp)
    const deps = { tenant: testApp.tenant }
    await updateBackupSchedule(testApp.tenant, { enabled: true, hour: 5 })
    expect((await backupIfDue(deps, new Date('2026-03-01T09:00:00Z')))?.ok).toBe(true)
    expect(await runBackup(testApp.tenant)).toMatchObject({ ok: true })
    expect(await backupIfDue(deps, new Date('2026-03-01T09:10:00Z'))).toBeUndefined()
    expect(await backupIfDue(deps, new Date('2026-03-02T04:00:00Z'))).toBeUndefined()
    expect((await backupIfDue(deps, new Date('2026-03-02T05:00:00Z')))?.ok).toBe(true)
  })

  it('records a failure, keeps the old backups, and tells the admins', async () => {
    const dir = tempDir()
    const disk = new DiskBackupTarget(dir)
    const testApp = await createTestApp({ backupTarget: disk })
    await withLead(testApp)
    await updateBackupSchedule(testApp.tenant, { enabled: true, hour: 5, keep: 1 })
    expect(await runBackup(testApp.tenant)).toMatchObject({ ok: true })
    const broken: BackupTarget = {
      describe: () => 'broken',
      save: () => Promise.reject(new Error('disk full')),
      list: () => disk.list(),
      remove: (name) => disk.remove(name),
    }
    registerBackupTarget(testApp.tenant, broken)
    const published: unknown[] = []
    testApp.tenant.live.listen((event) => published.push(event))
    const run = await backupIfDue({ tenant: testApp.tenant }, new Date('2026-03-01T05:10:00Z'))
    expect(run).toMatchObject({ ok: false, error: 'disk full', scheduled: true })
    expect(await readLastBackup(testApp.db)).toMatchObject({ ok: false, error: 'disk full' })
    expect(readdirSync(dir)).toHaveLength(1)
    expect(published).toContainEqual(expect.objectContaining({ title: 'A backup failed' }))
  })

  it('refuses a bad schedule, and says when no target is set up', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const patch = (body: unknown) =>
      testApp.app.request('/api/v1/settings/backups', {
        method: 'PATCH',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await patch({ hour: 24 })).status).toBe(400)
    expect((await patch({ keep: 0 })).status).toBe(400)
    expect((await patch({ enabled: 'yes' })).status).toBe(400)
    const saved = (await (await patch({ enabled: true, hour: 2, keep: 14 })).json()) as { backups: unknown }
    expect(saved.backups).toMatchObject({ enabled: true, hour: 2, keep: 14, target: null, held: [] })
    const run = await testApp.app.request('/api/v1/settings/backups/run', {
      method: 'POST',
      headers: { authorization },
    })
    expect(run.status).toBe(409)
    expect(await run.json()).toEqual({ error: 'no_target' })
  })
})

describe('backup targets and settings', () => {
  function fakeConfig(): S3StoreConfig {
    return {
      bucket: fake.bucket,
      region: 'us-east-1',
      endpoint: fake.endpoint,
      pathStyle: true,
      accessKeyId: FAKE_S3_KEY_ID,
      secretAccessKey: FAKE_S3_SECRET,
      prefix: 'files/',
    }
  }

  it('keeps backups in the bucket beside the files, not among them', async () => {
    const testApp = await createTestApp({ backupTarget: new S3BackupTarget(fakeConfig()) })
    await withLead(testApp)
    const run = await runBackup(testApp.tenant)
    expect(run.ok && run.value.ok).toBe(true)
    const name = run.ok ? run.value.name! : ''
    expect([...fake.objects.keys()]).toEqual([`files/backups/${name}`])
    const target = new S3BackupTarget(fakeConfig())
    expect((await target.list()).map((one) => one.name)).toEqual([name])
    await target.remove(name)
    expect(await target.list()).toEqual([])
  })

  it('reads the target from the environment', () => {
    const base = { PHILO_DATA_DIR: '/srv/philo' }
    expect(loadConfig(base).backup).toEqual({ kind: 'disk', dir: '/srv/philo/backups' })
    expect(loadConfig({ ...base, PHILO_BACKUP_DIR: '/mnt/backups' }).backup).toEqual({
      kind: 'disk',
      dir: '/mnt/backups',
    })
    expect(() => loadConfig({ ...base, PHILO_BACKUP_TARGET: 's3' })).toThrow(/PHILO_BACKUP_TARGET/)
    expect(() => loadConfig({ ...base, PHILO_BACKUP_TARGET: 'tape' })).toThrow(/PHILO_BACKUP_TARGET/)
    const config = loadConfig(base)
    expect(backupTargetFor(config, 'default').describe()).toBe('/srv/philo/backups')
    expect(backupTargetFor(config, 't_1').describe()).toBe('/srv/philo/backups/t_1/')
  })
})

const real = process.env.PHILO_TEST_S3_ENDPOINT

describe.runIf(real !== undefined)('S3 backups on a real service', () => {
  it('uploads a backup in one streamed put, lists and removes it', async () => {
    const config: S3StoreConfig = {
      bucket: process.env.PHILO_TEST_S3_BUCKET ?? 'philo-test',
      region: process.env.PHILO_TEST_S3_REGION ?? 'us-east-1',
      endpoint: real!,
      pathStyle: true,
      accessKeyId: process.env.PHILO_TEST_S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.PHILO_TEST_S3_SECRET_ACCESS_KEY ?? '',
      prefix: `run-${Date.now()}-${Math.random().toString(36).slice(2)}/`,
    }
    const client = new AwsClient({ ...config, service: 's3', retries: 0 })
    const made = await client.fetch(`${config.endpoint}/${config.bucket}`, { method: 'PUT' })
    await made.body?.cancel()
    const testApp = await createTestApp({ backupTarget: new S3BackupTarget(config) })
    await withLead(testApp)
    const run = await runBackup(testApp.tenant)
    expect(run).toMatchObject({ ok: true, value: { ok: true } })
    const target = new S3BackupTarget(config)
    const held = await target.list()
    expect(held).toHaveLength(1)
    expect(held[0]!.size).toBeGreaterThan(0)
    await target.remove(held[0]!.name)
    expect(await target.list()).toEqual([])
  })
})
