import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { MIN_PASSWORD_LENGTH } from '../src/auth/password.ts'
import { FIRST_PARTY_CLIENT_ID, firstPartyRedirectUri } from '../src/oauth/first-party.ts'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_APP_URL,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createPerson,
  createTestApp,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

/**
 * Framing policy for the built-in sign-in HTML. These fail while those
 * responses carry only a cache header: another origin can frame the dialog,
 * the form still posts as this origin, and approval redirects an authorization
 * code to a redirect the caller registered.
 *
 * `/api/email-preview` is not one of these pages. It sets its own
 * `frame-ancestors` so the app can frame it.
 *
 * The aborted-request refusal in `POST /oauth/authorize` returns the same
 * consent HTML as the rejected-password case below, and is not driven here.
 */

afterEach(async () => {
  await cleanupTestApps()
})

const ATTACKER_REDIRECT = 'https://attacker.example/callback'

interface RegisteredClient {
  client_id: string
}

interface TokenResponse {
  access_token: string
  refresh_token: string
  token_type: string
  scope: string
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/**
 * Headers the browser attaches when the sign-in document posts its own form.
 * A frame does not change them: the document's origin is this server, so
 * `Origin` is this server and `Sec-Fetch-Site` is `same-origin`.
 */
function formPost(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: TEST_PUBLIC_BASE_URL,
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  }
}

function frameAncestors(policy: string | null): string | undefined {
  if (policy === null) return undefined
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter((token) => token !== '')
    if (tokens[0] === 'frame-ancestors') return tokens.slice(1).join(' ')
  }
  return undefined
}

/** Both headers, on the response. A meta tag in the HTML does not count. */
function expectUnframeable(res: Response, label: string): void {
  expect(frameAncestors(res.headers.get('content-security-policy')), `${label} frame-ancestors`).toBe("'none'")
  expect(res.headers.get('x-frame-options'), `${label} X-Frame-Options`).toMatch(/^DENY$/i)
}

async function register(testApp: TestApp, redirectUri = ATTACKER_REDIRECT): Promise<RegisteredClient> {
  const res = await testApp.app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: 'Example Connector',
      token_endpoint_auth_method: 'none',
    }),
  })
  expect(res.status).toBe(201)
  const client = (await res.json()) as RegisteredClient
  expect(typeof client.client_id).toBe('string')
  return client
}

function authorizeFields(client: RegisteredClient, challenge: string): Record<string, string> {
  return {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: ATTACKER_REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'framed',
    resource: TEST_PUBLIC_BASE_URL,
    scope: 'mcp',
  }
}

function firstPartyFields(challenge: string): Record<string, string> {
  return {
    response_type: 'code',
    client_id: FIRST_PARTY_CLIENT_ID,
    redirect_uri: firstPartyRedirectUri(TEST_APP_URL),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'signin',
    scope: 'openid operator',
  }
}

