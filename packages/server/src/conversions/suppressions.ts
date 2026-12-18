/*
 * What has gone, and who must never go — ADR-0023. The send-once record
 * (`conversion_sends`) and the instance's opt-out list
 * (`conversion_suppressions`), which holds hashes only.
 */

import { and, desc, eq, isNull } from 'drizzle-orm'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { conversionConnections, conversionSends, conversionSuppressions, leads } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import { gmailRule, normalizeEmail, normalizePhone, sha256Hex } from './hashing.ts'

// --- Send once ---------------------------------------------------------------

/** Claims the send. False when this connection already sent, or is sending, this event for the lead. */
export async function claimSend(db: Executor, connectionId: number, leadId: number, eventName: string): Promise<boolean> {
  return (
    (
      await db
        .insert(conversionSends)
        .values({ connectionId, leadId, eventName })
        .onConflictDoNothing()
        .returning({ leadId: conversionSends.leadId })
    ).length > 0
  )
}

function sendKey(connectionId: number, leadId: number, eventName: string) {
  return and(
    eq(conversionSends.connectionId, connectionId),
    eq(conversionSends.leadId, leadId),
    eq(conversionSends.eventName, eventName),
  )
}

export async function markSent(db: Executor, connectionId: number, leadId: number, eventName: string): Promise<void> {
  await db.update(conversionSends).set({ sentAt: new Date() }).where(sendKey(connectionId, leadId, eventName))
}

/** Gives back a claim that never went, so a later entry can try again. */
export async function releaseSend(db: Executor, connectionId: number, leadId: number, eventName: string): Promise<void> {
  await db.delete(conversionSends)
    .where(and(sendKey(connectionId, leadId, eventName), isNull(conversionSends.sentAt)))
}

/** At boot: claims whose in-memory queue is gone. */
export async function releaseUnsent(db: Executor): Promise<void> {
  await db.delete(conversionSends).where(isNull(conversionSends.sentAt))
}

// --- The opt-out list ----------------------------------------------------------

export type SuppressionKind = 'email' | 'phone'

export interface SuppressionRecord {
  id: number
  kind: SuppressionKind
  /** SHA-256 hex. Never the address or number itself. */
  hash: string
  actor: string
  createdAt: string
}

export type SuppressionError =
  | 'invalid_request'
  | 'invalid_email'
  | 'invalid_phone'
  | 'phone_needs_country_code'
  | 'invalid_phone_country_code'
  | 'lead_not_found'
  | 'nothing_to_suppress'
  | 'suppression_not_found'

/** The email's opt-out hash: the core's normalization with the Gmail rule always applied. */
export function emailSuppressionHash(raw: string | null): string | undefined {
  const email = normalizeEmail(raw)
  return email === undefined ? undefined : sha256Hex(gmailRule(email))
}

/** The phone's opt-out hash, as E.164 digits with `countryCode` for a number written without a prefix. */
export function phoneSuppressionHash(raw: string | null, countryCode: string): string | undefined {
  const digits = normalizePhone(raw, countryCode)
  return digits === undefined ? undefined : sha256Hex(digits)
}

async function hashListed(db: Executor, kind: SuppressionKind, hash: string): Promise<boolean> {
  return (
    (await db
      .select({ id: conversionSuppressions.id })
      .from(conversionSuppressions)
      .where(and(eq(conversionSuppressions.kind, kind), eq(conversionSuppressions.hash, hash)))
      .limit(1)).length > 0
  )
}

/** Whether a lead with this email and phone must not be sent, read with a connection's country code. */
export async function isSuppressed(db: Executor, email: string | null, phone: string | null, countryCode: string): Promise<boolean> {
  const emailHash = emailSuppressionHash(email)
  if (emailHash !== undefined && await hashListed(db, 'email', emailHash)) return true
  const phoneHash = phoneSuppressionHash(phone, countryCode)
  return phoneHash !== undefined && await hashListed(db, 'phone', phoneHash)
}

/** The country codes the instance's connections fill in, for a number written without one. */
async function instanceCountryCodes(db: Executor): Promise<string[]> {
  const codes = (await db
    .selectDistinct({ code: conversionConnections.phoneCountryCode })
    .from(conversionConnections))
    .map((row) => row.code)
  return codes.filter((code) => code !== '')
}

async function phoneHashes(db: Executor, raw: string, countryCode: string | undefined): Promise<string[]> {
  const international = /^\s*(\+|00)/.test(raw)
  if (international) {
    const hash = phoneSuppressionHash(raw, '')
    return hash === undefined ? [] : [hash]
  }
  const codes = countryCode !== undefined ? [countryCode] : await instanceCountryCodes(db)
  return [...new Set(codes.map((code) => phoneSuppressionHash(raw, code)).filter((hash) => hash !== undefined))]
}

