import { randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { passkeys } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import {
  SUPPORTED_ALGORITHMS,
  verifyAssertion,
  verifyRegistration,
  type AssertionAnswer,
  type RegistrationAnswer,
} from './webauthn.ts'

/*
 * Passkeys — ADR-0039, roadmap 18.3. A passkey is a second factor after the
 * password, or, when the device checked who is holding it, the whole sign-in.
 * Attestation is not asked for: Philo trusts whichever authenticator the
 * person chooses, as every consumer service does. Options are the JSON form
 * of PublicKeyCredentialCreationOptions / RequestOptions, binary as base64url.
 */

const TIMEOUT_MS = 60_000

export interface CreationOptions {
  challenge: string
  rp: { id: string; name: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: { type: 'public-key'; alg: number }[]
  timeout: number
  attestation: 'none'
  excludeCredentials: { type: 'public-key'; id: string; transports: string[] }[]
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'preferred' }
}

export interface RequestOptions {
  challenge: string
  rpId: string
  timeout: number
  allowCredentials: { type: 'public-key'; id: string; transports: string[] }[]
  userVerification: 'required' | 'preferred'
}

const newChallenge = () => randomBytes(32).toString('base64url')

export const MAX_PASSKEYS = 10
const CHALLENGE_MS = 5 * 60 * 1000
const MAX_PENDING = 1000

export interface PasskeyRecord {
  id: number
  name: string
  createdAt: string
  lastUsedAt: string | null
}

/** Where passkeys are bound: the server's host, and the origins a browser may use them from. */
export interface RelyingParty {
  id: string
  origins: string[]
}

export function relyingPartyOf(ctx: PhiloTenantContext): RelyingParty {
  const server = new URL(ctx.urls.publicBaseUrl)
  const app = new URL(ctx.urls.appUrl)
  return { id: server.hostname, origins: [...new Set([server.origin, app.origin])] }
}

/**
 * Challenges handed out and not yet answered, in memory: they live five
 * minutes, and a restart only means pressing the button again. Capped so a
 * flood of option requests can't grow it without bound.
 */
const pending = new Map<string, { challenge: string; userId: number | null; expires: number }>()

function remember(key: string, challenge: string, userId: number | null): void {
  const now = Date.now()
  for (const [one, entry] of pending) if (entry.expires < now) pending.delete(one)
  if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!)
  pending.set(key, { challenge, userId, expires: now + CHALLENGE_MS })
}

function take(key: string): { challenge: string; userId: number | null } | undefined {
  const entry = pending.get(key)
  pending.delete(key)
  if (entry === undefined || entry.expires < Date.now()) return undefined
  return entry
}

function transportsOf(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored)
    return Array.isArray(parsed) ? parsed.filter((one): one is string => typeof one === 'string') : []
  } catch {
    return []
  }
}

export async function listPasskeys(db: Db, userId: number): Promise<PasskeyRecord[]> {
  const rows = await db.select().from(passkeys).where(eq(passkeys.userId, userId)).orderBy(passkeys.id)
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  }))
}

export async function hasPasskeys(db: Db, userId?: number): Promise<boolean> {
  const rows = await db
    .select({ id: passkeys.id })
    .from(passkeys)
    .where(userId === undefined ? undefined : eq(passkeys.userId, userId))
    .limit(1)
  return rows.length > 0
}

