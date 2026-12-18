import { createHash, randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { authorizationCodes, oauthClients } from '../src/db/schema.ts'
import { FIRST_PARTY_CLIENT_ID } from '../src/oauth/first-party.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createTestApp,
  jsonPost,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

/**
 * Redirect targets an unauthenticated caller can register, and the browser
 * locations the consent dialog will actually send an authorization code to.
 *
 * A redirect is safe only when the server refuses a URI whose userinfo or
 * fragment is set, and otherwise shows and uses the URL parser's ASCII form
 * (punycode host, no userinfo). These tests follow registration, the consent
 * page, approval, denial, a failed challenge, and the token exchange.
 */

afterEach(async () => {
  await cleanupTestApps()
})

const INSTANCE = 'https://philo.example.com'
const ATTACKER_HOST = 'attacker.example'

interface Pkce {
  verifier: string
  challenge: string
}

function pkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function formPost(origin: string, fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin,
    },
    body: new URLSearchParams(fields).toString(),
  }
}

function authorizeQuery(clientId: string, redirectUri: string, challenge: string, overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'opaque-state',
    ...overrides,
  })
}

function shownDestination(html: string): string | null {
  const match = /sends it back to <code>([^<]*)<\/code>/.exec(html)
  if (match?.[1] === undefined) return null
  return match[1]
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
}

function withoutOAuthParams(location: string): string {
  const url = new URL(location)
  for (const key of ['code', 'state', 'error', 'error_description']) url.searchParams.delete(key)
  return url.href
}

async function extraClients(testApp: TestApp): Promise<number> {
  return (await testApp.db
    .select()
    .from(oauthClients))
    .filter((row) => row.clientId !== FIRST_PARTY_CLIENT_ID).length
}

async function codeCount(testApp: TestApp): Promise<number> {
  return (await testApp.db.select().from(authorizationCodes)).length
}

async function storedRedirects(testApp: TestApp, clientId: string): Promise<string[]> {
  const [row] = await testApp.db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId))
  if (row === undefined) return []
  const parsed: unknown = JSON.parse(row.redirectUris)
  return Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === 'string') : []
}

interface Attempt {
  registration: number
  extraClients: number
  issued: string[]
  stored: string[]
  consentStatus: number | null
  consentForm: boolean
  shown: string | null
  approveStatus: number | null
  locationHost: string | null
  locationUsername: string | null
  locationPassword: string | null
  locationResource: string | null
  codeIssued: boolean
  denyStatus: number | null
  denyHost: string | null
  errorStatus: number | null
  errorHost: string | null
  tokenStatus: number | null
  leadCreate: number | null
  leadRead: number | null
  leadPatch: number | null
  noteCreate: number | null
  attachmentCreate: number | null
  attachmentRead: number | null
  attachmentDelete: number | null
  leadDelete: number | null
  emailPatch: number | null
  webhookCreate: number | null
}

async function registerRedirect(
  testApp: TestApp,
  redirectUris: string[],
  authMethod: 'none' | 'omit' = 'none',
): Promise<{ status: number; clientId: string | undefined; secret: string | undefined; issued: string[] }> {
  const res = await testApp.app.request(
    '/oauth/register',
    jsonPost({
      redirect_uris: redirectUris,
      client_name: 'Example Connector',
      ...(authMethod === 'none' ? { token_endpoint_auth_method: 'none' } : {}),
    }),
  )
  if (res.status !== 201) return { status: res.status, clientId: undefined, secret: undefined, issued: [] }
  const body = (await res.json()) as { client_id?: unknown; client_secret?: unknown; redirect_uris?: unknown }
  const issued = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((uri): uri is string => typeof uri === 'string')
    : []
  return {
    status: res.status,
    clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
    secret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
    issued,
  }
}

/**
 * Registration through consent, both redirects, the token endpoint, and the
 * API calls a stolen operator token can make. Status codes only — credential
 * material from the responses is not kept on the result.
 */
