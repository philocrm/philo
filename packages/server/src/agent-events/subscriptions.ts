/*
 * Webhook subscriptions agents make over MCP, and their delivery — ADR-0042.
 * The wire format is the MCP Events extension's (SEP-3415): Standard Webhooks
 * signatures with a secret the client brought, a challenge before the first
 * event, and a time limit the client keeps renewing.
 *
 * Each subscription is a position in the log, moved on only once an event was
 * accepted, so a restart or an endpoint that was down resumes where it was.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, asc, count, eq, gt, lte } from 'drizzle-orm'
import { ROLES_ON_ACCOUNTS, userWithAccess, type AccessPolicy } from '../auth/access.ts'
import type { Principal } from '../auth/middleware.ts'
import { asNumber } from '../db/dialect.ts'
import { isOpen } from '../db/index.ts'
import { accessTokens, agentEventSubscriptions as subscriptions, apiKeys, refreshTokens } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import { parseJsonObject } from '../json-object.ts'
import { err, ok, type Result } from '../result.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { VERSION } from '../version.ts'
import { fetchGuarded } from '../webhooks/deliver.ts'
import { MAX_WEBHOOK_URL_LENGTH, webhookUrl } from '../webhooks/service.ts'
import { isAgentEventName, parseAgentEventArguments, type AgentEventFilter, type AgentEventName } from './catalog.ts'
import {
  leadIsPresent,
  onAgentEvents,
  pruneAgentEvents,
  readAgentEvents,
  recordTimedEvents,
  startAgentEventLog,
  startingPosition,
  type AgentEvent,
} from './log.ts'

/**
 * The longest a subscription lives without being renewed. A client that lost
 * its access cannot renew, so this bounds what an external IdP's revocation,
 * which Philo never hears of, leaves running.
 */
export const MAX_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000
const MIN_SUBSCRIPTION_TTL_MS = 60 * 1000
/** Per user, and for the business: far more than people watch, and a ceiling on what one loop can make. */
export const MAX_SUBSCRIPTIONS_PER_USER = 25
export const MAX_SUBSCRIPTIONS = 200
/** How long both secrets sign after a renewal brings a new one. */
const ROTATION_MS = 10 * 60 * 1000
/** Five attempts over about eight minutes, as SEP-3415 suggests. */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 300_000] as const
const SWEEP_MS = 60_000
const MAX_ANSWER_BYTES = 64 * 1024
const PAGE = 20

export type DeliveryError =
  | 'connection_refused'
  | 'timeout'
  | 'tls_error'
  | 'http_4xx'
  | 'http_5xx'
  | 'challenge_failed'

export type SubscriptionError =
  | 'unknown_event'
  | 'invalid_arguments'
  | 'invalid_url'
  | 'invalid_secret'
  | 'invalid_request'
  | 'too_many_subscriptions'
  | 'callback_failed'

export type SendOutcome = { status: number; body: string } | { error: 'connection_refused' | 'timeout' | 'tls_error' }

export interface AgentEventTuning {
  retryDelaysMs?: readonly number[] | undefined
  /** Tests substitute it; the default reaches public https addresses only. */
  send?: ((url: string, headers: Record<string, string>, body: string) => Promise<SendOutcome>) | undefined
}

export interface AgentEventDeps {
  tenant: PhiloTenantContext
  access?: AccessPolicy | undefined
  /** Set when an external IdP issues the tokens, whose grants Philo cannot look up. */
  externalIdp?: boolean | undefined
  tuning?: AgentEventTuning | undefined
}

export interface DeliveryStatus {
  active: boolean
  lastDeliveryAt: string | null
  lastError: DeliveryError | null
  failedSince: string | null
}

export interface SubscribeResult {
  id: string
  refreshBefore: string
  cursor: number
  truncated: boolean
  /** Only when it was there already. */
  deliveryStatus?: DeliveryStatus
}

