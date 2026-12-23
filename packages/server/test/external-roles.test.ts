import { eq } from 'drizzle-orm'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey } from 'jose'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { activeAdmins, EXTERNAL_ROLE_MAX_AGE_MS, ROLE_CONFIRMATION_INTERVAL_MS } from '../src/auth/access.ts'
import { createFirstUser } from '../src/auth/credentials.ts'
import type { ExternalIdp } from '../src/auth/external-idp.ts'
import { apiKeys, pushSubscriptions, users } from '../src/db/schema.ts'
import { ADMIN_EMAIL, cleanupTestApps, createTestApp, jsonPost, type TestApp } from './support/app.ts'

/**
 * ADR-0012 with an external IdP and both role scopes configured: the role
 * comes from the token's scopes, one account per subject, and the stored role
 * is only a cache that PWA tokens confirm and demote.
 */

const ISSUER = 'https://idp.example.com/realms/philo'
const PWA_CLIENT = 'philo-web-external'
const AGENT_CLIENT = 'some-connector'
const USER_SCOPE = 'crm:user'
const ADMIN_SCOPE = 'crm:admin'
const DAY_MS = 24 * 60 * 60 * 1000

let privateKey: CryptoKey
let idp: ExternalIdp
let fetchSpy: MockInstance<typeof fetch>

beforeAll(async () => {
  const pair = await generateKeyPair('ES256')
  privateKey = pair.privateKey
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }
  idp = {
    issuer: ISSUER,
    audience: ['philo-api'],
    clientId: PWA_CLIENT,
    agentClientIds: [AGENT_CLIENT],
    scope: `openid email profile ${USER_SCOPE} ${ADMIN_SCOPE}`,
    resource: [],
    roles: { userScope: USER_SCOPE, adminScope: ADMIN_SCOPE },
    agentScope: `${USER_SCOPE} offline_access`,
    keys: createLocalJWKSet({ keys: [jwk] }),
    userinfoEndpoint: async () => 'https://idp.example.com/realms/philo/userinfo',
  }
})

beforeEach(() => {
  // Every outbound call is a userinfo request; by default the provider refuses it.
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 401 }))
})

afterEach(async () => {
  fetchSpy.mockRestore()
  await cleanupTestApps()
})

interface TokenOptions {
  /** `null` sends a token that names no client. */
  client?: string | null
  audience?: string
  subject?: string
  email?: string | null
  /** As `scope`, a space-separated string. */
  scope?: string
  /** As `scp`, an array. */
  scp?: string[]
}

function token(options: TokenOptions = {}): Promise<string> {
  const claims: Record<string, unknown> = options.client === null ? {} : { azp: options.client ?? PWA_CLIENT }
  const email = options.email === undefined ? 'owner@example.com' : options.email
  if (email !== null) Object.assign(claims, { email, email_verified: true, name: 'Owner' })
  if (options.scope !== undefined) claims['scope'] = options.scope
  if (options.scp !== undefined) claims['scp'] = options.scp
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(options.audience ?? 'philo-api')
    .setSubject(options.subject ?? 'owner-sub')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey)
}

const bearer = async (options: TokenOptions = {}) => ({ headers: { authorization: `Bearer ${await token(options)}` } })

async function principal(testApp: TestApp, options: TokenOptions) {
  const res = await testApp.app.request('/api/v1/auth/principal', await bearer(options))
  return { status: res.status, body: (await res.json()) as { role?: string; user?: { id: number; role: string }; error?: string } }
}

async function rowOf(testApp: TestApp, id = 1) {
  return (await testApp.db.select().from(users).where(eq(users.id, id)))[0]
}

async function app(): Promise<TestApp> {
  return await createTestApp({ externalIdp: idp })
}

/** `PHILO_OIDC_AGENT_CLIENT_IDS=*`: any client is an agent, as a self-registered MCP client is. */
async function wildcardApp(): Promise<TestApp> {
  return await createTestApp({ externalIdp: { ...idp, agentClientIds: '*' } })
}

/** A client nobody listed, as RFC 7591 dynamic registration mints them. */
const REGISTERED_CLIENT = 'dcr-7f3a9c'


/** An admin, provisioned by a PWA sign-in with both scopes. */
async function signedInAdmin(testApp: TestApp): Promise<void> {
  expect((await principal(testApp, { scope: `${USER_SCOPE} ${ADMIN_SCOPE}` })).status).toBe(200)
}