export async function registrationOptions(
  ctx: PhiloTenantContext,
  user: { id: number; email: string; name: string | null },
): Promise<CreationOptions> {
  const existing = await ctx.db
    .select({ credentialId: passkeys.credentialId, transports: passkeys.transports })
    .from(passkeys)
    .where(eq(passkeys.userId, user.id))
  const rp = relyingPartyOf(ctx)
  const options: CreationOptions = {
    challenge: newChallenge(),
    rp: { id: rp.id, name: 'Philo' },
    // The handle names no one: the device only has to tell this account's passkeys apart.
    user: { id: randomBytes(16).toString('base64url'), name: user.email, displayName: user.name ?? user.email },
    pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key' as const, alg })),
    timeout: TIMEOUT_MS,
    attestation: 'none',
    // The same authenticator twice would only be two names for one key.
    excludeCredentials: existing.map((row) => ({
      type: 'public-key' as const,
      id: row.credentialId,
      transports: transportsOf(row.transports),
    })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
  }
  remember(`register:${user.id}`, options.challenge, user.id)
  return options
}

export async function addPasskey(
  ctx: PhiloTenantContext,
  userId: number,
  answer: RegistrationAnswer,
  name: string,
): Promise<Result<PasskeyRecord, 'expired' | 'not_verified' | 'too_many'>> {
  const expected = take(`register:${userId}`)
  if (expected === undefined) return err('expired')
  const rp = relyingPartyOf(ctx)
  const credential = verifyRegistration(answer, { challenge: expected.challenge, origins: rp.origins, rpId: rp.id })
  if (credential === undefined) return err('not_verified')
  if ((await listPasskeys(ctx.db, userId)).length >= MAX_PASSKEYS) return err('too_many')
  const [row] = await ctx.db
    .insert(passkeys)
    .values({
      userId,
      credentialId: credential.id,
      publicKey: credential.publicKey,
      algorithm: credential.algorithm,
      counter: credential.signCount,
      transports: JSON.stringify(credential.transports),
      name,
    })
    .onConflictDoNothing()
    .returning()
  if (row === undefined) return err('not_verified')
  return ok({ id: row.id, name: row.name, createdAt: row.createdAt.toISOString(), lastUsedAt: null })
}

export async function removePasskey(db: Db, userId: number, id: number): Promise<boolean> {
  const removed = await db
    .delete(passkeys)
    .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
    .returning({ id: passkeys.id })
  return removed.length > 0
}

/**
 * Options for signing in. With `userId` it is the second step after a
 * password, limited to that person's passkeys; without, any passkey the
 * device holds for this server, which must then check who holds it.
 */
export async function authenticationOptions(
  ctx: PhiloTenantContext,
  userId: number | null,
): Promise<{ challengeId: string; options: RequestOptions }> {
  const allowCredentials =
    userId === null
      ? []
      : (
          await ctx.db
            .select({ credentialId: passkeys.credentialId, transports: passkeys.transports })
            .from(passkeys)
            .where(eq(passkeys.userId, userId))
        ).map((row) => ({
          type: 'public-key' as const,
          id: row.credentialId,
          transports: transportsOf(row.transports),
        }))
  const options: RequestOptions = {
    challenge: newChallenge(),
    rpId: relyingPartyOf(ctx).id,
    timeout: TIMEOUT_MS,
    allowCredentials,
    userVerification: userId === null ? 'required' : 'preferred',
  }
  const challengeId = randomBytes(16).toString('base64url')
  remember(`signin:${challengeId}`, options.challenge, userId)
  return { challengeId, options }
}

/**
 * The account a passkey answer proves, or undefined. A challenge works once
 * and only for the step it was made for: one made for a person's second step
 * can't sign in someone else, and one made for a passkey-only sign-in needs
 * the device to have checked who held it.
 */
export async function verifyPasskey(
  ctx: PhiloTenantContext,
  challengeId: string,
  answer: AssertionAnswer,
  forUser: number | null,
): Promise<number | undefined> {
  const expected = take(`signin:${challengeId}`)
  if (expected === undefined || expected.userId !== forUser || typeof answer.id !== 'string') return undefined
  const [row] = await ctx.db.select().from(passkeys).where(eq(passkeys.credentialId, answer.id))
  if (row === undefined || (forUser !== null && row.userId !== forUser)) return undefined
  const rp = relyingPartyOf(ctx)
  const signCount = verifyAssertion(
    answer,
    { publicKey: row.publicKey, algorithm: row.algorithm, signCount: row.counter },
    { challenge: expected.challenge, origins: rp.origins, rpId: rp.id },
    forUser === null,
  )
  if (signCount === undefined) return undefined
  await ctx.db.update(passkeys).set({ counter: signCount, lastUsedAt: new Date() }).where(eq(passkeys.id, row.id))
  return row.userId
}

/** For tests: forget every pending challenge. */
export function clearPasskeyChallenges(): void {
  pending.clear()
}
