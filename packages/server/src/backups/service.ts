import { eq, inArray } from 'drizzle-orm'
import { activeAdmins, ROLES_ON_ACCOUNTS } from '../auth/access.ts'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import type { Config } from '../config.ts'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { settings } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import { sendPushToUsers, type PushDeps } from '../push/service.ts'
import { err, ok, type Result } from '../result.ts'
import { localClock, readTimezone } from '../settings/zone.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { SINGLE_TENANT_ID, type PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { exportArchive, ImportError, verifyArchive, type ArchiveCheck } from '../transfer/archive.ts'
import { urlUnder } from '../trim-slashes.ts'
import { backupName, DiskBackupTarget, S3BackupTarget, type BackupEntry, type BackupTarget } from './target.ts'

/*
 * Scheduled backups — ADR-0039, roadmap 18.1. A backup is the export archive,
 * taken from a snapshot while Philo runs, checked as it is written, kept at
 * the operator's target, and pruned to the admin's count.
 */

const KEYS = {
  enabled: 'backup.enabled',
  hour: 'backup.hour',
  keep: 'backup.keep',
  last: 'backup.last',
  scheduledOn: 'backup.scheduled_on',
} as const

export const DEFAULT_BACKUP_HOUR = 3
export const DEFAULT_BACKUP_KEEP = 7
export const MAX_BACKUP_KEEP = 90

export interface BackupSchedule {
  enabled: boolean
  /** The business's local hour a scheduled backup starts in, 0 to 23. */
  hour: number
  /** How many backups to keep; older ones go after a good one. */
  keep: number
}

/** How the last backup went. */
export interface BackupRun {
  at: string
  ok: boolean
  /** Set when it worked. */
  name?: string | undefined
  size?: number | undefined
  rows?: number | undefined
  files?: number | undefined
  /** Set when it failed: what went wrong, for the admin. */
  error?: string | undefined
  /** Whether the schedule started it, rather than a person. */
  scheduled: boolean
}

export type BackupSettingsError = 'invalid_enabled' | 'invalid_hour' | 'invalid_keep'

const targets = new WeakMap<PhiloTenantContext, BackupTarget>()

/** Where this business's backups go; set at boot from the environment. */
export function registerBackupTarget(ctx: PhiloTenantContext, target: BackupTarget): void {
  targets.set(ctx, target)
}

export function backupTargetOf(ctx: PhiloTenantContext): BackupTarget | undefined {
  return targets.get(ctx)
}

/**
 * The target `PHILO_BACKUP_*` names, for one business. With more than one
 * business on an instance, each keeps its backups in its own folder or prefix.
 */
export function backupTargetFor(config: Pick<Config, 'backup' | 'storage'>, tenantId: string): BackupTarget {
  const own = tenantId === SINGLE_TENANT_ID ? '' : `${tenantId}/`
  if (config.backup.kind === 'disk') return new DiskBackupTarget(join(config.backup.dir, own))
  if (config.storage.kind !== 's3') throw new Error('S3 backups need PHILO_STORAGE=s3')
  // The store prefix in front, so `backups/` sits beside the files, not among them.
  const { kind: _kind, ...store } = config.storage
  return new S3BackupTarget({ ...store, prefix: `${store.prefix}${own}` })
}

export async function readBackupSchedule(db: Db): Promise<BackupSchedule> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, [KEYS.enabled, KEYS.hour, KEYS.keep]))
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  const hour = Number(stored.get(KEYS.hour))
  const keep = Number(stored.get(KEYS.keep))
  return {
    enabled: stored.get(KEYS.enabled) === 'true',
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_BACKUP_HOUR,
    keep: Number.isInteger(keep) && keep >= 1 && keep <= MAX_BACKUP_KEEP ? keep : DEFAULT_BACKUP_KEEP,
  }
}

export async function readLastBackup(db: Db): Promise<BackupRun | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEYS.last))
  if (row === undefined) return null
  try {
    return JSON.parse(row.value) as BackupRun
  } catch {
    return null
  }
}

/** The local day the schedule last started a backup, `YYYY-MM-DD`. */
async function lastScheduledDay(db: Db, timezone: string): Promise<string | undefined> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEYS.scheduledOn))
  if (row !== undefined) return row.value
  // Before the day had its own record, the last run said it.
  const last = await readLastBackup(db)
  return last?.scheduled === true ? localClock(timezone, new Date(last.at)).today : undefined
}

async function write(ctx: PhiloTenantContext, pairs: [string, string][]): Promise<void> {
  await transaction(ctx, async (tx) => {
    for (const [key, value] of pairs) {
      await tx
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
    }
  })
}

export async function updateBackupSchedule(
  ctx: PhiloTenantContext,
  patch: Record<string, unknown>,
): Promise<Result<BackupSchedule, BackupSettingsError>> {
  const pairs: [string, string][] = []
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return err('invalid_enabled')
    pairs.push([KEYS.enabled, String(patch['enabled'])])
  }
  if ('hour' in patch) {
    const hour = patch['hour']
    if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) return err('invalid_hour')
    pairs.push([KEYS.hour, String(hour)])
  }
  if ('keep' in patch) {
    const keep = patch['keep']
    if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > MAX_BACKUP_KEEP) {
      return err('invalid_keep')
    }
    pairs.push([KEYS.keep, String(keep)])
  }
  await write(ctx, pairs)
  return ok(await readBackupSchedule(ctx.db))
}

