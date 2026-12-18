import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { accessTokens, oauthClients } from '../src/db/schema.ts'
import {
  UNUSED_CLIENT_TTL_MS,
  deleteUnusedClients,
  getClient,
  isAllowedRedirectUri,
  registerClient,
} from '../src/oauth/clients.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import {
  createAuthorizationCode,
  grantedScope,
  issueTokens,
  redeemAuthorizationCode,
  redeemRefreshToken,
  resolveAccessToken,
  revokeToken,
  verifyPkce,
} from '../src/oauth/tokens.ts'
import { cleanupTestApps, createTestApp, setupAdmin, type TestApp } from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

describe('isAllowedRedirectUri', () => {
  it.each([
    'https://claude.example.com/callback',
    'https://example.com/cb?next=1',
    'http://localhost:8080/callback',
    'http://127.0.0.1:1/callback',
    'http://[::1]:3000/cb',
  ])('allows %s', (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true)
  })

  it.each([
    // Plain http off loopback would put a code on the wire in the clear.
    'http://example.com/callback',
    'javascript:alert(1)',
    'data:text/html,<script></script>',
    'file:///etc/passwd',
    // A scheme any installed app can claim is not a place to send a credential.
    'cursor://anysphere.cursor-mcp/oauth/callback',
    // A fragment is forbidden on a redirect URI and would be dropped anyway.
    'https://example.com/cb#fragment',
    'not a url',
  ])('refuses %s', (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false)
  })
})

describe('verifyPkce', () => {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')

  it('accepts the verifier the challenge was derived from', () => {
    expect(verifyPkce(challenge, verifier)).toBe(true)
  })

  it('refuses a different verifier', () => {
    expect(verifyPkce(challenge, randomBytes(32).toString('base64url'))).toBe(false)
  })

  it('refuses a verifier used as its own challenge', () => {
    // What `plain` would have allowed. OAuth 2.1 removed it, and so has this.
    expect(verifyPkce(verifier, verifier)).toBe(false)
  })

  it.each([
    ['too short', 'a'.repeat(42)],
    ['too long', 'a'.repeat(129)],
  ])('refuses a verifier that is %s', (_label, candidate) => {
    const derived = createHash('sha256').update(candidate).digest('base64url')
    expect(verifyPkce(derived, candidate)).toBe(false)
  })
})

async function client(testApp: TestApp, redirectUri = 'https://example.com/cb'): Promise<string> {
  const result = await registerClient(testApp.tenant, { redirect_uris: [redirectUri] })
  if (!result.ok) throw new Error(`registration failed: ${result.error}`)
  return result.value.client_id
}

describe('authorization codes', () => {
  it('is good for exactly one redemption', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const clientId = await client(testApp)
    const code = await createAuthorizationCode(testApp.tenant, {
      clientId,
      userId: 1,
      redirectUri: 'https://example.com/cb',
      codeChallenge: 'challenge',
      resource: null,
      scope: 'mcp',
      nonce: null,
    })

    expect((await redeemAuthorizationCode(testApp.tenant, code))?.clientId).toBe(clientId)
    expect(await redeemAuthorizationCode(testApp.tenant, code)).toBeUndefined()
  })

  it('refuses one that has expired, and spends it anyway', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const issued = new Date(Date.now() - 60 * 60 * 1000)
    const code = await createAuthorizationCode(
      testApp.tenant,
      {
        clientId: await client(testApp),
        userId: 1,
        redirectUri: 'https://example.com/cb',
        codeChallenge: 'challenge',
        resource: null,
        scope: 'mcp',
        nonce: null,
      },
      issued,
    )

    expect(await redeemAuthorizationCode(testApp.tenant, code)).toBeUndefined()
  })
})

