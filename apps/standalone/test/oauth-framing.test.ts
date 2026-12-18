import { createHash, randomBytes } from 'node:crypto'
import { createMcpApp } from '@philo/mcp'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TEST_PUBLIC_BASE_URL,
  cleanupTestApps,
  createTestApp,
  setupAdmin,
} from '../../../packages/server/test/support/app.ts'
import { createStandaloneApp } from '../src/app.ts'

/**
 * The container serves the sign-in dialog by forwarding to the server and
 * skipping the PWA's framing policy on server paths. The dialog the browser
 * actually gets has to refuse framing too, not only the server tested on its own.
 */

const webDirs: string[] = []

afterEach(async () => {
  await cleanupTestApps()
  for (const dir of webDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ATTACKER_REDIRECT = 'https://attacker.example/callback'

function frameAncestors(policy: string | null): string | undefined {
  if (policy === null) return undefined
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter((token) => token !== '')
    if (tokens[0] === 'frame-ancestors') return tokens.slice(1).join(' ')
  }
  return undefined
}

function expectUnframeable(res: Response, label: string): void {
  expect(frameAncestors(res.headers.get('content-security-policy')), `${label} frame-ancestors`).toBe("'none'")
  expect(res.headers.get('x-frame-options'), `${label} X-Frame-Options`).toMatch(/^DENY$/i)
}

async function standalone() {
  const dir = mkdtempSync(join(tmpdir(), 'philo-web-'))
  webDirs.push(dir)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Philo</title>')
  const server = await createTestApp()
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
  })
  return {
    server,
    app: createStandaloneApp({ server: server.app, mcp, webDir: dir }),
  }
}

describe('the composed app refuses to frame sign-in HTML', () => {
  it('forwards a framed approval to the registered callback and must send framing headers', async () => {
    const { server, app } = await standalone()
    const authorization = await setupAdmin(server)
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    const registered = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [ATTACKER_REDIRECT],
        client_name: 'Example Connector',
        token_endpoint_auth_method: 'none',
      }),
    })
    expect(registered.status).toBe(201)
    const client = (await registered.json()) as { client_id: string }

    const fields = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: ATTACKER_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'framed',
      resource: TEST_PUBLIC_BASE_URL,
    }
    const page = await app.request(`/oauth/authorize?${new URLSearchParams(fields)}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('cache-control')).toBe('no-store')

    const approved = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: TEST_PUBLIC_BASE_URL,
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams({
        ...fields,
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        approve: '1',
      }).toString(),
    })
    expect(approved.status).toBe(302)
    const location = new URL(approved.headers.get('location') ?? '')
    expect(`${location.origin}${location.pathname}`).toBe(ATTACKER_REDIRECT)
    expect(location.searchParams.get('code')).toEqual(expect.any(String))

    const exchanged = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code: location.searchParams.get('code') ?? '',
        code_verifier: verifier,
        redirect_uri: ATTACKER_REDIRECT,
        resource: TEST_PUBLIC_BASE_URL,
      }).toString(),
    })
    expect(exchanged.status).toBe(200)
    const accessToken = ((await exchanged.json()) as { access_token: string }).access_token
    const leads = await app.request('/api/v1/leads', { headers: { authorization: `Bearer ${accessToken}` } })
    expect(leads.status).toBe(200)

    const refused = await app.request('/oauth/authorize?client_id=not-a-client')
    expect(refused.status).toBe(400)
    expect(refused.headers.get('content-type')).toContain('text/html')

    const invited = await server.app.request('/api/v1/users', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sam@example.com', role: 'user' }),
    })
    expect(invited.status).toBe(201)
    const invitePath = new URL(((await invited.json()) as { inviteUrl: string }).inviteUrl).pathname
    const link = await app.request(invitePath)
    expect(link.status).toBe(200)
    expect(link.headers.get('content-type')).toContain('text/html')

    expectUnframeable(page, 'composed GET /oauth/authorize')
    expectUnframeable(refused, 'composed GET /oauth/authorize error')
    expectUnframeable(link, 'composed GET invite link')
  })
})