async function mintKey(testApp: TestApp, options: TokenOptions): Promise<string> {
  const res = await testApp.app.request('/api/v1/api-keys', jsonPost({ name: 'cron' }, { authorization: `Bearer ${await token(options)}` }))
  expect(res.status).toBe(201)
  return ((await res.json()) as { secret: string }).secret
}

const keyAuth = (secret: string) => ({ headers: { authorization: `Bearer ${secret}` } })

describe('a provider that signs with a post-quantum key (ADR-0045)', () => {
  it('is accepted, and a token signed by another key is not', async () => {
    const pair = await generateKeyPair('ML-DSA-65')
    const other = await generateKeyPair('ML-DSA-65')
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'pq', alg: 'ML-DSA-65' }
    const testApp = await createTestApp({ externalIdp: { ...idp, keys: createLocalJWKSet({ keys: [jwk] }) } })
    const statusWith = async (key: CryptoKey) => {
      const signed = await new SignJWT({ azp: PWA_CLIENT, email: 'owner@example.com', email_verified: true, scope: ADMIN_SCOPE })
        .setProtectedHeader({ alg: 'ML-DSA-65', kid: 'pq' })
        .setIssuer(ISSUER)
        .setAudience('philo-api')
        .setSubject('owner-sub')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key)
      return (await testApp.app.request('/api/v1/auth/principal', { headers: { authorization: `Bearer ${signed}` } })).status
    }
    expect(await statusWith(other.privateKey)).toBe(401)
    expect(await statusWith(pair.privateKey)).toBe(200)
  })
})

describe('the role a token names', () => {
  it.each([
    ['a scope string with the admin scope', { scope: `openid ${USER_SCOPE} ${ADMIN_SCOPE}` }, 'admin'],
    ['an scp array with the admin scope', { scp: ['openid', ADMIN_SCOPE, USER_SCOPE] }, 'admin'],
    ['the admin scope alone', { scope: ADMIN_SCOPE }, 'admin'],
    ['the user scope alone', { scope: `openid email ${USER_SCOPE}` }, 'user'],
    ['an scp array with the user scope', { scp: [USER_SCOPE] }, 'user'],
  ])('reads %s', async (_label, scopes, role) => {
    const testApp = await app()
    const { status, body } = await principal(testApp, scopes)
    expect(status).toBe(200)
    expect(body.role).toBe(role)
    expect(body.user?.role).toBe(role)
    expect((await rowOf(testApp))?.role).toBe(role)
  })

  it('matches scope tokens whole', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ scope: `${ADMIN_SCOPE}x ${USER_SCOPE}:read` }))
    expect(res.status).toBe(403)
  })

  it('caps the request at the token, so a user-scope token cannot reach admin routes', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/webhooks', await bearer({ scope: USER_SCOPE }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'admin_required' })
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="philo", error="insufficient_scope", scope="${ADMIN_SCOPE}"`,
    )
  })

  it('lets an admin-scope token reach admin routes', async () => {
    const testApp = await app()
    expect((await testApp.app.request('/api/v1/webhooks', await bearer({ scope: ADMIN_SCOPE }))).status).toBe(200)
  })
})

describe('a token with neither role scope', () => {
  it('is refused with 403 and a challenge naming the user scope, before any account exists', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ scope: 'openid email profile' }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'insufficient_scope' })
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="philo", error="insufficient_scope", scope="${USER_SCOPE}"`,
    )
    expect(await testApp.db.select().from(users)).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('never binds an account from the built-in IdP era', async () => {
    const testApp = await app()
    await createFirstUser(testApp.tenant, { email: ADMIN_EMAIL, passwordHash: 'unused', name: 'Admin' })
    const res = await testApp.app.request('/api/v1/leads', await bearer({ email: ADMIN_EMAIL }))
    expect(res.status).toBe(403)
    expect((await rowOf(testApp))?.externalSubject).toBeNull()
  })

  it('leaves a bound account exactly as it was: role, confirmation, keys and devices', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const secret = await mintKey(testApp, { scope: ADMIN_SCOPE })
    await testApp.db.insert(pushSubscriptions).values({ userId: 1, endpoint: 'https://push.example.com/s/1', p256dh: 'k', auth: 'a' })
    const before = await rowOf(testApp)

    for (const client of [PWA_CLIENT, AGENT_CLIENT]) {
      const res = await testApp.app.request('/api/v1/leads', await bearer({ client }))
      expect(res.status).toBe(403)
    }

    expect(await rowOf(testApp)).toEqual(before)
    expect(await testApp.db.select().from(apiKeys)).toHaveLength(1)
    expect(await testApp.db.select().from(pushSubscriptions)).toHaveLength(1)
    expect((await testApp.app.request('/api/v1/webhooks', keyAuth(secret))).status).toBe(200)
  })

  it('still reaches the public sign-in config', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/auth/config', await bearer({ scope: 'openid' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      issuer: ISSUER,
      clientId: PWA_CLIENT,
      scope: `openid email profile ${USER_SCOPE} ${ADMIN_SCOPE}`,
      resource: [],
      agentScope: `${USER_SCOPE} offline_access`,
    })
  })
})