describe('access tokens', () => {
  it('ignores a credential that is not one of its own', async () => {
    const testApp = await createTestApp()
    // An API key reaches this lookup too, and must not cost a query.
    expect(await resolveAccessToken(testApp.tenant, 'philo_someapikey')).toBeUndefined()
  })

  it('drops a row that has expired rather than leaving it to accumulate', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const clientId = await client(testApp)
    const token = 'philo_at_expired'
    await testApp.db
      .insert(accessTokens)
      .values({
        tokenHash: createHash('sha256').update(token).digest('hex'),
        clientId,
        userId: 1,
        resource: null,
        scope: 'mcp',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() - 1000),
      })

    expect(await resolveAccessToken(testApp.tenant, token)).toBeUndefined()
    const hash = createHash('sha256').update(token).digest('hex')
    expect((await testApp.db.select().from(accessTokens)).filter((row) => row.tokenHash === hash)).toHaveLength(0)
  })
})

/** Dynamic registrations only — the first-party row is configuration and always there. */
async function registrations(testApp: TestApp) {
  return (await testApp.db.select().from(oauthClients)).filter((row) => row.clientId !== FIRST_PARTY_CLIENT_ID)
}

describe('deleteUnusedClients', () => {
  it('never sweeps the first-party client, however old and unused', async () => {
    const testApp = await createTestApp()
    await deleteUnusedClients(testApp.tenant, new Date(Date.now() + 365 * UNUSED_CLIENT_TTL_MS))
    expect(await getClient(testApp.tenant, FIRST_PARTY_CLIENT_ID)).toBeDefined()
  })

  it('sweeps a stale registration that never finished a flow', async () => {
    const testApp = await createTestApp()
    const old = new Date(Date.now() - UNUSED_CLIENT_TTL_MS - 1000)
    await registerClient(testApp.tenant, { redirect_uris: ['https://example.com/cb'] }, old)

    await deleteUnusedClients(testApp.tenant)

    expect(await registrations(testApp)).toHaveLength(0)
  })

  it('leaves a fresh registration alone', async () => {
    const testApp = await createTestApp()
    await registerClient(testApp.tenant, { redirect_uris: ['https://example.com/cb'] })

    await deleteUnusedClients(testApp.tenant)

    expect(await registrations(testApp)).toHaveLength(1)
  })

  it('leaves an old registration that holds a token', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const old = new Date(Date.now() - UNUSED_CLIENT_TTL_MS - 1000)
    const result = await registerClient(testApp.tenant, { redirect_uris: ['https://example.com/cb'] }, old)
    if (!result.ok) throw new Error('registration failed')
    await testApp.db
      .insert(accessTokens)
      .values({
        tokenHash: 'hash',
        clientId: result.value.client_id,
        userId: 1,
        resource: null,
        scope: 'mcp',
        createdAt: old,
        expiresAt: new Date(Date.now() + 60_000),
      })

    await deleteUnusedClients(testApp.tenant)

    // A working connector must never be swept out from under the operator.
    expect(await registrations(testApp)).toHaveLength(1)
  })
})

describe('grantedScope', () => {
  it('grants operator authority to the first-party client only', () => {
    expect(grantedScope(FIRST_PARTY_CLIENT_ID, 'openid operator')).toBe('openid operator')
    expect(grantedScope(FIRST_PARTY_CLIENT_ID, undefined)).toBe('operator')
  })

  it('grants a registered client agent authority, whatever it asked for', () => {
    expect(grantedScope('some-uuid', 'openid operator')).toBe('openid mcp')
    expect(grantedScope('some-uuid', 'operator')).toBe('mcp')
  })
})

describe('revokeToken', () => {
  it('revokes a refresh token held by the client presenting it', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const clientId = await client(testApp)
    const { refreshToken } = await issueTokens(testApp.tenant, { clientId, userId: 1, resource: null, scope: 'mcp' })

    await revokeToken(testApp.tenant, refreshToken, 'someone-else')
    expect(await redeemRefreshToken(testApp.tenant, refreshToken, clientId)).toBeDefined()
  })

  it('cuts an access token off at once', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const clientId = await client(testApp)
    const { accessToken } = await issueTokens(testApp.tenant, { clientId, userId: 1, resource: null, scope: 'mcp' })

    await revokeToken(testApp.tenant, accessToken, clientId)
    expect(await resolveAccessToken(testApp.tenant, accessToken)).toBeUndefined()
  })
})
