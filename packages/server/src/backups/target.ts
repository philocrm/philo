import { AwsClient } from 'aws4fetch'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  customerKeyHeaders,
  encodePath,
  expectOk,
  parseListing,
  s3BucketUrl,
  type S3StoreConfig,
} from '../blobs/s3-store.ts'

/** A backup kept at the target — ADR-0039. */
export interface BackupEntry {
  name: string
  size: number
  at: Date
}

/**
 * Where backups are kept — ADR-0039. The operator sets it in the environment
 * (`PHILO_BACKUP_DIR` or `PHILO_BACKUP_TARGET=s3`); nothing in the app can
 * point it elsewhere. Names are the backup's own, `philo-<UTC time>.philo.gz`.
 */
export interface BackupTarget {
  /** For the settings page and the logs: never a credential. */
  describe(): string
  /** Keeps the finished local file under `name`. The local file is gone after. */
  save(name: string, file: string): Promise<void>
  /** Every backup held, newest first. */
  list(): Promise<BackupEntry[]>
  remove(name: string): Promise<void>
}

/** What a backup is called: sorts by time, and tells a backup from anything else. */
export const BACKUP_NAME = /^philo-\d{8}-\d{6}Z\.philo\.gz$/

export function backupName(at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `philo-${stamp}Z.philo.gz`
}

function newestFirst(entries: BackupEntry[]): BackupEntry[] {
  return entries.toSorted((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
}

/** Backups as files in a directory on this machine. */
export class DiskBackupTarget implements BackupTarget {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  describe(): string {
    return this.dir
  }

  async save(name: string, file: string): Promise<void> {
    if (!BACKUP_NAME.test(name)) throw new Error(`not a backup name: ${name}`)
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await rename(file, join(this.dir, name))
  }

  async list(): Promise<BackupEntry[]> {
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const entries: BackupEntry[] = []
    for (const name of names) {
      if (!BACKUP_NAME.test(name)) continue
      const info = await stat(join(this.dir, name)).catch(() => undefined)
      if (info?.isFile() === true) entries.push({ name, size: info.size, at: info.mtime })
    }
    return newestFirst(entries)
  }

  async remove(name: string): Promise<void> {
    if (!BACKUP_NAME.test(name)) throw new Error(`not a backup name: ${name}`)
    await rm(join(this.dir, name), { force: true })
  }
}

/** Pages of a listing at most; plenty for a kept count of at most 90. */
const MAX_LIST_PAGES = 100

/**
 * Backups as objects in an S3 bucket, under the store's prefix plus
 * `backups/`. Uploaded with one streamed PUT (S3 takes up to 5 GB that way),
 * with the same customer key as the files when there is one.
 */
export class S3BackupTarget implements BackupTarget {
  private readonly client: AwsClient
  private readonly config: S3StoreConfig
  private readonly keyHeaders: Record<string, string>
  private readonly prefix: string

  constructor(config: S3StoreConfig) {
    this.config = config
    this.prefix = `${config.prefix}backups/`
    this.keyHeaders = config.encryptionKey === undefined ? {} : customerKeyHeaders(config.encryptionKey)
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: 's3',
      region: config.region,
      retries: 2,
    })
  }

  describe(): string {
    return `s3 bucket ${this.config.bucket} at ${this.config.endpoint}, under ${this.prefix}`
  }

  private url(name: string): string {
    if (!BACKUP_NAME.test(name)) throw new Error(`not a backup name: ${name}`)
    return `${s3BucketUrl(this.config)}${encodePath(this.prefix)}${name}`
  }

  async save(name: string, file: string): Promise<void> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
    const { size } = await stat(file)
    const res = await this.client.fetch(this.url(name), {
      method: 'PUT',
      body: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>,
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(size),
        'x-amz-content-sha256': hash.digest('hex'),
        ...this.keyHeaders,
      },
      duplex: 'half',
    } as RequestInit)
    await expectOk(res, 'PUT')
    await rm(file, { force: true })
  }

  async list(): Promise<BackupEntry[]> {
    const entries: BackupEntry[] = []
    let token: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({ 'list-type': '2', prefix: this.prefix })
      if (token !== undefined) query.set('continuation-token', token)
      const res = await this.client.fetch(`${s3BucketUrl(this.config)}?${query.toString()}`, { method: 'GET' })
      await expectOk(res, 'LIST', false)
      const listing = parseListing(await res.text())
      for (const object of listing.objects) {
        const name = object.key.slice(this.prefix.length)
        if (object.key.startsWith(this.prefix) && BACKUP_NAME.test(name)) {
          entries.push({ name, size: object.size, at: object.storedAt })
        }
      }
      if (listing.next === undefined) break
      token = listing.next
    }
    return newestFirst(entries)
  }

  async remove(name: string): Promise<void> {
    const res = await this.client.fetch(this.url(name), { method: 'DELETE' })
    if (res.status === 404) {
      await res.body?.cancel()
      return
    }
    await expectOk(res, 'DELETE')
  }
}
