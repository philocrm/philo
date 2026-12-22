import { createHash, randomInt } from 'node:crypto'
import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm'
import { renderSVG } from 'uqr'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { passkeys, recoveryCodes, settings, totpFactors } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { hasPasskeys } from './passkeys.ts'
import { matchTotp, newTotpSecret, totpUri } from './totp.ts'

/*
 * A second sign-in factor — ADR-0039, roadmap 18.3: an authenticator app
 * (TOTP), with one-time recovery codes for when the phone is lost. Accounts
 * signed in through the operator's identity provider never reach Philo's
 * dialog, so they are left to that provider.
 */

export const RECOVERY_CODE_COUNT = 10
const REQUIRE_KEY = 'auth.require_second_factor'

export interface TotpEnrollment {
  secret: string
  uri: string
  /** The URI as an SVG QR code, for the app to scan. */
  qrSvg: string
}

export interface SecondFactorStatus {
  totp: boolean
  passkeys: number
  recoveryCodesLeft: number
}

function hashCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex')
}

function normalizeRecoveryCode(code: string): string {
  return code.replaceAll(/[\s-]/g, '').toLowerCase()
}

/** Ten characters from an alphabet with no look-alikes, shown as `xxxxx-xxxxx`. */
function newRecoveryCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  // randomInt draws evenly; a byte modulo the alphabet's length would favour some letters.
  const chars = Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join('')
  return `${chars.slice(0, 5)}-${chars.slice(5)}`
}

export async function secondFactorStatus(db: Db, userId: number): Promise<SecondFactorStatus> {
  const [factor] = await db
    .select({ confirmedAt: totpFactors.confirmedAt })
    .from(totpFactors)
    .where(eq(totpFactors.userId, userId))
  const left = await db
    .select({ id: recoveryCodes.id })
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)))
  const keys = await db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, userId))
  return { totp: factor?.confirmedAt != null, passkeys: keys.length, recoveryCodesLeft: left.length }
}

/** Everyone with an app or a passkey. */
export async function secondFactorUserIds(db: Db): Promise<number[]> {
  const apps = await db
    .select({ userId: totpFactors.userId })
    .from(totpFactors)
    .where(isNotNull(totpFactors.confirmedAt))
  const keys = await db.selectDistinct({ userId: passkeys.userId }).from(passkeys)
  return [...new Set([...apps, ...keys].map((row) => row.userId))].toSorted((a, b) => a - b)
}

/** An app or a passkey: either is a second factor. */
export async function hasSecondFactor(db: Db, userId: number): Promise<boolean> {
  const status = await secondFactorStatus(db, userId)
  return status.totp || status.passkeys > 0
}

export async function hasTotp(db: Db, userId: number): Promise<boolean> {
  return (await secondFactorStatus(db, userId)).totp
}

/**
 * A fresh secret, not yet in force: the factor counts once `confirmTotp`
 * sees a code from it. Starting again replaces an unconfirmed secret.
 */
export async function startTotp(
  ctx: PhiloTenantContext,
  user: { id: number; email: string },
  issuer: string,
): Promise<Result<TotpEnrollment, 'already_enrolled'>> {
  return transaction(ctx, async (tx) => {
    const [existing] = await tx
      .select({ confirmedAt: totpFactors.confirmedAt })
      .from(totpFactors)
      .where(eq(totpFactors.userId, user.id))
    if (existing?.confirmedAt != null) return err('already_enrolled')
    const secret = newTotpSecret()
    await tx.delete(totpFactors).where(eq(totpFactors.userId, user.id))
    await tx.insert(totpFactors).values({ userId: user.id, secret })
    const uri = totpUri(secret, issuer, user.email)
    return ok({ secret, uri, qrSvg: renderSVG(uri, { border: 2 }) })
  })
}

/** The secret still waiting for its first code, shown again after a wrong one. */
export async function pendingTotp(
  db: Db,
  user: { id: number; email: string },
  issuer: string,
): Promise<TotpEnrollment | undefined> {
  const [factor] = await db.select().from(totpFactors).where(eq(totpFactors.userId, user.id))
  if (factor === undefined || factor.confirmedAt !== null) return undefined
  const uri = totpUri(factor.secret, issuer, user.email)
  return { secret: factor.secret, uri, qrSvg: renderSVG(uri, { border: 2 }) }
}