describe('one account per subject', () => {
  it('provisions a second person as their own account', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const second = await principal(testApp, { subject: 'second-sub', email: 'second@example.com', scope: USER_SCOPE })
    expect(second.status).toBe(200)
    expect(second.body.user?.id).toBe(2)
    expect(second.body.role).toBe('user')
    expect(await rowOf(testApp, 2)).toMatchObject({
      email: 'second@example.com',
      externalSubject: `${ISSUER} second-sub`,
      role: 'user',
    })
    expect((await rowOf(testApp, 1))?.role).toBe('admin')
  })

  it('refuses a second subject that claims an address another subject holds', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const res = await testApp.app.request('/api/v1/leads', await bearer({ subject: 'impostor', scope: ADMIN_SCOPE }))
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(1)
  })

  it('binds an account from the built-in IdP era by its verified email', async () => {
    const testApp = await app()
    await createFirstUser(testApp.tenant, { email: ADMIN_EMAIL, passwordHash: 'unused', name: 'Admin' })
    const { status, body } = await principal(testApp, { email: ADMIN_EMAIL, scope: USER_SCOPE })
    expect(status).toBe(200)
    expect(body.user?.id).toBe(1)
    // The PWA's answer is the IdP's whole word: the migrated admin is now a user.
    expect(await rowOf(testApp)).toMatchObject({ externalSubject: `${ISSUER} owner-sub`, role: 'user' })
  })

  it('asks userinfo for a new subject whose token carries no email, and provisions from it', async () => {
    const testApp = await app()
    fetchSpy.mockImplementation(async () => Response.json({ sub: 'bare-sub', email: 'bare@example.com', email_verified: true }))
    const { status, body } = await principal(testApp, { subject: 'bare-sub', email: null, scope: USER_SCOPE })
    expect(status).toBe(200)
    expect(body.user?.id).toBe(1)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('refuses a new subject nobody vouches an email for', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ email: null, scope: USER_SCOPE }))
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })

  it('provisions a subject once when its first two tokens race', async () => {
    const testApp = await app()
    fetchSpy.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return Response.json({ sub: 'owner-sub', email: 'owner@example.com', email_verified: true })
    })
    const [a, b] = await Promise.all([
      testApp.app.request('/api/v1/leads', await bearer({ email: null, scope: USER_SCOPE })),
      testApp.app.request('/api/v1/leads', await bearer({ email: null, scope: USER_SCOPE })),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(await testApp.db.select().from(users)).toHaveLength(1)
  })
})

