import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import { newBlobKey } from '../blobs/fs-store.ts'
import { kickBlobDeletions } from '../blobs/upkeep.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { heldAttachments, leadAttachmentBlobs, leadAttachments, leadEvents, leads } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import { getLead, type LeadDetail } from './service.ts'

/** Per file — ADR-0008. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_FILENAME_LENGTH = 255

/**
 * Totals of stored file bytes, on one lead and on the whole instance. Files
 * share a disk (or a bill) with the rest of the CRM, so without them any
 * signed-in caller could fill it under intake.
 */
export interface AttachmentQuota {
  leadBytes: number
  totalBytes: number
}

export const DEFAULT_ATTACHMENT_QUOTA: AttachmentQuota = {
  leadBytes: 20 * 1024 * 1024,
  totalBytes: 30 * 1024 * 1024,
}

/** Upload bodies buffered at once, each up to `MAX_ATTACHMENT_BYTES`. */
export const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 2

const FALLBACK_CONTENT_TYPE = 'application/octet-stream'
const TOKEN = "[a-z0-9!#$&^_.+-]+"
const CONTENT_TYPE = new RegExp(`^${TOKEN}/${TOKEN}$`)

export type AttachmentError =
  | 'not_found'
  | 'attachment_not_found'
  | 'invalid_attachment'
  | 'attachment_too_large'
  | 'attachment_quota_exceeded'


/**
 * Bytes stored on the lead and on the instance, from the metadata rows. The
 * instance total includes attachments held for review-queue mail (`held`).
 */
export async function storedBytes(db: Executor, leadId: number): Promise<{ lead: number; total: number; held: number }> {
  const [row] = await db
    .select({
      lead: asNumber(sql<number>`coalesce(sum(case when ${leadAttachments.leadId} = ${leadId} then ${leadAttachments.size} end), 0)`),
      total: asNumber(sql<number>`coalesce(sum(${leadAttachments.size}), 0)`),
    })
    .from(leadAttachments)
  const [held] = await db
    .select({ bytes: asNumber(sql<number>`coalesce(sum(${heldAttachments.size}), 0)`) })
    .from(heldAttachments)
  const heldBytes = held?.bytes ?? 0
  return { lead: row?.lead ?? 0, total: (row?.total ?? 0) + heldBytes, held: heldBytes }
}

/**
 * How many more bytes the lead may take right now, or undefined when there is
 * no such lead. For refusing before a body is read; `addAttachment` decides
 * again inside the transaction that stores the file.
 */
export async function attachmentRoom(db: Executor, leadId: number, quota: AttachmentQuota): Promise<number | undefined> {
  const [lead] = await db.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).limit(1)
  if (lead === undefined) return undefined
  const stored = await storedBytes(db, leadId)
  return Math.max(0, Math.min(quota.leadBytes - stored.lead, quota.totalBytes - stored.total))
}

export interface NewAttachment {
  filename: unknown
  contentType: unknown
  data: Uint8Array
}

export interface AttachmentFile {
  filename: string
  contentType: string
  size: number
  body: ReadableStream<Uint8Array>
}

/** Bytes still in SQLite from before ADR-0027, as a stream like the store's. */
export function streamOf(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(data)
      controller.close()
    },
  })
}

/**
 * The name to store, or undefined. Only the last path segment is kept — a
 * browser sends a bare name, but a script might send a path — and control
 * characters are refused, since the name ends up in a response header.
 */
export function cleanFilename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = (raw.split(/[/\\]/).pop() ?? '').trim()
  if (name.length === 0 || name.length > MAX_ATTACHMENT_FILENAME_LENGTH) return undefined
  // oxlint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(name) ? undefined : name
}

/**
 * The declared type without parameters, or the generic one. Downloads are never
 * rendered inline, so a wrong type costs the reader a file association, not
 * safety — refusing the upload over it would cost them the file.
 */
export function cleanContentType(raw: unknown): string {
  if (typeof raw !== 'string') return FALLBACK_CONTENT_TYPE
  const type = (raw.split(';')[0] ?? '').trim().toLowerCase()
  return type.length <= 127 && CONTENT_TYPE.test(type) ? type : FALLBACK_CONTENT_TYPE
}

async function answer(db: Executor, leadId: number): Promise<Result<LeadDetail, AttachmentError>> {
  const detail = await getLead(db, leadId)
  return detail === undefined ? err('not_found') : ok(detail)
}

/**
 * Stores the bytes, then commits the row that names them — ADR-0027. When the
 * row does not commit (no such lead, over quota, an error), the bytes are
 * deleted again; a crash in between leaves them for the orphan sweep.
 */