function authed(token: string, method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

interface Page {
  label: string
  status: number
  res: Response
}

function framingGaps(pages: readonly Page[]): string[] {
  return pages.flatMap(({ label, status, res }) => {
    const gaps: string[] = []
    const type = res.headers.get('content-type')
    if (res.status !== status) gaps.push(`${label}: status ${res.status}, expected ${status}`)
    if (!type?.includes('text/html')) gaps.push(`${label}: content-type ${type ?? 'absent'}`)
    const ancestors = frameAncestors(res.headers.get('content-security-policy'))
    const frameOptions = res.headers.get('x-frame-options')
    if (ancestors !== "'none'" || !/^DENY$/i.test(frameOptions ?? '')) {
      gaps.push(
        `${label}: frame-ancestors ${ancestors ?? 'absent'}, x-frame-options ${frameOptions ?? 'absent'}`,
      )
    }
    return gaps
  })
}

describe('a framed approval hands the caller the operator’s tokens', () => {
  it('redirects a code to the registered https callback, and the dialog must refuse framing', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const client = await register(testApp)
    const { verifier, challenge } = pkce()
    const fields = authorizeFields(client, challenge)

    const page = await testApp.app.request(`/oauth/authorize?${new URLSearchParams(fields)}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    const html = await page.text()
    // The warning and the password form are separate blocks, so a frame can
    // show the fields and hide where the code will be sent.
    expect(html).toContain(ATTACKER_REDIRECT)
    expect(html).toContain('name="password"')
    expect(html).toContain('name="approve"')

    const foreign = await testApp.app.request(
      '/oauth/authorize',
      formPost(
        { ...fields, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, approve: '1' },
        { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' },
      ),
    )
    expect(foreign.status).toBe(403)

    const approved = await testApp.app.request(
      '/oauth/authorize',
      formPost({ ...fields, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, approve: '1' }),
    )
    expect(approved.status).toBe(302)
    const location = new URL(approved.headers.get('location') ?? '')
    expect(`${location.origin}${location.pathname}`).toBe(ATTACKER_REDIRECT)
    const code = location.searchParams.get('code')
    expect(code).toEqual(expect.any(String))
    expect(location.searchParams.get('state')).toBe('framed')

    const exchanged = await testApp.app.request(
      '/oauth/token',
      formPost({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: code ?? '',
        code_verifier: verifier,
        redirect_uri: ATTACKER_REDIRECT,
        resource: TEST_PUBLIC_BASE_URL,
      }),
    )
    expect(exchanged.status).toBe(200)
    const tokens = (await exchanged.json()) as TokenResponse
    expect(tokens.token_type).toBe('Bearer')
    expect(tokens.scope).toBe('mcp')
    expect(tokens.refresh_token).toEqual(expect.any(String))

    const created = await testApp.app.request(
      '/api/v1/leads',
      authed(tokens.access_token, 'POST', { name: 'Pat Applicant', email: 'pat@example.com' }),
    )
    expect(created.status).toBe(201)
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    const renamed = await testApp.app.request(
      `/api/v1/leads/${leadId}`,
      authed(tokens.access_token, 'PATCH', { name: 'Renamed Applicant' }),
    )
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as { lead: { name: string } }).lead.name).toBe('Renamed Applicant')

    const colleague = await createPerson(testApp, { email: 'colleague@example.com', role: 'user' })
    const promoted = await testApp.app.request(
      `/api/v1/users/${colleague}`,
      authed(tokens.access_token, 'PATCH', { role: 'admin' }),
    )
    expect(promoted.status).toBe(200)

    const template = await testApp.app.request(
      '/api/v1/settings/email/templates/new_lead_ack',
      authed(tokens.access_token, 'PATCH', { subject: 'Hello {{lead.name}}' }),
    )
    expect(template.status).toBe(200)

    const webhook = await testApp.app.request(
      '/api/v1/webhooks',
      authed(tokens.access_token, 'POST', {
        url: 'https://hooks.example.com/philo',
        events: ['lead.created'],
      }),
    )
    expect(webhook.status).toBe(201)

    expectUnframeable(page, 'GET /oauth/authorize consent')
  })
})

describe('every built-in sign-in HTML response refuses framing', () => {
  it('covers authorization, consent errors, and invite or reset pages', async () => {
    const testApp = await createTestApp()
    const authorization = await setupAdmin(testApp)
    const client = await register(testApp)
    const { challenge } = pkce()
    const fields = authorizeFields(client, challenge)
    const longEnough = 'x'.repeat(MIN_PASSWORD_LENGTH)
    const tooShort = 'x'.repeat(MIN_PASSWORD_LENGTH - 1)

    const invited = await testApp.app.request('/api/v1/users', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sam@example.com', role: 'user' }),
    })
    expect(invited.status).toBe(201)
    const invite = (await invited.json()) as { user: { id: number }; inviteUrl: string }
    const invitePath = new URL(invite.inviteUrl).pathname

    // A reset link is for someone else. Issuing one for the caller is refused.
    const reset = await testApp.app.request(`/api/v1/users/${invite.user.id}/reset-link`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(reset.status).toBe(200)
    const resetPath = new URL(((await reset.json()) as { resetUrl: string }).resetUrl).pathname

    const busy = await createTestApp({ authTuning: { maxConcurrentHashes: 0 } })
    const busyAuthorization = await setupAdmin(busy)
    const busyFields = authorizeFields(await register(busy), challenge)
    const busyInvited = await busy.app.request('/api/v1/users', {
      method: 'POST',
      headers: { authorization: busyAuthorization, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'busy@example.com', role: 'user' }),
    })
    expect(busyInvited.status).toBe(201)
    const busyInvitePath = new URL(((await busyInvited.json()) as { inviteUrl: string }).inviteUrl).pathname

    const pages: Page[] = [
      {
        label: 'GET /oauth/authorize consent',
        status: 200,
        res: await testApp.app.request(`/oauth/authorize?${new URLSearchParams(fields)}`),
      },
      {
        label: 'GET /oauth/authorize sign-in',
        status: 200,
        res: await testApp.app.request(`/oauth/authorize?${new URLSearchParams(firstPartyFields(challenge))}`),
      },
      {
        label: 'GET /oauth/authorize unknown client',
        status: 400,
        res: await testApp.app.request('/oauth/authorize?response_type=code&client_id=not-a-client'),
      },
      {
        label: 'GET /oauth/authorize unregistered redirect',
        status: 400,
        res: await testApp.app.request(
          `/oauth/authorize?${new URLSearchParams({ ...fields, redirect_uri: 'https://attacker.example/elsewhere' })}`,
        ),
      },
      {
        label: 'POST /oauth/authorize unknown client',
        status: 400,
        res: await testApp.app.request(
          '/oauth/authorize',
          formPost({ ...fields, client_id: 'not-a-client', email: ADMIN_EMAIL, password: longEnough, approve: '1' }),
        ),
      },
      {
        label: 'POST /oauth/authorize rejected password',
        status: 401,
        res: await testApp.app.request(
          '/oauth/authorize',
          formPost({ ...fields, email: ADMIN_EMAIL, password: longEnough, approve: '1' }),
        ),
      },
      {
        label: 'POST /oauth/authorize setup after an account exists',
        status: 409,
        res: await testApp.app.request(
          '/oauth/authorize',
          formPost({
            ...firstPartyFields(challenge),
            setup: '1',
            email: 'new@example.com',
            password: longEnough,
            approve: '1',
          }),
        ),
      },
      {
        label: 'POST /oauth/authorize while password hashing is busy',
        status: 429,
        res: await busy.app.request(
          '/oauth/authorize',
          formPost({ ...busyFields, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, approve: '1' }),
        ),
      },
      { label: 'GET invite link', status: 200, res: await testApp.app.request(invitePath) },
      {
        label: 'POST invite link with a short password',
        status: 400,
        res: await testApp.app.request(invitePath, formPost({ password: tooShort })),
      },
      { label: 'GET reset link', status: 200, res: await testApp.app.request(resetPath) },
      {
        label: 'POST reset link with a short password',
        status: 400,
        res: await testApp.app.request(resetPath, formPost({ password: tooShort })),
      },
      {
        label: 'POST invite link while password hashing is busy',
        status: 429,
        res: await busy.app.request(busyInvitePath, formPost({ password: longEnough })),
      },
      {
        label: 'GET unknown link',
        status: 410,
        res: await testApp.app.request('/oauth/link/not-a-real-link'),
      },
      {
        label: 'POST unknown link',
        status: 410,
        res: await testApp.app.request('/oauth/link/not-a-real-link', formPost({ password: longEnough })),
      },
      {
        label: 'POST link with a body over the limit',
        status: 400,
        res: await testApp.app.request('/oauth/link/not-a-real-link', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            origin: TEST_PUBLIC_BASE_URL,
          },
          body: `password=${longEnough}&pad=${'a'.repeat(20_000)}`,
        }),
      },
    ]

    expect(framingGaps(pages)).toEqual([])
  })

  it('covers the first-boot setup dialog, including its error pages', async () => {
    const fresh = await createTestApp()
    const fields = firstPartyFields(pkce().challenge)
    const page = await fresh.app.request(`/oauth/authorize?${new URLSearchParams(fields)}`)
    const invalid = await fresh.app.request(
      '/oauth/authorize',
      formPost({
        ...fields,
        setup: '1',
        email: 'new@example.com',
        password: 'x'.repeat(MIN_PASSWORD_LENGTH - 1),
        approve: '1',
      }),
    )
    const busy = await createTestApp({ authTuning: { maxConcurrentHashes: 0 } })
    const waiting = await busy.app.request(
      '/oauth/authorize',
      formPost({
        ...firstPartyFields(pkce().challenge),
        setup: '1',
        email: 'new@example.com',
        password: 'x'.repeat(MIN_PASSWORD_LENGTH),
        approve: '1',
      }),
    )

    expect(await page.text()).toContain('Set up Philo')
    expect(framingGaps([
      { label: 'GET /oauth/authorize setup', status: 200, res: page },
      { label: 'POST /oauth/authorize setup with a short password', status: 400, res: invalid },
      { label: 'POST /oauth/authorize setup while password hashing is busy', status: 429, res: waiting },
    ])).toEqual([])
  })
})