/** Checks an export file on disk without writing anything — ADR-0039, `philo verify`. */
export async function verifyBackupFile(file: string): Promise<ArchiveCheck> {
  const input = createReadStream(file).pipe(createGunzip())
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    return await verifyArchive(lines)
  } catch (error: unknown) {
    // A gzip stream cut short or not gzip at all is a damaged file too.
    if (error instanceof ImportError) throw error
    throw new ImportError(`the file can't be read: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    lines.close()
    input.destroy()
  }
}

/** Writes this business's export to a new local file. */
export async function writeBackupFile(ctx: PhiloTenantContext, file: string): Promise<{ rows: number; files: number }> {
  const gzip = createGzip()
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  gzip.pipe(out)
  try {
    const counts = await exportArchive(ctx, async (line) => {
      if (!gzip.write(`${line}\n`)) await once(gzip, 'drain')
    })
    gzip.end()
    await finished(out)
    return counts
  } catch (error: unknown) {
    gzip.destroy()
    out.destroy()
    throw error
  }
}

const running = new WeakMap<PhiloTenantContext, Promise<BackupRun>>()

export type BackupError = 'no_target' | 'busy'

export function isBackupRunning(ctx: PhiloTenantContext): boolean {
  return running.has(ctx)
}

/**
 * Takes a backup now: export, check, keep, prune, record. A failure is
 * recorded and returned as a run with `ok: false`, never thrown. One at a
 * time per business.
 */
export async function runBackup(
  ctx: PhiloTenantContext,
  options: { scheduled: boolean; now?: () => Date } = { scheduled: false },
): Promise<Result<BackupRun, BackupError>> {
  const target = backupTargetOf(ctx)
  if (target === undefined) return err('no_target')
  if (running.has(ctx)) return err('busy')
  const now = options.now ?? (() => new Date())
  const work = (async (): Promise<BackupRun> => {
    const startedAt = now()
    const name = backupName(startedAt)
    const dir = await mkdtemp(join(tmpdir(), 'philo-backup-'))
    const file = join(dir, name)
    let run: BackupRun
    try {
      const counts = await writeBackupFile(ctx, file)
      // Read back before anything old is removed: a backup that can't be
      // restored must not replace one that can.
      const check = await verifyBackupFile(file)
      if (check.rows !== counts.rows || check.files !== counts.files)
        throw new Error('the backup did not read back whole')
      const { size } = await stat(file)
      await target.save(name, file)
      const { keep } = await readBackupSchedule(ctx.db)
      const held = await target.list()
      for (const old of held.slice(keep)) await target.remove(old.name)
      run = {
        at: startedAt.toISOString(),
        ok: true,
        name,
        size,
        rows: counts.rows,
        files: counts.files,
        scheduled: options.scheduled,
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('backup failed', error)
      run = { at: startedAt.toISOString(), ok: false, error: message.slice(0, 500), scheduled: options.scheduled }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    await write(ctx, [[KEYS.last, JSON.stringify(run)]])
    return run
  })()
  running.set(ctx, work)
  try {
    return ok(await work)
  } finally {
    running.delete(ctx)
  }
}

export async function listBackups(ctx: PhiloTenantContext): Promise<BackupEntry[]> {
  const target = backupTargetOf(ctx)
  return target === undefined ? [] : target.list()
}

export interface BackupJobDeps {
  tenant: PhiloTenantContext
  push?: PushDeps | undefined
}

/** Tells every admin, in the app and by push, that a scheduled backup failed. */
async function alertFailure(deps: BackupJobDeps, run: BackupRun): Promise<void> {
  const ctx = deps.tenant
  const notification = {
    title: 'A backup failed',
    body: run.error ?? 'The scheduled backup did not finish.',
    navigate: urlUnder(ctx.urls.appUrl, '/settings/backups'),
    tag: 'philo-backup',
  }
  ctx.live.publish(notification)
  if (deps.push === undefined) return
  const admins = await activeAdmins(ctx.db, deps.push.access ?? ROLES_ON_ACCOUNTS)
  // The error can hold a path or a host name.
  const alert = { title: notification.title, body: 'Open Philo to see why.' }
  await sendPushToUsers(deps.push, new Set(admins.map((row) => row.id)), { notification, alert }, 'backup failed')
}

/**
 * One pass of the schedule: back up once a day, from the admin's local hour
 * on, so an instance that was down in that hour, or a clock change that skips
 * it, still gets the day's backup. A failed one is not retried until the next
 * day, so a broken target doesn't fill the logs every few minutes.
 */
export async function backupIfDue(deps: BackupJobDeps, now: Date = new Date()): Promise<BackupRun | undefined> {
  const ctx = deps.tenant
  if (backupTargetOf(ctx) === undefined) return undefined
  const schedule = await readBackupSchedule(ctx.db)
  if (!schedule.enabled) return undefined
  const timezone = await readTimezone(ctx.db)
  const clock = localClock(timezone, now)
  if (clock.hour < schedule.hour || running.has(ctx)) return undefined
  if ((await lastScheduledDay(ctx.db, timezone)) === clock.today) return undefined
  // Written first: a backup that takes the process down must not start again on every boot.
  await write(ctx, [[KEYS.scheduledOn, clock.today]])
  const result = await runBackup(ctx, { scheduled: true, now: () => now })
  if (!result.ok) return undefined
  if (!result.value.ok) await alertFailure(deps, result.value)
  return result.value
}

const CHECK_EVERY_MS = 5 * 60 * 1000

export function startBackupSchedule(tenants: Tenants, depsOf: (ctx: PhiloTenantContext) => BackupJobDeps): () => void {
  return startTenantJob(tenants, 'backups', (ctx) => backupIfDue(depsOf(ctx)), CHECK_EVERY_MS)
}
