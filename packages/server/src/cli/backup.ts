import { existsSync } from 'node:fs'
import { backupTargetFor, registerBackupTarget, runBackup, verifyBackupFile } from '../backups/service.ts'
import { openConfiguredBlobStore } from '../blobs/open.ts'
import { loadConfig, tenantUrlsOf } from '../config.ts'
import { closeDatabase, openConfiguredDatabase } from '../db/index.ts'
import { SingleTenantProvider } from '../tenancy/single-tenant.ts'
import { ImportError } from '../transfer/archive.ts'
import type { CliIo } from './main.ts'

/**
 * `philo backup` — ADR-0039. Takes a backup now, to the target the
 * environment names, the same way the schedule does. Safe while Philo runs.
 */
export async function runBackupCommand(env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const config = loadConfig(env)
  const db = await openConfiguredDatabase(config)
  try {
    const tenant = (
      await SingleTenantProvider.open(db, openConfiguredBlobStore(config), {
        dataDir: config.dataDir,
        urls: tenantUrlsOf(config),
      })
    ).resolve()
    const target = backupTargetFor(config, tenant.tenantId)
    registerBackupTarget(tenant, target)
    const result = await runBackup(tenant, { scheduled: false })
    if (!result.ok) {
      io.err(`Not backed up: ${result.error}.`)
      return 1
    }
    const run = result.value
    if (!run.ok) {
      io.err(`Backup failed: ${run.error ?? 'unknown error'}.`)
      return 1
    }
    io.err(`Backed up ${run.rows} rows and ${run.files} files to ${run.name} in ${target.describe()}.`)
    return 0
  } finally {
    await closeDatabase(db)
  }
}

/**
 * `philo verify <file>` — ADR-0039. Reads a backup or export through and
 * checks every line and file, writing nothing. Exit 0 when it can be
 * restored with `philo import` on this version.
 */
export async function runVerify(file: string, io: CliIo): Promise<number> {
  if (!existsSync(file)) {
    io.err(`No file at ${file}.`)
    return 1
  }
  try {
    const check = await verifyBackupFile(file)
    io.out(`${file}: whole, from ${check.exportedAt}, ${check.rows} rows and ${check.files} files.`)
    if (!check.importable) {
      io.err('It was made by a different version of Philo: import it with that version.')
      return 1
    }
    return 0
  } catch (error: unknown) {
    if (error instanceof ImportError) {
      io.err(`${file}: ${error.message}.`)
      return 1
    }
    throw error
  }
}
