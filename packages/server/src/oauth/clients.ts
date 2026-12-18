import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js'
import { OAuthClientMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { and, asc, eq, inArray, lt, ne, notExists, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { accessTokens, authorizationCodes, oauthClients, refreshTokens } from '../db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from './first-party.ts'

const SECRET_BYTES = 32

/**
 * Registered clients kept per instance. Reaching it evicts the oldest
 * registration that holds no grant rather than refusing the new one: this
 * endpoint is unauthenticated, so a hard cap would let a stranger fill the
 * table and keep the operator from ever connecting a client — the same
 * availability trap `FailureThrottle` exists to avoid. What keeps one caller
 * from driving that eviction is the per-address budget on the route
 * (`AuthGuards.registrations`), which is far below this.
 */
export const MAX_REGISTERED_CLIENTS = 200

/**
 * How long a freshly registered client is left alone before an unused
 * registration is swept. A client that never finished a flow — and never
 * will, because the operator closed the tab — is the common case, and the
 * endpoint that creates them is unauthenticated by construction (RFC 7591).
 * A registration in use is never touched: it holds a token or a live code.
 */
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Auth methods this server accepts at the token endpoint. `none` is a public
 * client: PKCE is what protects it, and OAuth 2.1 requires PKCE either way.
 */
const AUTH_METHODS: ReadonlySet<string> = new Set(['client_secret_basic', 'client_secret_post', 'none'])

const DEFAULT_AUTH_METHOD = 'client_secret_basic'

/**
 * How much of a client's self-declared name and URI the consent page will show.
 * Registration is unauthenticated, so these are a stranger's text on the one
 * screen that guards the whole CRM: uncapped, a "name" of several screens of
 * reassuring prose pushes the redirect target below the fold. Same reasoning,
 * and roughly the same number, as `MAX_API_KEY_NAME_LENGTH`.
 */
export const MAX_CLIENT_NAME_LENGTH = 80
export const MAX_CLIENT_URI_LENGTH = 200

function truncate(value: string | undefined, limit: number): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit - 1)}…`
}

export interface RegisteredClient {
  clientId: string
  clientName: string | null
  clientUri: string | null
  redirectUris: string[]
  /** Null for a public client, which authenticates with PKCE alone. */
  clientSecretHash: string | null
  tokenEndpointAuthMethod: string
  createdAt: Date
}

/** Same reasoning as `hashApiKey`: a 256-bit secret this server generated. */
function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

/**
 * The one spelling of a redirect URI this server stores, compares, shows, and
 * sends a code to: the URL parser's serialization, with the host in its ASCII
 * (punycode) form. Undefined when the URI cannot be used at all.
 *
 * Every redirect URI goes through here before it is used, because the raw text
 * is not what a browser follows. `https://instance.example@attacker.example/`,
 * a homograph host, or a backslash all read as one place on the consent page
 * and resolve to another — so the page and the redirect must both be built
 * from the parsed form, never from what the client sent.
 *
 * Userinfo is refused rather than stripped: it has no legitimate use in a
 * redirect URI, and its only effect is to make the text lie about the host. A
 * fragment is forbidden too (RFC 6749 §3.1.2) and would be dropped when the
 * code is appended anyway.
 */
export function canonicalRedirectUri(raw: string): string | undefined {
  if (raw.includes('#')) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return undefined
  return url.href
}

/**
 * Redirect targets this server is willing to register. Refuses anything
 * `canonicalRedirectUri` refuses, then applies the scheme policy:
 * https anywhere, http only on loopback (RFC 8252 §7.3, for a native client
 * listening on an ephemeral port). Everything else — custom app schemes
 * included — is refused: a single-tenant CRM's connector clients are a browser
 * or a local process, and a scheme any installed app can claim is not a place
 * to put a credential.
 */
export function isAllowedRedirectUri(raw: string): boolean {
  const canonical = canonicalRedirectUri(raw)
  if (canonical === undefined) return false
  const url = new URL(canonical)
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
}

export type RegistrationError =
  | 'invalid_client_metadata'
  | 'invalid_redirect_uri'
  | 'unsupported_auth_method'
  | 'too_many_clients'

/**
 * RFC 7591 dynamic client registration.
 *
 * The issued secret never expires (`client_secret_expires_at: 0`). The
 * alternative — the SDK's 30-day default — would silently break a working
 * connector a month after it was set up, with nothing on screen saying why, and
 * the secret is 256 bits of CSPRNG output rather than anything guessable.
 */
