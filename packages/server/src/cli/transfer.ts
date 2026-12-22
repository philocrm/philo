import { once } from 'node:events'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { describeBlobStore, openConfiguredBlobStore } from '../blobs/open.ts'
import { loadConfig, tenantUrlsOf } from '../config.ts'
import { closeDatabase, describeDatabase, openConfiguredDatabase } from '../db/index.ts'
import { SingleTenantProvider } from '../tenancy/single-tenant.ts'
import { exportArchive, ImportError, importArchive } from '../transfer/archive.ts'
import type { CliIo } from './main.ts'

/**
 * `philo export <file>` — ADR-0027. Writes the instance this environment
 * configures (database and file store) to a gzipped export, to import into
 * another with `philo import`. Safe while Philo runs: it reads a snapshot (ADR-0039).
 */
export async function runExport(file: string, env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  if (existsSync(file)) {
    io.err(`${file} already exists; export to a new file.`)
    return 1
  }
  const config = loadConfig(env)
  const db = await openConfiguredDatabase(config)
  const tenant = (await SingleTenantProvider.open(db, openConfiguredBlobStore(config), {
    dataDir: config.dataDir,
    urls: tenantUrlsOf(config),
  })).resolve()
  const gzip = createGzip()
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  gzip.pipe(out)
  try {
    const counts = await exportArchive(tenant, async (line) => {
      if (!gzip.write(`${line}\n`)) await once(gzip, 'drain')
    })
    gzip.end()
    await finished(out)
    io.err(`Exported ${counts.rows} rows and ${counts.files} files from ${describeDatabase(config)} to ${file}.`)
    return 0
  } catch (error: unknown) {
    gzip.destroy()
    throw error
  } finally {
    await closeDatabase(db)
  }
}

/**
 * `philo import <file>` — ADR-0027. Reads an export into the instance this
 * environment configures, which must be fresh: no account, lead or message
 * yet. Run it before starting Philo on the new database.
 */
export async function runImport(file: string, env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  if (!existsSync(file)) {
    io.err(`No file at ${file}.`)
    return 1
  }
  const config = loadConfig(env)
  const db = await openConfiguredDatabase(config)
  const tenant = (await SingleTenantProvider.open(db, openConfiguredBlobStore(config), {
    dataDir: config.dataDir,
    urls: tenantUrlsOf(config),
  })).resolve()
  const input = createReadStream(file).pipe(createGunzip())
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    const counts = await importArchive(tenant, lines)
    io.err(
      `Imported ${counts.rows} rows into ${describeDatabase(config)} and ${counts.files} files into ${describeBlobStore(config)}.`,
    )
    return 0
  } catch (error: unknown) {
    if (error instanceof ImportError) {
      io.err(`Not imported: ${error.message}.`)
      return 1
    }
    throw error
  } finally {
    lines.close()
    input.destroy()
    await closeDatabase(db)
  }
}
