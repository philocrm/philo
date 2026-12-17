/*
 * The hosted "Sign in with Google" — ADR-0021. An admin asks for Google's
 * consent page for their own OAuth client; Google sends the browser back to
 * the callback with a code, which Philo trades for a refresh token kept on the
 * connection. The callback is reached without a Philo credential, so it acts
 * only on a state Philo issued minutes earlier, once. Nothing is written until
 * the sign-in succeeds.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { Db } from '../db/index.ts'
import { err, ok, type Result } from '../result.ts'
import { authorizationUrl, exchangeCode, googleProvider, isServiceAccount, type GoogleConfig } from './google.ts'
import type { SendContext } from './provider.ts'
import { findTarget, storeSecret, type ConversionError } from './service.ts'

export const GOOGLE_CALLBACK_PATH = '/conversions/google/callback'
const STATE_TTL_MS = 10 * 60 * 1000
/** Sign-ins started and not finished, at most; the oldest goes first. */
const MAX_PENDING = 50

interface Pending {
  funnelId: number
  connectionId: number
  verifier: string
  /** The account the sign-in is for: a connection changed meanwhile is not signed in. */
  account: string
  expiresAt: number
}

/** Per database, so test instances in one process do not share sign-ins. */
const PENDING = new WeakMap<Db, Map<string, Pending>>()

function pendingOf(db: Db): Map<string, Pending> {
  let byState = PENDING.get(db)
  if (byState === undefined) PENDING.set(db, (byState = new Map()))
  const now = Date.now()
  for (const [state, pending] of byState) if (pending.expiresAt <= now) byState.delete(state)
  return byState
}

/** Without trailing slashes. A loop, not a `/+$` pattern, which backtracks on a long run of them. */
export function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end -= 1
  return url.slice(0, end)
}

export function googleRedirectUri(publicBaseUrl: string): string {
  return `${trimTrailingSlashes(publicBaseUrl)}${GOOGLE_CALLBACK_PATH}`
}

/** Google's consent page for this connection, or why it cannot have one. */
export async function startGoogleSignIn(
  ctx: PhiloTenantContext,
  funnelId: number,
  connectionId: number,
  publicBaseUrl: string,
): Promise<Result<{ url: string; redirectUri: string }, ConversionError>> {
  const target = await findTarget(ctx, funnelId, connectionId)
  if (!target.ok) return target
  if (target.value.provider.id !== googleProvider.id) return err('invalid_provider')
  const config = target.value.config as unknown as GoogleConfig
  if (config.auth !== 'oauth') return err('invalid_config')
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const pending = pendingOf(ctx.db)
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!)
  pending.set(state, {
    funnelId,
    connectionId,
    verifier,
    account: googleProvider.accountOf(config),
    expiresAt: Date.now() + STATE_TTL_MS,
  })
  const redirectUri = googleRedirectUri(publicBaseUrl)
  return ok({ url: authorizationUrl(config.clientId, redirectUri, state, challenge), redirectUri })
}

/** How a sign-in ended, as the settings screen is told: a code, never a token. */
export type SignInResult = 'connected' | 'denied' | 'expired' | 'changed' | 'failed'

export interface SignInFinish {
  result: SignInResult
  funnelId?: number | undefined
}

/** The callback's work: check the state, trade the code, keep the refresh token. */
export async function finishGoogleSignIn(
  ctx: PhiloTenantContext,
  query: { state?: string | undefined; code?: string | undefined; error?: string | undefined },
  publicBaseUrl: string,
  context: SendContext,
): Promise<SignInFinish> {
  const { db } = ctx
  const pending = query.state === undefined ? undefined : pendingOf(db).get(query.state)
  if (pending === undefined) return { result: 'expired' }
  // Single use, whatever happens next.
  pendingOf(db).delete(query.state!)
  const { funnelId } = pending
  if (query.error !== undefined || query.code === undefined || query.code === '') return { result: 'denied', funnelId }

  const target = await findTarget(ctx, funnelId, pending.connectionId)
  if (!target.ok || target.value.provider.id !== googleProvider.id) return { result: 'changed', funnelId }
  const config = target.value.config as unknown as GoogleConfig
  const secret = googleProvider.parseSecret(target.value.secret)
  if (!secret.ok || isServiceAccount(secret.value) || googleProvider.accountOf(config) !== pending.account) {
    return { result: 'changed', funnelId }
  }
  const exchanged = await exchangeCode(
    config,
    secret.value.clientSecret,
    query.code,
    pending.verifier,
    googleRedirectUri(publicBaseUrl),
    context,
  )
  if (!exchanged.ok) {
    console.error(`Google sign-in for conversion connection ${pending.connectionId} failed: ${exchanged.error}`)
    return { result: 'failed', funnelId }
  }
  const stored = await storeSecret(ctx, funnelId, pending.connectionId, {
    clientSecret: secret.value.clientSecret,
    refreshToken: exchanged.value.refreshToken,
    account: exchanged.value.account,
  })
  return { result: stored ? 'connected' : 'changed', funnelId }
}
