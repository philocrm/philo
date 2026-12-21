import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { settings } from '../db/schema.ts'

/**
 * The timing token on a page Philo serves — ADR-0032. The page carries the
 * time it was served, signed; a submission without a valid one, or sooner or
 * later than a person would send it, is quarantined as spam, never refused.
 */
export const TOKEN_SECRET_SETTING = 'forms.token_secret'
export const MIN_FILL_MS = 3_000
export const MAX_FILL_MS = 24 * 60 * 60 * 1000

export type TokenCheck = 'ok' | 'missing' | 'invalid' | 'too_fast' | 'expired'

/** The tenant's secret, made on first use. Two processes agree: the first insert wins. */
export async function tokenSecret(db: Db): Promise<Buffer> {
  const read = async () =>
    (
      await db.select({ value: settings.value }).from(settings).where(eq(settings.key, TOKEN_SECRET_SETTING)).limit(1)
    )[0]?.value
  let value = await read()
  if (value === undefined || !/^[0-9a-f]{64}$/.test(value)) {
    if (value === undefined) {
      await db
        .insert(settings)
        .values({ key: TOKEN_SECRET_SETTING, value: randomBytes(32).toString('hex') })
        .onConflictDoNothing()
    } else {
      await db
        .update(settings)
        .set({ value: randomBytes(32).toString('hex'), updatedAt: new Date() })
        .where(eq(settings.key, TOKEN_SECRET_SETTING))
    }
    value = await read()
  }
  return Buffer.from(value!, 'hex')
}

function mac(secret: Buffer, formKey: string, issuedAt: number): string {
  return createHmac('sha256', secret).update(`${formKey}.${issuedAt}`).digest('base64url')
}

export function signFormToken(secret: Buffer, formKey: string, now: Date = new Date()): string {
  const issuedAt = now.getTime()
  return `${issuedAt}.${mac(secret, formKey, issuedAt)}`
}

export function checkFormToken(secret: Buffer, formKey: string, token: unknown, now: Date = new Date()): TokenCheck {
  if (typeof token !== 'string' || token === '') return 'missing'
  const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(token)
  if (match === null) return 'invalid'
  const issuedAt = Number(match[1])
  const expected = Buffer.from(mac(secret, formKey, issuedAt))
  const given = Buffer.from(match[2]!)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid'
  const age = now.getTime() - issuedAt
  if (age < MIN_FILL_MS) return 'too_fast'
  if (age > MAX_FILL_MS) return 'expired'
  return 'ok'
}
