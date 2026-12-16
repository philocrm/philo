import type { BlobStore, StoredBlob } from '@philo/contracts'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'

/** The blob directory inside PHILO_DATA_DIR — ADR-0027. Backup copies it with the database. */
export const BLOB_DIRNAME = 'files'

const KEY = /^[0-9a-f]{32}$/
const STALE_TEMP_MS = 60 * 60 * 1000

/** A fresh key: 128 random bits, never derived from anything a user sent. */
export function newBlobKey(): string {
  return randomBytes(16).toString('hex')
}


function checked(key: string): string {
  if (!KEY.test(key)) throw new Error('invalid blob key')
  return key
}

/**
 * Bytes as files under the data dir — ADR-0027, the default store. A key's
 * file sits in a directory named for its first two characters, so no one
 * directory grows past a few thousand entries. Writes go to a temporary name,
 * are flushed, and are linked into place, so a reader never sees a partial
 * file and a crash leaves at most a temporary one, which `list` clears once
 * it is an hour old.
 */
export class FsBlobStore implements BlobStore {
  readonly root: string

  constructor(root: string) {
    this.root = root
  }

  private pathOf(key: string): string {
    const k = checked(key)
    return join(this.root, k.slice(0, 2), k)
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const path = this.pathOf(key)
    await mkdir(join(this.root, key.slice(0, 2)), { recursive: true })
    const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`
    // `wx`: never overwrite, also not a temporary file of a racing put.
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      // A link fails if the name exists, where a rename would replace it.
      await link(temp, path)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('blob key already stored', { cause: error })
      throw error
    } finally {
      await rm(temp, { force: true })
    }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array> | undefined> {
    const path = this.pathOf(key)
    const stream = createReadStream(path)
    // Open before answering, so a missing file is undefined here rather than an
    // error halfway through a response.
    const opened = await new Promise<boolean>((resolve, reject) => {
      stream.once('open', () => resolve(true))
      stream.once('error', (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? resolve(false) : reject(error)))
    })
    if (!opened) return undefined
    return Readable.toWeb(stream) as ReadableStream<Uint8Array>
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathOf(key), { force: true })
  }

  async *list(): AsyncIterable<StoredBlob> {
    let shards: string[]
    try {
      shards = await readdir(this.root)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue
      let names: string[]
      try {
        names = await readdir(join(this.root, shard))
      } catch {
        continue
      }
      for (const name of names) {
        const path = join(this.root, shard, name)
        let storedAt: Date
        try {
          storedAt = (await stat(path)).mtime
        } catch {
          continue // gone since the listing
        }
        if (name.endsWith('.tmp')) {
          // Left by a put that died: no key, so no row can name it.
          if (Date.now() - storedAt.getTime() > STALE_TEMP_MS) await rm(path, { force: true })
          continue
        }
        if (KEY.test(name) && name.slice(0, 2) === shard) yield { key: name, storedAt }
      }
    }
  }
}