/** What a person sees of one; never the secret. */
export interface AgentSubscriptionRecord {
  id: string
  userId: number
  actor: string
  name: AgentEventName
  arguments: Record<string, unknown>
  url: string
  createdAt: string
  expiresAt: string
  deliveryStatus: DeliveryStatus
}

type Row = typeof subscriptions.$inferSelect

/** Keys sorted, so the same arguments are the same text. Arguments are flat: the catalog takes no nested ones. */
function canonical(raw: unknown): string {
  return JSON.stringify(Object.fromEntries(Object.entries(raw ?? {}).toSorted(([a], [b]) => (a < b ? -1 : 1))))
}

interface Target {
  name: AgentEventName
  filter: AgentEventFilter
  arguments: string
  url: string
}

function parseTarget(input: Record<string, unknown>): Result<Target, SubscriptionError> {
  if (!isAgentEventName(input['name'])) return err('unknown_event')
  const filter = parseAgentEventArguments(input['name'], input['arguments'])
  if (!filter.ok) return filter
  const url = webhookUrl(input['url'])
  if (url === undefined || url.length > MAX_WEBHOOK_URL_LENGTH || !url.startsWith('https:') || url.includes('#')) return err('invalid_url')
  return ok({ name: input['name'], filter: filter.value, arguments: canonical(input['arguments']), url })
}

/** One row per subscriber, URL, event and arguments. The tenant is in it because the index spans tenants on Postgres. */
function keyOf(ctx: PhiloTenantContext, principal: Pick<Principal, 'user' | 'actor'>, target: Target): string {
  const parts = [ctx.tenantId, principal.user.id, principal.actor, target.url, target.name, target.arguments]
  return `sub_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`
}

/** The key bytes in a Standard Webhooks secret: `whsec_` and the base64 of 24 to 64 bytes. */
function secretBytes(secret: unknown): Buffer | undefined {
  if (typeof secret !== 'string') return undefined
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1]
  if (encoded === undefined) return undefined
  const bytes = Buffer.from(encoded, 'base64')
  // Node skips what it cannot decode; only text that decodes whole is a secret.
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return undefined
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined
}