describe('the cached role', () => {
  it('is demoted by a PWA token holding only the user scope', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const { body } = await principal(testApp, { scope: USER_SCOPE })
    expect(body.role).toBe('user')
    expect((await rowOf(testApp))?.role).toBe('user')
    expect(await activeAdmins(testApp.db, { rolesFromIdp: true })).toEqual([])
  })

  it('is never demoted by an agent token holding only the user scope', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const secret = await mintKey(testApp, { scope: ADMIN_SCOPE })

    const agent = await principal(testApp, { client: AGENT_CLIENT, scope: USER_SCOPE })
    expect(agent.body.role).toBe('user')
    const refused = await testApp.app.request('/api/v1/webhooks', await bearer({ client: AGENT_CLIENT, scope: USER_SCOPE }))
    expect(refused.status).toBe(403)

    expect((await rowOf(testApp))?.role).toBe('admin')
    expect((await testApp.app.request('/api/v1/webhooks', keyAuth(secret))).status).toBe(200)
    expect((await activeAdmins(testApp.db, { rolesFromIdp: true })).map((row) => row.id)).toEqual([1])
  })

  it('is raised to admin by any token holding the admin scope, an agent\'s included', async () => {
    const testApp = await app()
    expect((await principal(testApp, { scope: USER_SCOPE })).body.role).toBe('user')
    await principal(testApp, { client: AGENT_CLIENT, scope: ADMIN_SCOPE })
    expect((await rowOf(testApp))?.role).toBe('admin')
  })

  it('is confirmed by any admitted token, at most once per interval', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const recent = new Date(Date.now() - ROLE_CONFIRMATION_INTERVAL_MS / 2)
    await testApp.db.update(users).set({ roleConfirmedAt: recent })
    await principal(testApp, { client: AGENT_CLIENT, scope: USER_SCOPE })
    expect((await rowOf(testApp))?.roleConfirmedAt).toEqual(recent)

    const stale = new Date(Date.now() - 20 * DAY_MS)
    await testApp.db.update(users).set({ roleConfirmedAt: stale })
    await principal(testApp, { client: AGENT_CLIENT, scope: USER_SCOPE })
    expect((await rowOf(testApp))!.roleConfirmedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000)
  })

  it('never decides a token: a stored admin acts as the user its PWA token names', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    expect((await testApp.app.request('/api/v1/webhooks', await bearer({ scope: USER_SCOPE }))).status).toBe(403)
  })
})

describe('the 30-day confirmation', () => {
  it.each([
    [29, 200],
    [31, 401],
  ])('an API key whose role was confirmed %d days ago answers %d', async (days, status) => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const secret = await mintKey(testApp, { scope: ADMIN_SCOPE })
    await testApp.db.update(users).set({ roleConfirmedAt: new Date(Date.now() - days * DAY_MS) })
    expect((await testApp.app.request('/api/v1/leads', keyAuth(secret))).status).toBe(status)
  })

  it('is restored by the next admitted token', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    const secret = await mintKey(testApp, { scope: ADMIN_SCOPE })
    await testApp.db.update(users).set({ roleConfirmedAt: new Date(Date.now() - EXTERNAL_ROLE_MAX_AGE_MS - DAY_MS) })
    expect((await testApp.app.request('/api/v1/leads', keyAuth(secret))).status).toBe(401)
    expect(await activeAdmins(testApp.db, { rolesFromIdp: true })).toEqual([])

    // A lapsed account still signs in with a token that holds a scope.
    expect((await principal(testApp, { scope: `${USER_SCOPE} ${ADMIN_SCOPE}` })).status).toBe(200)
    expect((await testApp.app.request('/api/v1/leads', keyAuth(secret))).status).toBe(200)
  })
})

describe('a deactivated account', () => {
  it('is refused with 403 account_disabled whatever scopes its token holds', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    await testApp.db.update(users).set({ disabledAt: new Date() })
    const before = await rowOf(testApp)

    const res = await testApp.app.request('/api/v1/leads', await bearer({ scope: `${USER_SCOPE} ${ADMIN_SCOPE}` }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'account_disabled' })
    expect(await rowOf(testApp)).toEqual(before)
  })
})

