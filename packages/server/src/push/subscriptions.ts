import { count, eq, inArray, type SQL } from 'drizzle-orm'
import { accountIdsWithAccess, lapsedAccountIds, type AccessPolicy } from '../auth/access.ts'
import type { Db } from '../db/index.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import { pushSubscriptions } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { isRefusedHost } from './destination.ts'
import { perTenant } from '../db/dialect.ts'

/**
 * A `PushSubscription` as the browser serializes it, flattened. The two keys
 * come out of `subscription.getKey()` base64url-encoded by the client.
 */
export interface PushSubscriptionInput {
  endpoint: string
  p256dh: string
  auth: string
}

export interface StoredSubscription extends PushSubscriptionInput {
  id: number
}

/**
 * Push endpoints are long — FCM's carry a registration id — but they are URLs,
 * not payloads. Well past anything a real push service issues, and short enough
 * that the column cannot be used as storage.
 */
const MAX_ENDPOINT_LENGTH = 2_000

/** A P-256 point and a 16-byte secret, base64url. Both are far under this. */
const MAX_KEY_LENGTH = 200

/**
 * Browsers one account may register. A person has a phone, a laptop, maybe a
 * tablet and a second browser; ten is room for that with plenty to spare.
 */
export const MAX_SUBSCRIPTIONS_PER_ACCOUNT = 10

/**
 * Browsers the whole instance may register. Single-tenant: one business's team,
 * each with a handful of devices. Every row is a request on every new lead.
 */
export const MAX_SUBSCRIPTIONS = 50

export type SubscriptionError = 'invalid_subscription' | 'too_many_subscriptions'

/** Base64url, as the Push API encodes both keys. No padding, no plain-base64 characters. */
const BASE64URL = /^[A-Za-z0-9_-]+$/

function readKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > MAX_KEY_LENGTH) return undefined
  return BASE64URL.test(value) ? value : undefined
}

/**
 * The endpoint the push service handed the browser. Required to be https: it is
 * a capability URL that this server will make outbound requests to, so a stored
 * `http://` or `file://` endpoint would be an authenticated user pointing the
 * process at a plaintext or local target. Every real push service issues https,
 * on a public host — so an address literal or name that is plainly this machine
 * or the private network is refused too. Names are resolved by the route, and
 * every send checks again (destination.ts).
 */
function readEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > MAX_ENDPOINT_LENGTH) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:') return undefined
  return isRefusedHost(url.hostname) ? undefined : value
}

/**
 * Accepts either shape the client might send: the nested `keys` object of a
 * serialized `PushSubscription`, or the flat one this module stores. Nothing is
 * coerced — a field that is not what it should be refuses the whole thing,
 * because a subscription stored with a truncated key fails only at send time,
 * on the channel nothing reports.
 */
export function validateSubscription(
  body: Record<string, unknown>,
): Result<PushSubscriptionInput, SubscriptionError> {
  const endpoint = readEndpoint(body['endpoint'])
  if (endpoint === undefined) return err('invalid_subscription')

  const rawKeys = body['keys']
  const keys = typeof rawKeys === 'object' && rawKeys !== null ? (rawKeys as Record<string, unknown>) : body
  const p256dh = readKey(keys['p256dh'])
  const auth = readKey(keys['auth'])
  if (p256dh === undefined || auth === undefined) return err('invalid_subscription')

  return ok({ endpoint, p256dh, auth })
}

/**
 * Stores the subscription, replacing whatever was on that endpoint. Upsert
 * rather than insert because re-subscribing is the ordinary case — a browser
 * hands back the same endpoint when permission is re-granted, and the keys
 * rotate with it. Re-pointing `userId` is deliberate: the endpoint belongs to
 * the browser that presented it, and that is the account now using it.
 *
 * Every stored row is an outbound request on every new lead, so both caps are
 * checked in the same transaction as the write: a refused endpoint inserts
 * nothing, and a burst of requests cannot each see room that only one has.
 * Replacing an endpoint the account already holds never counts against them.
 *
 * `held` is asked in the same transaction too: the route awaits a DNS lookup
 * after authorizing, and a password change in that gap deletes the account's
 * devices, so a row written after it would outlive the credential that asked.
 */