/** Puts the app in force and hands back the recovery codes, shown once. */
export async function confirmTotp(
  ctx: PhiloTenantContext,
  userId: number,
  code: string,
  now: Date = new Date(),
): Promise<Result<string[], 'not_started' | 'already_enrolled' | 'wrong_code'>> {
  return transaction(ctx, async (tx) => {
    const [factor] = await tx.select().from(totpFactors).where(eq(totpFactors.userId, userId))
    if (factor === undefined) return err('not_started')
    if (factor.confirmedAt !== null) return err('already_enrolled')
    const step = matchTotp(factor.secret, code, now, null)
    if (step === undefined) return err('wrong_code')
    await tx.update(totpFactors).set({ confirmedAt: now, lastStep: step }).where(eq(totpFactors.userId, userId))
    return ok(await replaceRecoveryCodes(tx, userId))
  })
}

async function replaceRecoveryCodes(db: Db, userId: number): Promise<string[]> {
  await db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId))
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode)
  await db.insert(recoveryCodes).values(codes.map((code) => ({ userId, codeHash: hashCode(code) })))
  return codes
}

/** New recovery codes, the old ones void — only while an app is in force. */
export async function regenerateRecoveryCodes(
  ctx: PhiloTenantContext,
  userId: number,
): Promise<Result<string[], 'not_enrolled'>> {
  return transaction(ctx, async (tx) => {
    if (!(await hasSecondFactor(tx, userId))) return err('not_enrolled')
    return ok(await replaceRecoveryCodes(tx, userId))
  })
}

/** Turns the app off, the person's own choice; their passkeys stay. */
export async function removeTotp(ctx: PhiloTenantContext, userId: number): Promise<boolean> {
  return transaction(ctx, async (tx) => {
    const removed = await tx
      .delete(totpFactors)
      .where(eq(totpFactors.userId, userId))
      .returning({ id: totpFactors.userId })
    if (!(await hasPasskeys(tx, userId))) await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId))
    return removed.length > 0
  })
}

/** Every second factor off — an admin's reset for a lost phone, or `philo reset-two-step`. */
export async function removeSecondFactor(ctx: PhiloTenantContext, userId: number): Promise<boolean> {
  return transaction(ctx, async (tx) => {
    const apps = await tx
      .delete(totpFactors)
      .where(eq(totpFactors.userId, userId))
      .returning({ id: totpFactors.userId })
    const keys = await tx.delete(passkeys).where(eq(passkeys.userId, userId)).returning({ id: passkeys.id })
    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId))
    return apps.length + keys.length > 0
  })
}

/**
 * Recovery codes for someone whose first factor is a passkey: made when one
 * is added and there are none yet, and shown once.
 */
export async function recoveryCodesIfNone(ctx: PhiloTenantContext, userId: number): Promise<string[] | undefined> {
  return transaction(ctx, async (tx) => {
    const [any] = await tx
      .select({ id: recoveryCodes.id })
      .from(recoveryCodes)
      .where(eq(recoveryCodes.userId, userId))
      .limit(1)
    if (any !== undefined) return undefined
    return replaceRecoveryCodes(tx, userId)
  })
}

/**
 * Checks a code from the app or a recovery code, spending it. The step and
 * the code are claimed by a conditional UPDATE, so two requests racing with
 * the same code can't both pass.
 */
export async function verifySecondFactor(
  db: Db,
  userId: number,
  code: string,
  now: Date = new Date(),
): Promise<'totp' | 'recovery' | undefined> {
  const [factor] = await db.select().from(totpFactors).where(eq(totpFactors.userId, userId))
  const step = factor?.confirmedAt == null ? undefined : matchTotp(factor.secret, code, now, factor.lastStep)
  if (step !== undefined) {
    const claimed = await db
      .update(totpFactors)
      .set({ lastStep: step })
      .where(and(eq(totpFactors.userId, userId), or(isNull(totpFactors.lastStep), lt(totpFactors.lastStep, step))))
      .returning({ id: totpFactors.userId })
    return claimed.length > 0 ? 'totp' : undefined
  }
  if (normalizeRecoveryCode(code).length !== 10) return undefined
  const spent = await db
    .update(recoveryCodes)
    .set({ usedAt: now })
    .where(
      and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.codeHash, hashCode(code)), isNull(recoveryCodes.usedAt)),
    )
    .returning({ id: recoveryCodes.id })
  return spent.length > 0 ? 'recovery' : undefined
}

export async function secondFactorRequired(db: Db): Promise<boolean> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, REQUIRE_KEY))
  return row?.value === 'true'
}

export async function setSecondFactorRequired(db: Db, required: boolean): Promise<void> {
  const value = String(required)
  await db
    .insert(settings)
    .values({ key: REQUIRE_KEY, value })
    .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
}