export async function registerClient(
  ctx: PhiloTenantContext,
  metadata: unknown,
  now = new Date(),
): Promise<{ ok: true; value: OAuthClientInformationFull } | { ok: false; error: RegistrationError }> {
  const parsed = OAuthClientMetadataSchema.safeParse(metadata)
  if (!parsed.success) return { ok: false, error: 'invalid_client_metadata' }

  const redirectUris: string[] = []
  for (const raw of parsed.data.redirect_uris) {
    const canonical = canonicalRedirectUri(raw)
    if (canonical === undefined || !isAllowedRedirectUri(raw)) {
      return { ok: false, error: 'invalid_redirect_uri' }
    }
    redirectUris.push(canonical)
  }
  if (redirectUris.length === 0) return { ok: false, error: 'invalid_redirect_uri' }

  const authMethod = parsed.data.token_endpoint_auth_method ?? DEFAULT_AUTH_METHOD
  if (!AUTH_METHODS.has(authMethod)) return { ok: false, error: 'unsupported_auth_method' }

  const clientId = randomUUID()
  const secret = authMethod === 'none' ? undefined : randomBytes(SECRET_BYTES).toString('base64url')
  const clientName = truncate(parsed.data.client_name, MAX_CLIENT_NAME_LENGTH)
  const clientUri = truncate(parsed.data.client_uri, MAX_CLIENT_URI_LENGTH)

  // One transaction: the slot check and the insert must not interleave with another registration.
  const registered = await transaction(ctx, async (tx) => {
    // Before the insert, so a stale registration frees the slot it is holding.
    await sweepUnusedClients(tx, now)
    if ((await countClients(tx)) >= MAX_REGISTERED_CLIENTS) {
      await evictOldestUnusedClients(tx, MAX_REGISTERED_CLIENTS - 1)
      // Only when every remaining slot holds a live grant, which no stranger can
      // arrange — reaching one takes the operator's password.
      if ((await countClients(tx)) >= MAX_REGISTERED_CLIENTS) return false
    }
    await tx.insert(oauthClients).values({
      clientId,
      clientSecretHash: secret === undefined ? null : hashSecret(secret),
      clientName,
      clientUri,
      redirectUris: JSON.stringify(redirectUris),
      tokenEndpointAuthMethod: authMethod,
      createdAt: now,
    })
    return true
  })
  if (!registered) return { ok: false, error: 'too_many_clients' }

  const issuedAt = Math.floor(now.getTime() / 1000)
  return {
    ok: true,
    value: {
      ...parsed.data,
      client_id: clientId,
      client_id_issued_at: issuedAt,
      token_endpoint_auth_method: authMethod,
      redirect_uris: redirectUris,
      // What was actually registered, not what was asked for (RFC 7591 §3.2.1)
      // — the two differ whenever the text was too long to show.
      ...(clientName === null ? {} : { client_name: clientName }),
      ...(clientUri === null ? {} : { client_uri: clientUri }),
      ...(secret === undefined ? {} : { client_secret: secret, client_secret_expires_at: 0 }),
    },
  }
}

export async function getClient(ctx: PhiloTenantContext, clientId: string): Promise<RegisteredClient | undefined> {
  const { db } = ctx
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1)
  if (row === undefined) return undefined
  return {
    clientId: row.clientId,
    clientName: row.clientName,
    clientUri: row.clientUri,
    redirectUris: parseRedirectUris(row.redirectUris),
    clientSecretHash: row.clientSecretHash,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    createdAt: row.createdAt,
  }
}

/**
 * A row this server wrote, so malformed JSON is a corrupted database rather
 * than untrusted input — but a throw here would take down the authorize page
 * for every client, so it degrades to "no registered redirect URI" instead,
 * which fails the one client that is affected.
 *
 * Canonicalized again on the way out, so a row registered before
 * `canonicalRedirectUri` existed can never authorize a URI it would now refuse.
 * The scheme policy is not reapplied: the first-party row is configuration,
 * written from `PHILO_APP_URL`, not a stranger's registration.
 */
function parseRedirectUris(raw: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const uris: string[] = []
  for (const uri of parsed) {
    const canonical = typeof uri === 'string' ? canonicalRedirectUri(uri) : undefined
    if (canonical !== undefined) uris.push(canonical)
  }
  return uris
}

/** Constant-time, so a wrong secret cannot be found one character at a time. */
export function clientSecretMatches(client: RegisteredClient, presented: string): boolean {
  if (client.clientSecretHash === null) return false
  const expected = Buffer.from(client.clientSecretHash, 'hex')
  const actual = Buffer.from(hashSecret(presented), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

async function countClients(db: Executor): Promise<number> {
  const [row] = await db.select({ count: asNumber(sql<number>`count(*)`) }).from(oauthClients)
  return row?.count ?? 0
}

/**
 * "Unused" means holding no token and no live authorization code — the rows
 * that cascade from `oauth_clients`. Everything that deletes a registration is
 * qualified by this, so none of it can reach a working connector. The PWA's own
 * row is never a candidate: it is configuration, not a registration.
 */
function isUnused(db: Executor) {
  return and(
    ne(oauthClients.clientId, FIRST_PARTY_CLIENT_ID),
    notExists(
      db.select({ one: sql`1` }).from(accessTokens).where(eq(accessTokens.clientId, oauthClients.clientId)),
    ),
    notExists(
      db.select({ one: sql`1` }).from(refreshTokens).where(eq(refreshTokens.clientId, oauthClients.clientId)),
    ),
    notExists(
      db
        .select({ one: sql`1` })
        .from(authorizationCodes)
        .where(eq(authorizationCodes.clientId, oauthClients.clientId)),
    ),
  )
}

/** Sweeps registrations that were never used and are past the grace period. */
export async function deleteUnusedClients(ctx: PhiloTenantContext, now = new Date()): Promise<void> {
  await sweepUnusedClients(ctx.db, now)
}

async function sweepUnusedClients(db: Executor, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - UNUSED_CLIENT_TTL_MS)
  await db.delete(oauthClients).where(and(lt(oauthClients.createdAt, cutoff), isUnused(db)))
}

/**
 * Drops unused registrations, oldest first, until at most `target` remain.
 * Ignores the grace period: this only runs when the table is full, where
 * holding a stranger's day-old registration costs the operator the ability to
 * connect anything at all.
 */
async function evictOldestUnusedClients(db: Executor, target: number): Promise<void> {
  const surplus = await countClients(db) - target
  if (surplus <= 0) return
  const doomed = (await db
    .select({ clientId: oauthClients.clientId })
    .from(oauthClients)
    .where(isUnused(db))
    .orderBy(asc(oauthClients.createdAt))
    .limit(surplus))
    .map((row) => row.clientId)
  if (doomed.length === 0) return
  await db.delete(oauthClients).where(inArray(oauthClients.clientId, doomed))
}