export async function saveSubscription(
  ctx: PhiloTenantContext,
  userId: number,
  input: PushSubscriptionInput,
  held: (tx: Executor) => Promise<boolean>,
): Promise<Result<void, 'too_many_subscriptions' | 'credential_revoked'>> {
  return transaction(ctx, async (tx) => {
    if (!(await held(tx))) return err('credential_revoked')
    const [existing] = await tx
      .select({ userId: pushSubscriptions.userId })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, input.endpoint))
    if (existing === undefined && (await countRows(tx)) >= MAX_SUBSCRIPTIONS) {
      return err('too_many_subscriptions')
    }
    if (
      existing?.userId !== userId &&
      (await countRows(tx, eq(pushSubscriptions.userId, userId))) >= MAX_SUBSCRIPTIONS_PER_ACCOUNT
    ) {
      return err('too_many_subscriptions')
    }
    await tx
      .insert(pushSubscriptions)
      .values({ userId, ...input })
      .onConflictDoUpdate({
        target: perTenant(pushSubscriptions, pushSubscriptions.endpoint),
        set: { userId, p256dh: input.p256dh, auth: input.auth },
      })
    return ok(undefined)
  })
}

async function countRows(db: Executor, where?: SQL): Promise<number> {
  const [row] = await db.select({ rows: count() }).from(pushSubscriptions).where(where)
  return row?.rows ?? 0
}

/**
 * Forgets an endpoint. Deliberately not scoped to the calling user: the
 * endpoint is an unguessable capability URL issued to one browser, so
 * presenting it is the claim, and a subscription whose row moved to another
 * account must still be removable by the browser it actually belongs to.
 */
export async function deleteSubscription(db: Db, endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint))
}

/**
 * Every stored browser, whoever it belongs to. Delivery uses
 * `deliverableSubscriptions` instead.
 */
export async function listSubscriptions(db: Db): Promise<StoredSubscription[]> {
  return await db
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
}

/** Used when a regenerated VAPID pair leaves every stored row undeliverable. */
export async function deleteAllSubscriptions(db: Db): Promise<number> {
  return (await db.delete(pushSubscriptions).returning({ id: pushSubscriptions.id })).length
}

/**
 * The browsers a new lead goes to: every subscription of an account that has
 * access — ADR-0012. Single-tenant: everyone who works leads and turned push
 * on wants the lead.
 */
export async function deliverableSubscriptions(
  db: Db,
  policy: AccessPolicy,
  now = new Date(),
  /** Only these accounts' devices, still among those with access. */
  only?: ReadonlySet<number>,
): Promise<StoredSubscription[]> {
  const allowed = await accountIdsWithAccess(db, policy, now)
  if (only !== undefined) for (const id of allowed) if (!only.has(id)) allowed.delete(id)
  const rows = await db
    .select({
      id: pushSubscriptions.id,
      userId: pushSubscriptions.userId,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
  return rows
    .filter((row) => allowed.has(row.userId))
    .map(({ userId: _userId, ...subscription }) => subscription)
}

/**
 * Deletes the subscriptions of externally-managed accounts whose role
 * confirmation lapsed — ADR-0012: someone removed at the IdP stops getting
 * leads on their devices, and the rows go rather than linger. The account
 * keeps everything else, and its next sign-in can subscribe again. Nothing
 * happens when roles live on the account.
 */
export async function sweepLapsedSubscriptions(db: Db, policy: AccessPolicy, now = new Date()): Promise<number> {
  const lapsed = await lapsedAccountIds(db, policy, now)
  if (lapsed.length === 0) return 0
  return (
    await db
      .delete(pushSubscriptions)
      .where(inArray(pushSubscriptions.userId, lapsed))
      .returning({ id: pushSubscriptions.id })
  ).length
}