describe('minting an API key', () => {
  it('is refused to a token whose scopes name less than its account\'s stored role', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)

    const res = await testApp.app.request(
      '/api/v1/api-keys',
      jsonPost({ name: 'cron' }, { authorization: `Bearer ${await token({ client: AGENT_CLIENT, scope: `${USER_SCOPE} offline_access` })}` }),
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'admin_required' })
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="philo", error="insufficient_scope", scope="${ADMIN_SCOPE}"`,
    )
    expect(await testApp.db.select().from(apiKeys)).toEqual([])
    expect((await rowOf(testApp))?.role).toBe('admin')
  })

  it('is open to a user signed in through the PWA with the user scope', async () => {
    const testApp = await app()
    expect((await principal(testApp, { scope: USER_SCOPE })).body.role).toBe('user')
    const secret = await mintKey(testApp, { scope: USER_SCOPE })
    expect((await testApp.app.request('/api/v1/leads', keyAuth(secret))).status).toBe(200)
  })

  it('is open to an admin whose token holds the admin scope, an agent\'s included', async () => {
    const testApp = await app()
    await signedInAdmin(testApp)
    await mintKey(testApp, { scope: `${USER_SCOPE} ${ADMIN_SCOPE}` })
    await mintKey(testApp, { client: AGENT_CLIENT, scope: ADMIN_SCOPE })
    expect(await testApp.db.select().from(apiKeys)).toHaveLength(2)
  })

  it('is open to an agent acting for a user, whose stored role is no higher than its token', async () => {
    const testApp = await app()
    expect((await principal(testApp, { scope: USER_SCOPE })).body.role).toBe('user')
    await mintKey(testApp, { client: AGENT_CLIENT, scope: USER_SCOPE })
  })
})

describe('a deactivated account never bound', () => {
  it('is refused without being bound, so the refusal changes nothing', async () => {
    const testApp = await app()
    await createFirstUser(testApp.tenant, { email: ADMIN_EMAIL, passwordHash: 'unused', name: 'Admin' })
    await testApp.db.update(users).set({ disabledAt: new Date() })
    const before = await rowOf(testApp)

    const res = await testApp.app.request('/api/v1/leads', await bearer({ email: ADMIN_EMAIL, scope: ADMIN_SCOPE }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'account_disabled' })
    expect(await rowOf(testApp)).toEqual(before)
    expect((await rowOf(testApp))?.externalSubject).toBeNull()
  })
})

describe('any agent client (PHILO_OIDC_AGENT_CLIENT_IDS=*)', () => {
  it('refuses an unlisted client when agents are listed, as before', async () => {
    const testApp = await app()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE }))
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })

  it('admits a client nobody listed, holding the audience and the user scope, as an agent for its person', async () => {
    const testApp = await wildcardApp()
    const res = await testApp.app.request('/api/v1/auth/principal', await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { role: string; actor: string; user: { id: number } }
    expect(body).toMatchObject({ role: 'user', actor: `oauth:${REGISTERED_CLIENT}`, user: { id: 1 } })
    const leads = await testApp.app.request('/api/v1/leads', await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE }))
    expect(leads.status).toBe(200)
  })

  it('still names the PWA the person, not an agent', async () => {
    const testApp = await wildcardApp()
    const res = await testApp.app.request('/api/v1/auth/principal', await bearer({ scope: USER_SCOPE }))
    expect(((await res.json()) as { actor: string }).actor).toBe('user:1')
  })

  it('refuses a token without a role scope with 403 insufficient_scope, before any account exists', async () => {
    const testApp = await wildcardApp()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ client: REGISTERED_CLIENT, scope: 'openid offline_access' }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'insufficient_scope' })
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer realm="philo", error="insufficient_scope", scope="${USER_SCOPE}"`,
    )
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })

  it('refuses a token minted for another audience', async () => {
    const testApp = await wildcardApp()
    const res = await testApp.app.request(
      '/api/v1/leads',
      await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE, audience: 'another-app' }),
    )
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })

  it('refuses a token that names no client', async () => {
    const testApp = await wildcardApp()
    const res = await testApp.app.request('/api/v1/leads', await bearer({ client: null, scope: USER_SCOPE }))
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })

  it('caps an agent at its token: a user-scope token cannot reach admin routes for an admin', async () => {
    const testApp = await wildcardApp()
    await signedInAdmin(testApp)
    const res = await testApp.app.request('/api/v1/webhooks', await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'admin_required' })
  })

  it('never demotes: only the PWA client does', async () => {
    const testApp = await wildcardApp()
    await signedInAdmin(testApp)
    expect((await principal(testApp, { client: REGISTERED_CLIENT, scope: USER_SCOPE })).body.role).toBe('user')
    expect((await rowOf(testApp))?.role).toBe('admin')

    expect((await principal(testApp, { scope: USER_SCOPE })).body.role).toBe('user')
    expect((await rowOf(testApp))?.role).toBe('user')
  })

  it("cannot mint an API key above its token's role", async () => {
    const testApp = await wildcardApp()
    await signedInAdmin(testApp)
    const res = await testApp.app.request(
      '/api/v1/api-keys',
      jsonPost({ name: 'cron' }, { authorization: `Bearer ${await token({ client: REGISTERED_CLIENT, scope: USER_SCOPE })}` }),
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'admin_required' })
    expect(await testApp.db.select().from(apiKeys)).toEqual([])

    // Holding the admin scope, the same client may.
    await mintKey(testApp, { client: REGISTERED_CLIENT, scope: ADMIN_SCOPE })
    expect(await testApp.db.select().from(apiKeys)).toHaveLength(1)
  })
})