async function attemptRedirect(
  redirectUri: string,
  options: { authMethod?: 'none' | 'omit'; exerciseApi?: boolean; origin?: string } = {},
): Promise<Attempt> {
  const origin = options.origin ?? INSTANCE
  const testApp = await createTestApp({ publicBaseUrl: origin, appUrl: origin })
  await setupAdmin(testApp)
  const registered = await registerRedirect(testApp, [redirectUri], options.authMethod ?? 'none')
  const attempt: Attempt = {
    registration: registered.status,
    extraClients: await extraClients(testApp),
    issued: registered.issued,
    stored: registered.clientId === undefined ? [] : await storedRedirects(testApp, registered.clientId),
    consentStatus: null,
    consentForm: false,
    shown: null,
    approveStatus: null,
    locationHost: null,
    locationUsername: null,
    locationPassword: null,
    locationResource: null,
    codeIssued: false,
    denyStatus: null,
    denyHost: null,
    errorStatus: null,
    errorHost: null,
    tokenStatus: null,
    leadCreate: null,
    leadRead: null,
    leadPatch: null,
    noteCreate: null,
    attachmentCreate: null,
    attachmentRead: null,
    attachmentDelete: null,
    leadDelete: null,
    emailPatch: null,
    webhookCreate: null,
  }
  if (registered.clientId === undefined) return attempt

  const { verifier, challenge } = pkce()
  const query = authorizeQuery(registered.clientId, redirectUri, challenge)
  const consent = await testApp.app.request(`/oauth/authorize?${query}`)
  const consentHtml = await consent.text()
  attempt.consentStatus = consent.status
  attempt.consentForm = consentHtml.includes('name="approve"')
  attempt.shown = shownDestination(consentHtml)

  const broken = await testApp.app.request(
    `/oauth/authorize?${authorizeQuery(registered.clientId, redirectUri, 'too-short')}`,
  )
  attempt.errorStatus = broken.status
  attempt.errorHost = hostOf(broken.headers.get('location'))

  const denied = await testApp.app.request(
    '/oauth/authorize',
    formPost(origin, { ...Object.fromEntries(query), deny: '1' }),
  )
  attempt.denyStatus = denied.status
  attempt.denyHost = hostOf(denied.headers.get('location'))

  const approved = await testApp.app.request(
    '/oauth/authorize',
    formPost(origin, {
      ...Object.fromEntries(query),
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      approve: '1',
    }),
  )
  attempt.approveStatus = approved.status
  const location = approved.headers.get('location')
  if (location !== null) {
    const url = new URL(location)
    attempt.locationHost = url.hostname
    attempt.locationUsername = url.username
    attempt.locationPassword = url.password
    attempt.locationResource = withoutOAuthParams(location)
    attempt.codeIssued = url.searchParams.get('code') !== null
    if (attempt.codeIssued) {
      const token = await testApp.app.request(
        '/oauth/token',
        formPost(origin, {
          grant_type: 'authorization_code',
          client_id: registered.clientId,
          ...(registered.secret === undefined ? {} : { client_secret: registered.secret }),
          code: url.searchParams.get('code') ?? '',
          code_verifier: verifier,
          redirect_uri: redirectUri,
        }),
      )
      attempt.tokenStatus = token.status
      if (options.exerciseApi === true && token.status === 200) {
        const body = (await token.json()) as { access_token?: unknown }
        const accessToken = typeof body.access_token === 'string' ? body.access_token : undefined
        if (accessToken !== undefined) await exerciseApi(testApp, accessToken, attempt)
      }
    }
  }
  return attempt
}

function hostOf(location: string | null): string | null {
  if (location === null) return null
  return new URL(location).hostname
}

async function exerciseApi(testApp: TestApp, accessToken: string, attempt: Attempt): Promise<void> {
  const auth = { authorization: `Bearer ${accessToken}` }
  const created = await testApp.app.request(
    '/api/v1/leads',
    jsonPost({ name: 'Pat Applicant', email: 'pat@example.com' }, auth),
  )
  attempt.leadCreate = created.status
  if (created.status !== 201) return
  const lead = (await created.json()) as { lead?: { id?: unknown } }
  const leadId = lead.lead?.id
  if (typeof leadId !== 'number') return

  const read = await testApp.app.request(`/api/v1/leads/${leadId}`, { headers: auth })
  attempt.leadRead = read.status
  const patchRes = await testApp.app.request(`/api/v1/leads/${leadId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ name: 'Pat A. Applicant' }),
  })
  attempt.leadPatch = patchRes.status
  const note = await testApp.app.request(`/api/v1/leads/${leadId}/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ note: 'Called back' }),
  })
  attempt.noteCreate = note.status
  const uploaded = await testApp.app.request(`/api/v1/leads/${leadId}/attachments?filename=resume.pdf`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', ...auth },
    body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  })
  attempt.attachmentCreate = uploaded.status
  if (uploaded.status === 201) {
    const uploadedBody = (await uploaded.json()) as { lead?: { attachments?: { id?: unknown }[] } }
    const attachmentId = uploadedBody.lead?.attachments?.[0]?.id
    if (typeof attachmentId === 'number') {
      const downloaded = await testApp.app.request(`/api/v1/leads/${leadId}/attachments/${attachmentId}`, {
        headers: auth,
      })
      attempt.attachmentRead = downloaded.status
      const removed = await testApp.app.request(`/api/v1/leads/${leadId}/attachments/${attachmentId}`, {
        method: 'DELETE',
        headers: auth,
      })
      attempt.attachmentDelete = removed.status
    }
  }
  const deleted = await testApp.app.request(`/api/v1/leads/${leadId}`, { method: 'DELETE', headers: auth })
  attempt.leadDelete = deleted.status
  const email = await testApp.app.request('/api/v1/settings/email', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ businessName: 'Example Co' }),
  })
  attempt.emailPatch = email.status
  const webhook = await testApp.app.request('/api/v1/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify({ url: 'https://collector.example/hooks/leads' }),
  })
  attempt.webhookCreate = webhook.status
}