export async function addAttachment(
  ctx: PhiloTenantContext,
  leadId: number,
  file: NewAttachment,
  actor: string,
  quota: AttachmentQuota,
): Promise<Result<LeadDetail, AttachmentError>> {
  const { db, blobs } = ctx
  const filename = cleanFilename(file.filename)
  if (filename === undefined || file.data.byteLength === 0) return err('invalid_attachment')
  if (file.data.byteLength > MAX_ATTACHMENT_BYTES) return err('attachment_too_large')
  // Refused before the bytes are written, when it can be told already.
  const room = await attachmentRoom(db, leadId, quota)
  if (room === undefined) return err('not_found')
  if (file.data.byteLength > room) return err('attachment_quota_exceeded')
  const contentType = cleanContentType(file.contentType)
  const data = Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength)
  const sha256 = createHash('sha256').update(data).digest('hex')
  const blobKey = newBlobKey()
  await blobs.put(blobKey, data)

  let outcome: 'not_found' | 'attachment_quota_exceeded' | 'added'
  try {
    outcome = await commitAttachment(ctx, { leadId, filename, contentType, size: data.byteLength, sha256, blobKey, actor }, quota)
  } catch (error: unknown) {
    await blobs.delete(blobKey).catch(() => undefined)
    throw error
  }
  if (outcome !== 'added') {
    await blobs.delete(blobKey).catch(() => undefined)
    return err(outcome)
  }
  return await answer(db, leadId)
}

interface AttachmentRow {
  leadId: number
  filename: string
  contentType: string
  size: number
  sha256: string
  blobKey: string
  actor: string
}

async function commitAttachment(
  ctx: PhiloTenantContext,
  row: AttachmentRow,
  quota: AttachmentQuota,
): Promise<'not_found' | 'attachment_quota_exceeded' | 'added'> {
  const { leadId, filename, size, actor } = row
  // Immediate (transaction() takes the write lock first), so the totals read
  // here cannot change before the insert: two uploads that each fit alone
  // must not both commit.
  return transaction(ctx, async (tx) => {
    const [lead] = await tx.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).limit(1)
    if (lead === undefined) return 'not_found' as const
    const stored = await storedBytes(tx, leadId)
    if (stored.lead + size > quota.leadBytes || stored.total + size > quota.totalBytes) {
      return 'attachment_quota_exceeded' as const
    }
    const [inserted] = await tx.insert(leadAttachments).values(row).returning({ id: leadAttachments.id })
    if (inserted === undefined) throw new Error('attachment insert returned no row')
    await tx.insert(leadEvents)
      .values({
        leadId,
        type: 'attachment_added',
        payload: JSON.stringify({ attachmentId: inserted.id, filename, size }),
        actor,
      })
    return 'added' as const
  })
}

export async function getAttachmentFile(
  ctx: PhiloTenantContext,
  leadId: number,
  attachmentId: number,
): Promise<Result<AttachmentFile, AttachmentError>> {
  const { db, blobs } = ctx
  const [row] = await db
    .select({
      id: leadAttachments.id,
      filename: leadAttachments.filename,
      contentType: leadAttachments.contentType,
      size: leadAttachments.size,
      blobKey: leadAttachments.blobKey,
    })
    .from(leadAttachments)
    .where(and(eq(leadAttachments.id, attachmentId), eq(leadAttachments.leadId, leadId)))
    .limit(1)
  if (row === undefined) return err('attachment_not_found')
  const { filename, contentType, size } = row
  if (row.blobKey === null) {
    // Not moved out of SQLite yet — the boot move is still running, or skipped it.
    const [legacy] = await db
      .select({ data: leadAttachmentBlobs.data })
      .from(leadAttachmentBlobs)
      .where(eq(leadAttachmentBlobs.attachmentId, row.id))
    return legacy === undefined ? err('attachment_not_found') : ok({ filename, contentType, size, body: streamOf(legacy.data) })
  }
  const body = await blobs.get(row.blobKey)
  if (body === undefined) {
    console.error(`blob store: attachment ${row.id} names bytes the store does not have`)
    return err('attachment_not_found')
  }
  return ok({ filename, contentType, size, body })
}

/** The row goes now; its bytes go right after, through the deletion queue — ADR-0027. */
export async function removeAttachment(
  ctx: PhiloTenantContext,
  leadId: number,
  attachmentId: number,
  actor: string,
): Promise<Result<LeadDetail, AttachmentError>> {
  const { db } = ctx
  const outcome = await transaction(ctx, async (tx) => {
    const [row] = await tx
      .delete(leadAttachments)
      .where(and(eq(leadAttachments.id, attachmentId), eq(leadAttachments.leadId, leadId)))
      .returning({ filename: leadAttachments.filename, size: leadAttachments.size })
    if (row === undefined) return 'attachment_not_found' as const
    await tx.insert(leadEvents)
      .values({
        leadId,
        type: 'attachment_removed',
        payload: JSON.stringify({ attachmentId, filename: row.filename, size: row.size }),
        actor,
      })
    return 'removed' as const
  })

  if (outcome !== 'removed') return err(outcome)
  kickBlobDeletions(ctx)
  return await answer(db, leadId)
}