describe('any agent client, built without the settings it needs', () => {
  it.each([
    ['no audience', { audience: undefined }],
    ['no role scopes', { roles: undefined }],
  ])('refuses every unlisted client with %s', async (_label, missing) => {
    const testApp = await createTestApp({ externalIdp: { ...idp, agentClientIds: '*', ...missing } })
    const res = await testApp.app.request('/api/v1/leads', await bearer({ client: REGISTERED_CLIENT, scope: USER_SCOPE }))
    expect(res.status).toBe(401)
    expect(await testApp.db.select().from(users)).toHaveLength(0)
  })
})

describe('people with roles from the IdP', () => {
  const adminScope = `${USER_SCOPE} ${ADMIN_SCOPE}`
  const asAdmin = async () => (await bearer({ scope: adminScope })).headers
  const asSam = () => token({ subject: 'sam-sub', email: 'sam@example.com', scope: USER_SCOPE })

  async function twoPeople(testApp: TestApp): Promise<number> {
    await signedInAdmin(testApp)
    const res = await testApp.app.request('/api/v1/auth/principal', { headers: { authorization: `Bearer ${await asSam()}` } })
    return ((await res.json()) as { user: { id: number } }).user.id
  }

  it('lists people, and says roles and invites are not Philo’s', async () => {
    const testApp = await app()
    await twoPeople(testApp)
    const res = await testApp.app.request('/api/v1/users', { headers: { authorization: `Bearer ${await asSam()}` } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { users: { email: string; status: string }[]; invites: boolean; rolesManagedByIdp: boolean }
    expect(body.users.map((person) => [person.email, person.status])).toEqual([
      ['owner@example.com', 'active'],
      ['sam@example.com', 'active'],
    ])
    expect(body).toMatchObject({ invites: false, rolesManagedByIdp: true })
  })

  it('refuses invites, role changes, reset links and passwords, and has no link dialog', async () => {
    const testApp = await app()
    const samId = await twoPeople(testApp)
    const headers = await asAdmin()
    const post = (path: string, body: unknown) => testApp.app.request(path, jsonPost(body, headers))
    expect(await (await post('/api/v1/users', { email: 'x@example.com', role: 'user' })).json()).toEqual({ error: 'managed_by_idp' })
    expect(await (await post(`/api/v1/users/${samId}/reset-link`, {})).json()).toEqual({ error: 'managed_by_idp' })
    const patched = await testApp.app.request(`/api/v1/users/${samId}`, { ...jsonPost({ role: 'admin' }, headers), method: 'PATCH' })
    expect(patched.status).toBe(409)
    expect(await patched.json()).toEqual({ error: 'role_managed_by_idp' })
    expect(await (await post('/api/v1/account/password', { currentPassword: 'x', newPassword: 'y' })).json()).toEqual({
      error: 'managed_by_idp',
    })
    expect((await testApp.app.request('/oauth/link/philo_link_x')).status).toBe(404)
  })

  it('deactivates an account: every credential goes, and its tokens are refused whatever they say', async () => {
    const testApp = await app()
    const samId = await twoPeople(testApp)
    const key = await mintKey(testApp, { subject: 'sam-sub', email: 'sam@example.com', scope: USER_SCOPE })
    await testApp.db.insert(pushSubscriptions).values({ userId: samId, endpoint: 'https://push.example.com/s', p256dh: 'p', auth: 'a' })

    const res = await testApp.app.request(`/api/v1/users/${samId}`, { ...jsonPost({ disabled: true }, await asAdmin()), method: 'PATCH' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { user: { status: string } }).user.status).toBe('disabled')

    expect(await testApp.db.select().from(apiKeys).where(eq(apiKeys.userId, samId))).toHaveLength(0)
    expect(await testApp.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, samId))).toHaveLength(0)
    expect((await testApp.app.request('/api/v1/leads', keyAuth(key))).status).toBe(401)
    const refused = await principal(testApp, { subject: 'sam-sub', email: 'sam@example.com', scope: adminScope })
    expect(refused).toEqual({ status: 403, body: { error: 'account_disabled' } })
  })
})