export interface SuppressionInput {
  email?: unknown
  phone?: unknown
  countryCode?: unknown
  leadId?: unknown
}

function toRecord(row: typeof conversionSuppressions.$inferSelect): SuppressionRecord {
  return {
    id: row.id,
    kind: row.kind as SuppressionKind,
    hash: row.hash,
    actor: row.actor,
    createdAt: row.createdAt.toISOString(),
  }
}

async function insertHashes(db: Executor, kind: SuppressionKind, hashes: string[], actor: string): Promise<void> {
  for (const hash of hashes) await db.insert(conversionSuppressions).values({ kind, hash, actor }).onConflictDoNothing()
}

/**
 * Adds an email, a phone, or a lead's email and phone to the list. Answers the
 * entries that now cover them, old and new. Adding twice is not an error.
 */
export async function addSuppressions(ctx: PhiloTenantContext, input: SuppressionInput, actor: string): Promise<Result<SuppressionRecord[], SuppressionError>> {
  const { db } = ctx
  let countryCode: string | undefined
  if (input.countryCode !== undefined && input.countryCode !== null && input.countryCode !== '') {
    if (typeof input.countryCode !== 'string') return err('invalid_phone_country_code')
    const code = input.countryCode.trim().replace(/^\+/, '')
    if (!/^[1-9]\d{0,3}$/.test(code)) return err('invalid_phone_country_code')
    countryCode = code
  }

  const emails: string[] = []
  const phones: string[] = []

  if (input.leadId !== undefined) {
    if (input.email !== undefined || input.phone !== undefined) return err('invalid_request')
    if (typeof input.leadId !== 'number' || !Number.isSafeInteger(input.leadId)) return err('invalid_request')
    const [lead] = await db
      .select({ email: leads.email, phone: leads.phone })
      .from(leads)
      .where(eq(leads.id, input.leadId))
      .limit(1)
    if (lead === undefined) return err('lead_not_found')
    const emailHash = emailSuppressionHash(lead.email)
    if (emailHash !== undefined) emails.push(emailHash)
    // A number the lead wrote without a prefix, and no code to read it with, is left out; the email still counts.
    if (lead.phone !== null) phones.push(...(await phoneHashes(db, lead.phone, countryCode)))
  } else {
    if (input.email === undefined && input.phone === undefined) return err('invalid_request')
    if (input.email !== undefined) {
      if (typeof input.email !== 'string') return err('invalid_email')
      const hash = emailSuppressionHash(input.email)
      if (hash === undefined) return err('invalid_email')
      emails.push(hash)
    }
    if (input.phone !== undefined) {
      if (typeof input.phone !== 'string' || input.phone.trim() === '') return err('invalid_phone')
      const international = /^\s*(\+|00)/.test(input.phone)
      if (!international && countryCode === undefined && (await instanceCountryCodes(db)).length === 0) {
        return err('phone_needs_country_code')
      }
      const hashes = await phoneHashes(db, input.phone, countryCode)
      if (hashes.length === 0) return err('invalid_phone')
      phones.push(...hashes)
    }
  }

  if (emails.length === 0 && phones.length === 0) return err('nothing_to_suppress')
  await transaction(ctx, async (tx) => {
    await insertHashes(tx, 'email', emails, actor)
    await insertHashes(tx, 'phone', phones, actor)
  })
  const wanted = new Set([...emails.map((hash) => `email:${hash}`), ...phones.map((hash) => `phone:${hash}`)])
  return ok((await listSuppressions(ctx)).filter((entry) => wanted.has(`${entry.kind}:${entry.hash}`)))
}

export async function listSuppressions(ctx: PhiloTenantContext): Promise<SuppressionRecord[]> {
  const { db } = ctx
  return (await db
    .select()
    .from(conversionSuppressions)
    .orderBy(desc(conversionSuppressions.id)))
    .map(toRecord)
}

export async function deleteSuppression(ctx: PhiloTenantContext, id: number): Promise<Result<SuppressionRecord[], SuppressionError>> {
  const { db } = ctx
  const deleted = await db
    .delete(conversionSuppressions)
    .where(eq(conversionSuppressions.id, id))
    .returning({ id: conversionSuppressions.id })
  if (deleted.length === 0) return err('suppression_not_found')
  return ok(await listSuppressions(ctx))
}