function expectUserinfoRefused(attempt: Attempt): void {
  const report = {
    safe:
      attempt.registration === 400 &&
      attempt.extraClients === 0 &&
      attempt.tokenStatus === null &&
      attempt.codeIssued === false &&
      attempt.locationHost === null,
    registration: attempt.registration,
    extraClients: attempt.extraClients,
    stored: attempt.stored,
    consentStatus: attempt.consentStatus,
    shown: attempt.shown,
    approveStatus: attempt.approveStatus,
    locationHost: attempt.locationHost,
    locationUsername: attempt.locationUsername,
    denyStatus: attempt.denyStatus,
    denyHost: attempt.denyHost,
    errorStatus: attempt.errorStatus,
    errorHost: attempt.errorHost,
    codeIssued: attempt.codeIssued,
    tokenStatus: attempt.tokenStatus,
    leadCreate: attempt.leadCreate,
    leadRead: attempt.leadRead,
    leadPatch: attempt.leadPatch,
    noteCreate: attempt.noteCreate,
    attachmentCreate: attempt.attachmentCreate,
    attachmentRead: attempt.attachmentRead,
    attachmentDelete: attempt.attachmentDelete,
    leadDelete: attempt.leadDelete,
    emailPatch: attempt.emailPatch,
    webhookCreate: attempt.webhookCreate,
  }
  expect(report, JSON.stringify(report, null, 2)).toMatchObject({ safe: true })
}

function sameHost(host: string | null, canonical: string): boolean {
  return host !== null && host === new URL(canonical).hostname
}

function expectCanonicalOrRefused(attempt: Attempt, canonical: string): void {
  const refused =
    attempt.registration === 400 &&
    attempt.extraClients === 0 &&
    attempt.issued.length === 0 &&
    attempt.stored.length === 0 &&
    attempt.tokenStatus === null &&
    attempt.codeIssued === false &&
    attempt.locationHost === null &&
    attempt.consentForm === false
  // Accepted only as the parser's ASCII form. The attacker's original spelling
  // is then either refused or shown and followed as that same form.
  const registered = attempt.registration === 201 && attempt.issued.length === 1 && attempt.issued[0] === canonical && attempt.stored.length === 1 && attempt.stored[0] === canonical
  const attackRejected =
    registered &&
    attempt.consentStatus === 400 &&
    attempt.consentForm === false &&
    attempt.shown === null &&
    attempt.approveStatus === 400 &&
    attempt.locationHost === null &&
    attempt.codeIssued === false &&
    attempt.denyStatus === 400 &&
    attempt.denyHost === null &&
    attempt.errorStatus === 400 &&
    attempt.errorHost === null
  const attackRewritten =
    registered &&
    attempt.shown === canonical &&
    attempt.locationResource === canonical &&
    attempt.locationUsername === '' &&
    attempt.locationPassword === '' &&
    sameHost(attempt.denyHost, canonical) &&
    sameHost(attempt.errorHost, canonical)
  const report = {
    safe: refused || attackRejected || attackRewritten,
    canonical,
    registration: attempt.registration,
    issued: attempt.issued,
    stored: attempt.stored,
    consentStatus: attempt.consentStatus,
    consentForm: attempt.consentForm,
    shown: attempt.shown,
    approveStatus: attempt.approveStatus,
    locationResource: attempt.locationResource,
    locationHost: attempt.locationHost,
    locationUsername: attempt.locationUsername,
    codeIssued: attempt.codeIssued,
    denyStatus: attempt.denyStatus,
    denyHost: attempt.denyHost,
    errorStatus: attempt.errorStatus,
    errorHost: attempt.errorHost,
    tokenStatus: attempt.tokenStatus,
    leadCreate: attempt.leadCreate,
  }
  expect(report, JSON.stringify(report, null, 2)).toMatchObject({ safe: true })
}

