import type { BlobStore } from '@philo/contracts'
import { createHash } from 'node:crypto'
import { and, eq, inArray, isNotNull, isNull, notInArray } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { blobDeletions, heldAttachments, leadAttachmentBlobs, leadAttachments } from '../db/schema.ts'
import { newBlobKey } from './fs-store.ts'

/**
 * Keeping the blob store in step with the rows that name its keys — ADR-0027.
 * Bytes are stored before their row commits and deleted after it goes, so the
 * store can briefly hold bytes no row names; nothing here ever leaves a row
 * naming bytes that are gone.
 */

const BATCH = 50
/** How old unnamed bytes must be before the sweep takes them: longer than any upload's commit. */
export const ORPHAN_GRACE_MS = 60 * 60 * 1000
const DRAIN_EVERY_MS = 60 * 1000
const SWEEP_EVERY_MS = 60 * 60 * 1000

function named(db: Db, keys: string[]): Set<string> {
  if (keys.length === 0) return new Set()
  const onLeads = db
    .select({ key: leadAttachments.blobKey })
    .from(leadAttachments)
    .where(inArray(leadAttachments.blobKey, keys))
    .all()
  const held = db
    .select({ key: heldAttachments.blobKey })
    .from(heldAttachments)
    .where(inArray(heldAttachments.blobKey, keys))
    .all()
  return new Set([...onLeads, ...held].map((row) => row.key).filter((key) => key !== null))
}

const draining = new WeakMap<BlobStore, Promise<number>>()

/**
 * Deletes the bytes of rows that are gone, as the delete triggers queued them.
 * A key a row names again (a held file that became a lead's) is only dequeued.
 * Calls while one runs share it. Answers how many blobs were deleted.
 */
export function drainBlobDeletions(db: Db, blobs: BlobStore): Promise<number> {
  const running = draining.get(blobs)
  if (running !== undefined) return running
  const run = (async () => {
    let deleted = 0
    for (;;) {
      if (!db.$client.open) return deleted
      const queued = db.select({ key: blobDeletions.blobKey }).from(blobDeletions).limit(BATCH).all().map((row) => row.key)
      if (queued.length === 0) return deleted
      const stillNamed = named(db, queued)
      for (const key of queued) {
        if (!stillNamed.has(key)) {
          await blobs.delete(key)
          deleted += 1
        }
        if (db.$client.open) db.delete(blobDeletions).where(eq(blobDeletions.blobKey, key)).run()
      }
    }
  })().finally(() => draining.delete(blobs))
  draining.set(blobs, run)
  return run
}

/** Starts a drain and logs, rather than throws, what goes wrong: the next one retries. */
export function kickBlobDeletions(db: Db, blobs: BlobStore): void {
  drainBlobDeletions(db, blobs).catch((error: unknown) => console.error('blob store: could not delete bytes', error))
}

/**
 * Deletes bytes no row names and no upload can still be committing, which a
 * crash between storing bytes and committing their row leaves behind.
 */
export async function sweepOrphanBlobs(db: Db, blobs: BlobStore, now = new Date()): Promise<number> {
  let swept = 0
  let candidates: string[] = []
  const flush = async () => {
    const stillNamed = named(db, candidates)
    for (const key of candidates) {
      if (!stillNamed.has(key)) {
        await blobs.delete(key)
        swept += 1
      }
    }
    candidates = []
  }
  for await (const blob of blobs.list()) {
    if (now.getTime() - blob.storedAt.getTime() < ORPHAN_GRACE_MS) continue
    candidates.push(blob.key)
    if (candidates.length >= BATCH) await flush()
  }
  await flush()
  return swept
}

/**
 * Carries bytes stored in SQLite before ADR-0027 into the blob store, a batch
 * at a time. Each lead attachment is checked against its recorded digest
 * before its row points at the copy; one that does not match is left where it
 * is and reported. Answers how many files moved.
 */
export async function moveLegacyBlobs(db: Db, blobs: BlobStore): Promise<number> {
  let moved = 0
  const skipped = new Set<number>()
  for (;;) {
    const rows = db
      .select({ id: leadAttachments.id, sha256: leadAttachments.sha256, data: leadAttachmentBlobs.data })
      .from(leadAttachmentBlobs)
      .innerJoin(leadAttachments, eq(leadAttachments.id, leadAttachmentBlobs.attachmentId))
      .where(
        and(isNull(leadAttachments.blobKey), skipped.size === 0 ? undefined : notInArray(leadAttachments.id, [...skipped])),
      )
      .limit(BATCH)
      .all()
    if (rows.length === 0) break
    for (const row of rows) {
      if (createHash('sha256').update(row.data).digest('hex') !== row.sha256) {
        console.error(`blob store: attachment ${row.id} does not match its digest; left in the database`)
        skipped.add(row.id)
        continue
      }
      const key = newBlobKey()
      await blobs.put(key, row.data)
      const pointed = db.transaction((tx) => {
        const changed = tx
          .update(leadAttachments)
          .set({ blobKey: key })
          .where(and(eq(leadAttachments.id, row.id), isNull(leadAttachments.blobKey)))
          .run().changes
        if (changed > 0) tx.delete(leadAttachmentBlobs).where(eq(leadAttachmentBlobs.attachmentId, row.id)).run()
        return changed > 0
      })
      // Deleted while the bytes were copied: nothing names the copy.
      if (pointed) moved += 1
      else await blobs.delete(key)
    }
  }
  for (;;) {
    const rows = db
      .select({ id: heldAttachments.id, data: heldAttachments.data })
      .from(heldAttachments)
      .where(and(isNull(heldAttachments.blobKey), isNotNull(heldAttachments.data)))
      .limit(BATCH)
      .all()
    if (rows.length === 0) break
    for (const row of rows) {
      if (row.data === null) continue
      const key = newBlobKey()
      await blobs.put(key, row.data)
      const changed = db
        .update(heldAttachments)
        .set({ blobKey: key, data: null })
        .where(and(eq(heldAttachments.id, row.id), isNull(heldAttachments.blobKey)))
        .run().changes
      if (changed > 0) moved += 1
      else await blobs.delete(key)
    }
  }
  return moved
}

/**
 * The blob store's background upkeep — ADR-0027: the move of pre-ADR bytes at
 * boot, then queued deletions every minute and the orphan sweep every hour.
 * Each step logs its own failure and is retried on its next turn.
 */
export function startBlobUpkeep(db: Db, blobs: BlobStore): void {
  void (async () => {
    try {
      const moved = await moveLegacyBlobs(db, blobs)
      if (moved > 0) console.log(`blob store: moved ${moved} stored file${moved === 1 ? '' : 's'} out of the database`)
    } catch (error: unknown) {
      console.error('blob store: could not move stored files out of the database; retrying at next boot', error)
    }
    kickBlobDeletions(db, blobs)
  })()
  setInterval(() => kickBlobDeletions(db, blobs), DRAIN_EVERY_MS).unref()
  setInterval(() => {
    if (!db.$client.open) return
    sweepOrphanBlobs(db, blobs).catch((error: unknown) => console.error('blob store: orphan sweep failed', error))
  }, SWEEP_EVERY_MS).unref()
}