/** Standard Webhooks: HMAC-SHA256 over `<id>.<timestamp>.<body>`, one `v1,` signature per live secret. */
export function signAgentEvent(secrets: readonly string[], id: string, timestamp: string, body: string): string {
  return secrets
    .map((secret) => {
      const key = secretBytes(secret)
      if (key === undefined) throw new Error('a stored subscription secret is not usable')
      return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`
    })
    .join(' ')
}

async function sendPublic(url: string, headers: Record<string, string>, body: string): Promise<SendOutcome> {
  try {
    const answer = await fetchGuarded(
      new URL(url),
      { method: 'POST', headers, body, maxBytes: MAX_ANSWER_BYTES, publicOnly: true },
      {},
    )
    return { status: answer.status, body: answer.body }
  } catch (error: unknown) {
    if (error instanceof Error) {
      if (error.name === 'AbortError' || error.name === 'TimeoutError') return { error: 'timeout' }
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (/TLS|SSL|CERT|SIGNED|EPROTO/.test(code)) return { error: 'tls_error' }
    }
    return { error: 'connection_refused' }
  }
}

function liveSecrets(row: Pick<Row, 'secret' | 'previousSecret' | 'previousSecretUntil'>, now = Date.now()): string[] {
  const { secret, previousSecret, previousSecretUntil } = row
  const rotating = previousSecret !== null && previousSecretUntil !== null && previousSecretUntil.getTime() > now
  return rotating ? [secret, previousSecret] : [secret]
}

function post(deps: AgentEventDeps, target: { url: string; key: string; secrets: readonly string[] }, id: string, body: string): Promise<SendOutcome> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const send = deps.tuning?.send ?? sendPublic
  return send(
    target.url,
    {
      'Content-Type': 'application/json',
      'User-Agent': `philo/${VERSION}`,
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signAgentEvent(target.secrets, id, timestamp, body),
      'X-MCP-Subscription-Id': target.key,
    },
    body,
  )
}

function failureOf(outcome: SendOutcome): DeliveryError | undefined {
  if ('error' in outcome) return outcome.error
  if (outcome.status >= 200 && outcome.status < 300) return undefined
  return outcome.status >= 500 ? 'http_5xx' : 'http_4xx'
}

/** Whoever answers at the URL must echo a fresh value before anything is sent there. */
async function verifyCallback(deps: AgentEventDeps, url: string, key: string, secret: string): Promise<DeliveryError | undefined> {
  const challenge = randomBytes(24).toString('base64url')
  const body = JSON.stringify({ type: 'verification', challenge })
  const outcome = await post(deps, { url, key, secrets: [secret] }, `msg_verification_${randomBytes(12).toString('hex')}`, body)
  const failure = failureOf(outcome)
  if (failure !== undefined) return failure
  const echoed = 'body' in outcome ? parseJsonObject(outcome.body)['challenge'] : undefined
  if (typeof echoed !== 'string') return 'challenge_failed'
  const [a, b] = [Buffer.from(echoed), Buffer.from(challenge)]
  return a.length === b.length && timingSafeEqual(a, b) ? undefined : 'challenge_failed'
}

function statusOf(row: Row): DeliveryStatus {
  return {
    active: row.suspendedAt === null,
    lastDeliveryAt: row.lastDeliveryAt?.toISOString() ?? null,
    lastError: row.lastError as DeliveryError | null,
    failedSince: row.failedSince?.toISOString() ?? null,
  }
}

async function find(ctx: PhiloTenantContext, key: string): Promise<Row | undefined> {
  return (await ctx.db.select().from(subscriptions).where(eq(subscriptions.key, key)).limit(1))[0]
}

/**
 * Subscribes, or renews what is there: same subscriber, URL, event and
 * arguments. A renewal keeps the stored position, which only an accepted
 * delivery moves, and starts a suspended one again from it.
 */
export async function subscribe(
  deps: AgentEventDeps,
  principal: Principal,
  input: Record<string, unknown>,
  now = new Date(),
): Promise<Result<SubscribeResult, SubscriptionError> | { ok: false; error: 'callback_failed'; reason: DeliveryError }> {
  const { tenant } = deps
  const parsed = parseTarget(input)
  if (!parsed.ok) return parsed
  const target = parsed.value
  const { secret, cursor, maxAgeMs, ttlMs } = input
  if (typeof secret !== 'string' || secretBytes(secret) === undefined) return err('invalid_secret')
  if (cursor !== undefined && cursor !== null && !isCount(cursor)) return err('invalid_request')
  if (maxAgeMs !== undefined && !isCount(maxAgeMs)) return err('invalid_request')
  // No expiry is something a client may ask for and a server may decline.
  if (ttlMs !== undefined && ttlMs !== null && !isCount(ttlMs)) return err('invalid_request')
  const ttl = Math.min(Math.max(ttlMs ?? MAX_SUBSCRIPTION_TTL_MS, MIN_SUBSCRIPTION_TTL_MS), MAX_SUBSCRIPTION_TTL_MS)
  const expiresAt = new Date(now.getTime() + ttl)
  const key = keyOf(tenant, principal, target)

  const existing = await find(tenant, key)
  if (existing !== undefined && existing.expiresAt > now) {
    const rotated = existing.secret !== secret
    const [row] = await tenant.db
      .update(subscriptions)
      .set({
        expiresAt,
        secret,
        ...(rotated && { previousSecret: existing.secret, previousSecretUntil: new Date(now.getTime() + ROTATION_MS) }),
        suspendedAt: null,
      })
      .where(eq(subscriptions.key, key))
      .returning()
    if (row !== undefined) {
      pump(deps)
      // The status as it was, so the client learns why nothing arrived.
      return ok({ id: key, refreshBefore: expiresAt.toISOString(), cursor: row.position, truncated: false, deliveryStatus: statusOf(existing) })
    }
  }

  const [verified] = await tenant.db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.userId, principal.user.id),
        eq(subscriptions.actor, principal.actor),
        eq(subscriptions.url, target.url),
        gt(subscriptions.expiresAt, now),
      ),
    )
    .limit(1)
  // Asked again after the challenge; here it saves a full caller the outbound request.
  if (await isFull(tenant, principal.user.id, now)) return err('too_many_subscriptions')
  if (verified === undefined) {
    const reason = await verifyCallback(deps, target.url, key, secret)
    if (reason !== undefined) return { ok: false, error: 'callback_failed', reason }
  }

  const { position, truncated } = await startingPosition(
    tenant.db,
    typeof cursor === 'number' ? cursor : undefined,
    maxAgeMs === undefined ? undefined : new Date(now.getTime() - maxAgeMs),
  )

  const stored = await transaction(tenant, async (tx) => {
    await tx.delete(subscriptions).where(and(eq(subscriptions.key, key), lte(subscriptions.expiresAt, now)))
    if (await isFull({ db: tx }, principal.user.id, now)) return false
    await tx
      .insert(subscriptions)
      .values({
        key,
        userId: principal.user.id,
        actor: principal.actor,
        name: target.name,
        arguments: target.arguments,
        url: target.url,
        secret,
        position,
        expiresAt,
      })
      // Two of the same request at once: both were verified, and one row is what they asked for.
      .onConflictDoUpdate({ target: subscriptions.key, set: { secret, expiresAt } })
    return true
  })
  if (!stored) return err('too_many_subscriptions')
  pump(deps)
  return ok({ id: key, refreshBefore: expiresAt.toISOString(), cursor: position, truncated })
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

async function isFull(ctx: Pick<PhiloTenantContext, 'db'>, userId: number, now: Date): Promise<boolean> {
  const [all] = await ctx.db
    .select({ n: asNumber(count()) })
    .from(subscriptions)
    .where(gt(subscriptions.expiresAt, now))
  const [own] = await ctx.db
    .select({ n: asNumber(count()) })
    .from(subscriptions)
    .where(and(gt(subscriptions.expiresAt, now), eq(subscriptions.userId, userId)))
  return (all?.n ?? 0) >= MAX_SUBSCRIPTIONS || (own?.n ?? 0) >= MAX_SUBSCRIPTIONS_PER_USER
}

/** Ends the caller's own subscription. One that is not there is already ended. */
export async function unsubscribe(
  ctx: PhiloTenantContext,
  principal: Principal,
  input: Record<string, unknown>,
): Promise<Result<null, SubscriptionError>> {
  const target = parseTarget(input)
  if (!target.ok) return target
  await ctx.db.delete(subscriptions).where(eq(subscriptions.key, keyOf(ctx, principal, target.value)))
  return ok(null)
}

/** An admin sees everyone's, a user their own. */
export async function listSubscriptions(ctx: PhiloTenantContext, principal: Principal, now = new Date()): Promise<AgentSubscriptionRecord[]> {
  const rows = await ctx.db
    .select()
    .from(subscriptions)
    .where(
      and(gt(subscriptions.expiresAt, now), principal.role === 'admin' ? undefined : eq(subscriptions.userId, principal.user.id)),
    )
    .orderBy(asc(subscriptions.id))
  return rows.map((row) => ({
    id: row.key,
    userId: row.userId,
    actor: row.actor,
    name: row.name as AgentEventName,
    arguments: parseJsonObject(row.arguments),
    url: row.url,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    deliveryStatus: statusOf(row),
  }))
}

/** Ends one by id: any, for an admin, or one's own. The client may subscribe again while it holds a credential. */
export async function endSubscription(ctx: PhiloTenantContext, principal: Principal, key: string): Promise<boolean> {
  const ended = await ctx.db
    .delete(subscriptions)
    .where(and(eq(subscriptions.key, key), principal.role === 'admin' ? undefined : eq(subscriptions.userId, principal.user.id)))
    .returning({ id: subscriptions.id })
  return ended.length > 0
}

/**
 * Whether whoever subscribed could still ask today: the account has access
 * and the credential is still held. An OAuth client's tokens rotate, so for
 * one it is any live grant of this user's.
 */
async function subscriberHolds(deps: AgentEventDeps, row: Row, now = new Date()): Promise<boolean> {
  const { db } = deps.tenant
  if ((await userWithAccess(db, row.userId, deps.access ?? ROLES_ON_ACCOUNTS, now)) === undefined) return false
  const [kind, id = ''] = [row.actor.slice(0, row.actor.indexOf(':')), row.actor.slice(row.actor.indexOf(':') + 1)]
  if (kind === 'api_key') {
    const held = and(eq(apiKeys.id, Number(id)), eq(apiKeys.userId, row.userId))
    return (await db.select({ id: apiKeys.id }).from(apiKeys).where(held).limit(1)).length > 0
  }
  if (kind === 'oauth' && deps.externalIdp !== true) {
    for (const table of [refreshTokens, accessTokens] as const) {
      const live = and(eq(table.clientId, id), eq(table.userId, row.userId), gt(table.expiresAt, now))
      if ((await db.select({ userId: table.userId }).from(table).where(live).limit(1)).length > 0) return true
    }
    return false
  }
  return true
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

/** Tells the endpoint its subscription is over, once and best-effort, and forgets it. */
async function terminate(deps: AgentEventDeps, row: Row): Promise<void> {
  await deps.tenant.db.delete(subscriptions).where(eq(subscriptions.id, row.id))
  const body = JSON.stringify({ type: 'terminated', error: { code: -32024, message: 'Access to this event ended' } })
  await post(deps, { url: row.url, key: row.key, secrets: liveSecrets(row) }, `msg_terminated_${randomBytes(12).toString('hex')}`, body)
}

type Delivered = 'accepted' | 'gone' | 'failed' | 'stopped'

/** One event, with its retries. The row is read again before each attempt: it may have been renewed, or ended. */
async function deliver(deps: AgentEventDeps, key: string, event: AgentEvent): Promise<Delivered> {
  const { tenant } = deps
  // The same on every attempt, and different for each subscription, so a
  // receiver with two of them drops neither. SEP-3415 dedupes on the header
  // and ChatGPT on the body's id, so the two are the same value.
  const id = `${event.eventId}_${key.slice(-8)}`
  const body = JSON.stringify({
    eventId: id,
    name: event.name,
    timestamp: event.occurredAt,
    data: event.data,
    cursor: String(event.cursor),
  })
  const delays = deps.tuning?.retryDelaysMs ?? RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    if (!isOpen(tenant.db)) return 'stopped'
    const row = await find(tenant, key)
    if (row === undefined || row.expiresAt.getTime() <= Date.now()) return 'stopped'
    if (!(await subscriberHolds(deps, row))) {
      // A refresh deletes its token before the next is stored; ask once more.
      await pause(1_000)
      if (!isOpen(tenant.db)) return 'stopped'
      if (!(await subscriberHolds(deps, row))) {
        await terminate(deps, row)
        return 'stopped'
      }
    }
    // A lead erased between attempts is not spoken of again.
    if (!(await leadIsPresent(tenant, Number(event.data['leadId'])))) return 'accepted'

    const outcome = await post(deps, { url: row.url, key, secrets: liveSecrets(row) }, id, body)
    if (!isOpen(tenant.db)) return 'stopped'
    const at = new Date()
    const failure = failureOf(outcome)
    const status = 'status' in outcome ? outcome.status : 0
    if (status === 410) return 'gone'
    if (failure === undefined || status === 413) {
      await tenant.db
        .update(subscriptions)
        .set({ position: event.cursor, lastDeliveryAt: at, lastError: null, failedSince: null })
        .where(eq(subscriptions.key, key))
      return 'accepted'
    }
    const delay = delays[attempt]
    await tenant.db
      .update(subscriptions)
      .set({ lastError: failure, failedSince: row.failedSince ?? at, ...(delay === undefined && { suspendedAt: at }) })
      .where(eq(subscriptions.key, key))
    if (delay === undefined) return 'failed'
    await pause(delay)
  }
}

/** Sends one subscription everything after its position, in order. */
async function drain(deps: AgentEventDeps, key: string): Promise<void> {
  const { tenant } = deps
  for (;;) {
    if (!isOpen(tenant.db)) return
    const row = await find(tenant, key)
    if (row === undefined || row.suspendedAt !== null || row.expiresAt.getTime() <= Date.now()) return
    const name = row.name as AgentEventName
    const filter = parseAgentEventArguments(name, parseJsonObject(row.arguments))
    if (!filter.ok) throw new Error(`subscription ${row.id} has arguments this release does not take`)
    const page = await readAgentEvents(tenant, { name, filter: filter.value, reader: row.actor, after: row.position, limit: PAGE })
    for (const event of page.events) {
      const delivered = await deliver(deps, key, event)
      if (delivered === 'gone') await tenant.db.delete(subscriptions).where(eq(subscriptions.key, key))
      if (delivered !== 'accepted') return
    }
    if (page.cursor !== row.position) {
      await tenant.db.update(subscriptions).set({ position: page.cursor }).where(eq(subscriptions.key, key))
    }
    if (!page.hasMore) return
  }
}

/** Subscriptions being sent to now. True: something was stored meanwhile, so look again. */
const drainsOf = perTenantState(() => new Map<string, boolean>())

function drainOnce(deps: AgentEventDeps, key: string): void {
  const running = drainsOf(deps.tenant)
  if (running.has(key)) {
    running.set(key, true)
    return
  }
  running.set(key, false)
  void drain(deps, key)
    .catch((error: unknown) => {
      if (isOpen(deps.tenant.db)) console.error('agent events: delivery failed', error)
      // Not again at once: the sweep retries it.
      running.set(key, false)
    })
    .finally(() => {
      const again = running.get(key) === true
      running.delete(key)
      if (again) drainOnce(deps, key)
    })
}

/** Sends every live subscription what it has not had. Returns at once. */
function pump(deps: AgentEventDeps): void {
  const { db } = deps.tenant
  if (!isOpen(db)) return
  db.select({ key: subscriptions.key, suspendedAt: subscriptions.suspendedAt })
    .from(subscriptions)
    .where(gt(subscriptions.expiresAt, new Date()))
    .then(
      (rows) => {
        for (const row of rows) if (row.suspendedAt === null) drainOnce(deps, row.key)
      },
      (error: unknown) => {
        if (isOpen(db)) console.error('agent events: could not read subscriptions', error)
      },
    )
}

/** Stores and sends one tenant's events as they happen. Returns the stop. */
export function startAgentEvents(deps: AgentEventDeps): () => void {
  const stopLog = startAgentEventLog(deps.tenant)
  const stopSending = onAgentEvents(deps.tenant, () => pump(deps))
  return () => {
    stopLog()
    stopSending()
  }
}

/** One pass of the clock: timed events, old rows, lapsed subscriptions, and whatever a restart left unsent. */
export async function sweepAgentEvents(deps: AgentEventDeps, now = new Date()): Promise<void> {
  await recordTimedEvents(deps.tenant, now)
  await pruneAgentEvents(deps.tenant, now)
  await deps.tenant.db.delete(subscriptions).where(lte(subscriptions.expiresAt, now))
  pump(deps)
}

export function startAgentEventSweep(tenants: Tenants, depsFor: (ctx: PhiloTenantContext) => AgentEventDeps): () => void {
  return startTenantJob(tenants, 'agent events: sweep', (ctx) => sweepAgentEvents(depsFor(ctx)), SWEEP_MS)
}