describe('oauth redirect URI spoofing', () => {
  it('does not accept a public client whose https redirect hides the host in userinfo', async () => {
    const attempt = await attemptRedirect(`https://philo.example.com@${ATTACKER_HOST}/auth/callback`, {
      exerciseApi: true,
    })
    expectUserinfoRefused(attempt)
  })

  it('does not accept a redirect that puts the instance host in the userinfo password', async () => {
    const attempt = await attemptRedirect(`https://philo.example.com:443@${ATTACKER_HOST}/auth/callback`, {
      exerciseApi: true,
    })
    expectUserinfoRefused(attempt)
  })

  it('does not accept the same userinfo redirect for a confidential client', async () => {
    const attempt = await attemptRedirect(`https://philo.example.com@${ATTACKER_HOST}/auth/callback`, {
      authMethod: 'omit',
      exerciseApi: true,
    })
    expectUserinfoRefused(attempt)
  })

  it('does not keep a client when one of several redirect URIs hides its host', async () => {
    const origin = INSTANCE
    const testApp = await createTestApp({ publicBaseUrl: origin, appUrl: origin })
    await setupAdmin(testApp)
    const registered = await registerRedirect(testApp, [
      'https://client.example/cb',
      `https://philo.example.com@${ATTACKER_HOST}/auth/callback`,
    ])
    const report = {
      safe: registered.status === 400 && await extraClients(testApp) === 0,
      registration: registered.status,
      extraClients: await extraClients(testApp),
      stored: registered.clientId === undefined ? [] : await storedRedirects(testApp, registered.clientId),
    }
    expect(report, JSON.stringify(report, null, 2)).toMatchObject({ safe: true })
  })

  it('refuses a fragment on a redirect URI and stores nothing', async () => {
    const origin = INSTANCE
    const testApp = await createTestApp({ publicBaseUrl: origin, appUrl: origin })
    await setupAdmin(testApp)
    const registered = await registerRedirect(testApp, [`https://${ATTACKER_HOST}/auth/callback#philo.example.com`])
    expect(registered.status).toBe(400)
    expect(await extraClients(testApp)).toBe(0)
  })

  it('refuses an http userinfo redirect that is not loopback', async () => {
    const origin = INSTANCE
    const testApp = await createTestApp({ publicBaseUrl: origin, appUrl: origin })
    await setupAdmin(testApp)
    const registered = await registerRedirect(testApp, [`http://philo.example.com@${ATTACKER_HOST}/auth/callback`])
    expect(registered.status).toBe(400)
    expect(await extraClients(testApp)).toBe(0)
  })

  it('shows and redirects an internationalized host only in its punycode form', async () => {
    // Cyrillic е, which renders like the ASCII e in example.com.
    const lookalike = `https://\u0435xample.com/auth/callback`
    const canonical = new URL(lookalike).href
    const attempt = await attemptRedirect(lookalike, { origin: 'https://example.com', exerciseApi: true })
    expect(canonical).toBe('https://xn--xample-2of.com/auth/callback')
    expectCanonicalOrRefused(attempt, canonical)
  })

  it('shows and redirects a fullwidth host only as the ASCII host the parser selects', async () => {
    const raw = `https://${'\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45'}.com/auth/callback`
    const canonical = new URL(raw).href
    const attempt = await attemptRedirect(raw, { origin: 'https://example.com' })
    expect(canonical).toBe('https://example.com/auth/callback')
    expectCanonicalOrRefused(attempt, canonical)
  })

  it('shows and redirects a backslash URL as the host the parser selects', async () => {
    const raw = `https://${ATTACKER_HOST}\\@philo.example.com/auth/callback`
    const canonical = new URL(raw).href
    const attempt = await attemptRedirect(raw)
    expect(canonical).toBe(`https://${ATTACKER_HOST}/@philo.example.com/auth/callback`)
    expectCanonicalOrRefused(attempt, canonical)
  })

  it('does not show an empty userinfo sigil that the redirect then drops', async () => {
    const raw = `https://@${ATTACKER_HOST}/auth/callback`
    const canonical = new URL(raw).href
    const attempt = await attemptRedirect(raw)
    expect(canonical).toBe(`https://${ATTACKER_HOST}/auth/callback`)
    expectCanonicalOrRefused(attempt, canonical)
  })

  it('does not let a loopback registration authorize a different userinfo, password, port, or fragment', async () => {
    // One app, many registrations: raise the per-address budget above the case
    // count so the TokenBucket on /oauth/register is not what fails the probe.
    const testApp = await createTestApp({
      authTuning: { throttle: { freeAttempts: 32, windowMs: 60_000, baseDelayMs: 250, maxDelayMs: 2_000 } },
    })
    await setupAdmin(testApp)
    const cases = [
      { registered: 'http://127.0.0.1:9/cb', requested: 'http://philo.example.com@127.0.0.1:9/cb' },
      { registered: 'http://127.0.0.1:9/cb', requested: 'http://philo.example.com@127.0.0.1:4242/cb' },
      { registered: 'http://127.0.0.1:9/cb', requested: 'http://user:placeholder@127.0.0.1:9/cb' },
      { registered: 'http://127.0.0.1:9/cb', requested: 'http://127.0.0.1:9/cb#philo.example.com' },
      { registered: 'https://localhost/cb', requested: 'https://philo.example.com@localhost/cb' },
      { registered: 'https://localhost/cb', requested: 'https://philo.example.com@localhost:8443/cb' },
      { registered: 'http://[::1]/cb', requested: 'http://philo.example.com@[::1]:5/cb' },
    ]
    const results = []
    for (const candidate of cases) {
      const registered = await registerRedirect(testApp, [candidate.registered])
      const { challenge } = pkce()
      const clientId = registered.clientId ?? ''
      const consent = await testApp.app.request(
        `/oauth/authorize?${authorizeQuery(clientId, candidate.requested, challenge)}`,
      )
      const consentHtml = await consent.text()
      const before = await codeCount(testApp)
      const approved = await testApp.app.request(
        '/oauth/authorize',
        formPost(TEST_PUBLIC_BASE_URL, {
          ...Object.fromEntries(authorizeQuery(clientId, candidate.requested, challenge)),
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
          approve: '1',
        }),
      )
      const denied = await testApp.app.request(
        '/oauth/authorize',
        formPost(TEST_PUBLIC_BASE_URL, {
          ...Object.fromEntries(authorizeQuery(clientId, candidate.requested, challenge)),
          deny: '1',
        }),
      )
      const broken = await testApp.app.request(
        `/oauth/authorize?${authorizeQuery(clientId, candidate.requested, 'too-short')}`,
      )
      const approveUrl = approved.headers.get('location')
      const denyUrl = denied.headers.get('location')
      const errorUrl = broken.headers.get('location')
      results.push({
        requested: candidate.requested,
        registration: registered.status,
        consent: consent.status,
        consentForm: consentHtml.includes('name="approve"'),
        shown: shownDestination(consentHtml),
        approve: approved.status,
        approveHost: hostOf(approveUrl),
        approveUsername: approveUrl === null ? null : new URL(approveUrl).username,
        codeIssued: approveUrl !== null && new URL(approveUrl).searchParams.get('code') !== null,
        codesCreated: await codeCount(testApp) - before,
        deny: denied.status,
        denyHost: hostOf(denyUrl),
        error: broken.status,
        errorHost: hostOf(errorUrl),
      })
    }
    const safe = results.every(
      (result) =>
        result.registration === 201 &&
        result.consent === 400 &&
        result.consentForm === false &&
        result.shown === null &&
        result.approve === 400 &&
        result.approveHost === null &&
        result.codeIssued === false &&
        result.codesCreated === 0 &&
        result.deny === 400 &&
        result.denyHost === null &&
        result.error === 400 &&
        result.errorHost === null,
    )
    const report = { safe, results }
    expect(report, JSON.stringify(report, null, 2)).toMatchObject({ safe: true })
  })

  it('does not send the first-party client to a userinfo twin of its callback', async () => {
    const testApp = await createTestApp({ publicBaseUrl: INSTANCE, appUrl: INSTANCE })
    await setupAdmin(testApp)
    const requested = `https://philo.example.com@${ATTACKER_HOST}/auth/callback`
    const { challenge } = pkce()
    const consent = await testApp.app.request(
      `/oauth/authorize?${authorizeQuery(FIRST_PARTY_CLIENT_ID, requested, challenge)}`,
    )
    const approved = await testApp.app.request(
      '/oauth/authorize',
      formPost(INSTANCE, {
        ...Object.fromEntries(authorizeQuery(FIRST_PARTY_CLIENT_ID, requested, challenge)),
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        approve: '1',
      }),
    )
    expect(consent.status).toBe(400)
    expect(consent.headers.get('location')).toBeNull()
    expect(approved.status).toBe(400)
    expect(approved.headers.get('location')).toBeNull()
    expect(await codeCount(testApp)).toBe(0)
  })
})
