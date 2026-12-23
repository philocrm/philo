import { createMcpApp, PROTECTED_RESOURCE_METADATA_PATH } from '@philo/mcp'
import { createTenantRouter, type TenantRequest } from '@philo/server'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupTestApps,
  createIntakeForm,
  createTestApp,
  defaultFormKey,
  setupAdmin,
  TEST_PUBLIC_BASE_URL,
  type TestApp,
} from '../../../packages/server/test/support/app.ts'
import { leads } from '../../../packages/server/src/db/schema.ts'
import { FIRST_PARTY_CALLBACK_PATH } from '../../../packages/server/src/oauth/first-party.ts'
import { createStandaloneApp } from '../src/app.ts'
import { composeStandalone } from '../src/standalone.ts'
import { CALLBACK_PATH, pwaContentSecurityPolicies, pwaContentSecurityPolicy } from '../src/csp.ts'

const webDirs: string[] = []

afterEach(async () => {
  await cleanupTestApps()
  for (const dir of webDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * A minimal stand-in for the Vite build. `withPwaFiles: false` models a build
 * that never emitted them.
 */
function createWebDir({ withPwaFiles = true } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'philo-web-'))
  webDirs.push(dir)
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Philo</title>')
  writeFileSync(join(dir, 'app.js'), 'console.log("philo")')
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log("hashed")')
  // ADR-0013's mounted host-script directory.
  mkdirSync(join(dir, 'host'))
  writeFileSync(join(dir, 'host', 'chrome.js'), 'window.PhiloHost = { mount() {} }')
  if (withPwaFiles) {
    writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("push", () => {})')
    writeFileSync(join(dir, 'build.json'), '{"build":"abc123"}')
    writeFileSync(join(dir, 'manifest.webmanifest'), '{"name":"Philo","short_name":"Philo"}')
  }
  return dir
}

async function standalone(options: { withPwaFiles?: boolean; issuer?: string | undefined } = {}) {
  const server = await createTestApp()
  const mcp = createMcpApp({
    apiBaseUrl: TEST_PUBLIC_BASE_URL,
    publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
    fetch: (input, init) => server.app.request(input, init),
  })
  const contentSecurityPolicy =
    options.issuer === undefined ? undefined : pwaContentSecurityPolicies({ issuer: options.issuer })
  return {
    server,
    app: createStandaloneApp({ server: server.app, mcp, webDir: createWebDir(options), contentSecurityPolicy }),
  }
}

describe('routing', () => {
  it('sends the API to the server', async () => {
    const { server, app } = await standalone()
    const authorization = await setupAdmin(server)
    const res = await app.request('/api/v1/stages', { headers: { authorization } })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('answers an unknown API path in JSON, never with the app shell', async () => {
    const { app } = await standalone()
    // /api/v1 is guarded before it is routed, so a stranger gets 401 there.
    for (const [path, status] of [['/api/v1/nope', 401], ['/api/intake', 404], ['/oauth/nope', 404], ['/.well-known/nonsense', 404]] as const) {
      const res = await app.request(path)
      expect(res.status, path).toBe(status)
      expect(res.headers.get('content-type'), path).toContain('application/json')
    }
  })

  it('sends MCP to the MCP app, which points a client at discovery', async () => {
    const { app } = await standalone()
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{}',
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain(
      `resource_metadata="${TEST_PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    )

    const metadata = await app.request('/.well-known/oauth-protected-resource/mcp')
    expect(await metadata.json()).toMatchObject({ authorization_servers: [TEST_PUBLIC_BASE_URL] })
  })

  it('serves the MCP server card and its catalog', async () => {
    const { app } = await standalone()
    const catalog = (await (await app.request('/.well-known/ai-catalog.json')).json()) as { entries: { url: string }[] }
    expect(catalog.entries[0]!.url).toBe(`${TEST_PUBLIC_BASE_URL}/mcp/server-card`)
    expect(await (await app.request('/mcp/server-card')).json()).toMatchObject({ remotes: [{ url: `${TEST_PUBLIC_BASE_URL}/mcp` }] })
  })

  it('keeps the server’s own protected-resource metadata at the bare path', async () => {
    const { app } = await standalone()
    const res = await app.request('/.well-known/oauth-protected-resource')
    expect(await res.json()).toMatchObject({ resource: TEST_PUBLIC_BASE_URL })
  })

  it('leaves the IdP dialog uncached, as the server marked it', async () => {
    const { app } = await standalone()
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: 'philo-web',
      redirect_uri: `${TEST_PUBLIC_BASE_URL}/auth/callback`,
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    })
    const res = await app.request(`/oauth/authorize?${params}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})

describe('static PWA', () => {
  it('serves index.html at the root', async () => {
    const res = await (await standalone()).app.request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    await expect(res.text()).resolves.toContain('Philo')
  })

  it('serves built assets', async () => {
    const res = await (await standalone()).app.request('/app.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('javascript')
  })

  it.each(['/leads/42', '/auth/callback'])('falls back to index.html for the client-side route %s', async (path) => {
    const res = await (await standalone()).app.request(path)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
  })

  it('serves the service worker as a script and the manifest as a manifest', async () => {
    const { app } = await standalone()
    expect((await app.request('/sw.js')).headers.get('content-type')).toContain('javascript')
    expect((await app.request('/manifest.webmanifest')).headers.get('content-type')).toContain(
      'application/manifest+json',
    )
  })

  it.each(['/sw.js', '/build.json', '/manifest.webmanifest', '/icon-512.png', '/favicon.svg'])(
    '404s %s when the build did not emit it, instead of answering with the shell',
    async (path) => {
      // HTML where a script, a manifest or an icon was asked for fails inside
      // the browser, where nothing reports it.
      const res = await (await standalone({ withPwaFiles: false })).app.request(path)
      expect(res.status).toBe(404)
      expect(res.headers.get('content-type')).not.toContain('text/html')
    },
  )
})

describe('caching', () => {
  it.each(['/', '/leads/42'])('never caches the app shell at %s', async (path) => {
    const res = await (await standalone()).app.request(path)
    expect(res.headers.get('cache-control')).toBe('no-cache')
  })

  it('caches content-hashed assets forever', async () => {
    const res = await (await standalone()).app.request('/assets/index-abc123.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  })

  it('caches a ranged read of a hashed asset too', async () => {
    const res = await (await standalone()).app.request('/assets/index-abc123.js', { headers: { range: 'bytes=0-3' } })
    expect(res.status).toBe(206)
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  })

  it('never caches a missing asset as if it were the asset', async () => {
    // A 404 here is a deploy still in flight; cached for a year it would
    // outlive the deploy that fixes it.
    const res = await (await standalone()).app.request('/assets/not-built-yet-abc123.js')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('does not mark unhashed root files immutable', async () => {
    const res = await (await standalone()).app.request('/app.js')
    expect(res.headers.get('cache-control')).toBeNull()
  })

  // An operator's fix to a broken host script must land on the next load,
  // not when a heuristic freshness runs out (ADR-0013).
  it('makes a mounted host script revalidate', async () => {
    const res = await (await standalone()).app.request('/host/chrome.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-cache')
  })

  // A cached service worker is a deploy that never lands.
  it.each(['/sw.js', '/build.json', '/manifest.webmanifest'])('makes %s revalidate', async (path) => {
    const res = await (await standalone()).app.request(path)
    expect(res.headers.get('cache-control')).toBe('no-cache')
  })
})

/** Every header, in a stable order, to show a response passed through untouched. */
function headersOf(res: Response): [string, string][] {
  return [...res.headers.entries()].toSorted(([a], [b]) => a.localeCompare(b))
}

describe('security headers', () => {
  const PWA_HEADERS = ['content-security-policy', 'x-content-type-options', 'referrer-policy'] as const

  it('builds the default policy for the built-in IdP', () => {
    expect(pwaContentSecurityPolicy()).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; " +
        "connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-src 'self'; object-src 'none'; " +
        "base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    )
  })

  it('lets the PWA reach and frame an external issuer, by origin only', () => {
    const policy = pwaContentSecurityPolicy({ issuer: 'https://id.example.com/realms/philo/' })
    expect(policy).toContain("connect-src 'self' https://id.example.com;")
    // The extra-token helper's hidden frame loads the issuer's authorize URL.
    expect(policy).toContain("frame-src 'self' https://id.example.com;")
    expect(policy).not.toContain('/realms')
    // Only those two: the sign-in is a top-level navigation, which no directive here governs.
    expect(policy.match(/id\.example\.com/g)).toHaveLength(2)
  })

  it('never lets the extra connect origins be framed', () => {
    const policy = pwaContentSecurityPolicy({ connectOrigins: ['https://token.example-apis.com'] })
    expect(policy).toContain("frame-src 'self';")
  })

  it('lets only the PWA itself frame the callback, so the hidden frame can land there', () => {
    for (const options of [{}, { issuer: 'https://id.example.com' }]) {
      const { shell, callback } = pwaContentSecurityPolicies(options)
      expect(shell).toBe(pwaContentSecurityPolicy(options))
      expect(shell).toContain("frame-ancestors 'none'")
      expect(callback).toBe(shell.replace("frame-ancestors 'none'", "frame-ancestors 'self'"))
    }
  })

  it('knows the callback path the server registers as the redirect URI', () => {
    expect(CALLBACK_PATH).toBe(FIRST_PARTY_CALLBACK_PATH)
  })

  it('adds the configured extra origins to connect-src, and nowhere else', () => {
    const policy = pwaContentSecurityPolicy({
      issuer: 'https://id.example.com',
      connectOrigins: ['https://token.example-apis.com', 'https://revoke.example.net'],
    })
    expect(policy).toContain(
      "connect-src 'self' https://id.example.com https://token.example-apis.com https://revoke.example.net;",
    )
    expect(policy.match(/example-apis\.com/g)).toHaveLength(1)
    expect(policy.match(/example\.net/g)).toHaveLength(1)
  })

  it('leaves the default policy unchanged with no extra origins', () => {
    expect(pwaContentSecurityPolicy({ connectOrigins: [] })).toBe(pwaContentSecurityPolicy())
  })

  // ADR-0013: an absolute host script is allowed as that exact URL, never its whole origin.
  it('allows an absolute host script as its exact URL, without its query', () => {
    const policy = pwaContentSecurityPolicy({ hostScriptUrl: 'https://chrome.example.com/v1/host.js?v=3' })
    expect(policy).toContain("script-src 'self' https://chrome.example.com/v1/host.js;")
    expect(policy.match(/chrome\.example\.com/g)).toHaveLength(1)
  })

  it('needs nothing more for a host script on the PWA’s own origin', () => {
    expect(pwaContentSecurityPolicy({ hostScriptUrl: '/host/chrome.js' })).toBe(pwaContentSecurityPolicy())
  })

  // ADR-0013: the host script's own assets, from the operator's list only.
  it('adds asset sources to script-src, style-src and font-src as given, and their origins to img-src', () => {
    const policy = pwaContentSecurityPolicy({
      hostScriptUrl: '/host/chrome.js',
      assetOrigins: ['https://chrome.example.com/v1/', 'https://cdn.example.net', 'https://chrome.example.com/fonts/'],
    })
    const sources = 'https://chrome.example.com/v1/ https://cdn.example.net https://chrome.example.com/fonts/'
    expect(policy).toContain(`script-src 'self' ${sources};`)
    expect(policy).toContain(`style-src 'self' ${sources};`)
    expect(policy).toContain(`font-src 'self' ${sources};`)
    // An image is not code: its origin is enough, and named once.
    expect(policy).toContain("img-src 'self' https://chrome.example.com https://cdn.example.net;")
    expect(policy).toContain("connect-src 'self';")
    expect(policy).toContain("frame-src 'self';")
  })

  it('puts the exact host script URL before the asset sources', () => {
    const policy = pwaContentSecurityPolicy({
      hostScriptUrl: 'https://chrome.example.com/v1/host.js',
      assetOrigins: ['https://chrome.example.com/v1/'],
    })
    expect(policy).toContain("script-src 'self' https://chrome.example.com/v1/host.js https://chrome.example.com/v1/;")
  })

  it('builds the whole policy for an external IdP with a host script and its assets', () => {
    expect(
      pwaContentSecurityPolicy({
        issuer: 'https://id.example.com',
        connectOrigins: ['https://feed.example.com'],
        hostScriptUrl: '/host/chrome.js',
        assetOrigins: ['https://id.example.com/chrome/v1/'],
      }),
    ).toBe(
      "default-src 'self'; script-src 'self' https://id.example.com/chrome/v1/; " +
        "style-src 'self' https://id.example.com/chrome/v1/; img-src 'self' https://id.example.com; " +
        "font-src 'self' https://id.example.com/chrome/v1/; connect-src 'self' https://id.example.com https://feed.example.com; " +
        "worker-src 'self'; manifest-src 'self'; frame-src 'self' https://id.example.com; object-src 'none'; " +
        "base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    )
  })

  it('leaves the default policy unchanged with no asset origins', () => {
    expect(pwaContentSecurityPolicy({ assetOrigins: [] })).toBe(pwaContentSecurityPolicy())
    const external = { issuer: 'https://id.example.com', connectOrigins: ['https://token.example-apis.com'] }
    expect(pwaContentSecurityPolicy({ ...external, assetOrigins: [] })).toBe(pwaContentSecurityPolicy(external))
  })

  it('names an origin only once', () => {
    const policy = pwaContentSecurityPolicy({ issuer: 'https://id.example.com/realms/x', connectOrigins: ['https://id.example.com'] })
    expect(policy).toContain("connect-src 'self' https://id.example.com;")
  })

  it.each(['/', '/leads/42', '/auth/callback/x', '/auth', '/sw.js', '/manifest.webmanifest', '/app.js', '/assets/index-abc123.js'])(
    'sets the PWA headers on %s',
    async (path) => {
      const res = await (await standalone()).app.request(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-security-policy')).toBe(pwaContentSecurityPolicy())
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    },
  )

  it('sets them on a PWA 404 too', async () => {
    const res = await (await standalone()).app.request('/assets/not-built-yet-abc123.js')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-security-policy')).toBe(pwaContentSecurityPolicy())
  })

  it('serves the policy it was given', async () => {
    const server = await createTestApp()
    const mcp = createMcpApp({
      apiBaseUrl: TEST_PUBLIC_BASE_URL,
      publicUrl: `${TEST_PUBLIC_BASE_URL}/mcp`,
      fetch: (input, init) => server.app.request(input, init),
    })
    const policies = { shell: 'shell-policy', callback: 'callback-policy' }
    const app = createStandaloneApp({ server: server.app, mcp, webDir: createWebDir(), contentSecurityPolicy: policies })
    expect((await app.request('/')).headers.get('content-security-policy')).toBe('shell-policy')
    expect((await app.request('/auth/callback')).headers.get('content-security-policy')).toBe('callback-policy')
  })

  it.each([undefined, 'https://id.example.com'])(
    'serves /auth/callback framable by the PWA alone, and nothing else (issuer: %s)',
    async (issuer) => {
      const { app } = await standalone({ issuer })
      const { shell, callback } = pwaContentSecurityPolicies({ issuer })
      const res = await app.request('/auth/callback?code=abc&state=xyz')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-security-policy')).toBe(callback)
      expect(callback).toContain("frame-ancestors 'self'")
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      for (const path of ['/', '/leads/42', '/auth/callback/', '/assets/index-abc123.js']) {
        expect((await app.request(path)).headers.get('content-security-policy'), path).toBe(shell)
      }
      if (issuer !== undefined) {
        expect(callback).toContain(`frame-src 'self' ${issuer};`)
        expect(shell).toContain(`frame-src 'self' ${issuer};`)
      }
    },
  )

  it.each([
    ['/api/v1/stages', 'GET'],
    ['/api/v1/nope', 'GET'],
    ['/oauth/nope', 'GET'],
    ['/.well-known/openid-configuration', 'GET'],
    ['/.well-known/oauth-protected-resource/mcp', 'GET'],
    ['/.well-known/ai-catalog.json', 'GET'],
    ['/mcp/server-card', 'GET'],
    ['/version', 'GET'],
    ['/llms.txt', 'GET'],
    ['/mcp', 'POST'],
  ])('leaves %s to the server’s own headers', async (path, method) => {
    const res = await (await standalone()).app.request(path, { method })
    for (const header of PWA_HEADERS) expect(res.headers.get(header), `${path} ${header}`).toBeNull()
  })

  it('leaves the IdP dialog’s headers alone', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: 'philo-web',
      redirect_uri: `${TEST_PUBLIC_BASE_URL}/auth/callback`,
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    })
    const { server, app } = await standalone()
    const direct = await server.app.request(`/oauth/authorize?${params}`)
    const res = await app.request(`/oauth/authorize?${params}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(direct.headers.get('content-security-policy'))
  })

  it('keeps the email preview frame’s own policy, which lets a template’s styles render', async () => {
    const { server, app } = await standalone()
    const direct = await server.app.request('/api/email-preview')
    const res = await app.request('/api/email-preview')
    expect(res.status).toBe(200)
    const policy = res.headers.get('content-security-policy')
    expect(policy).toBe(direct.headers.get('content-security-policy'))
    expect(policy).toContain("style-src 'unsafe-inline'")
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  })

  it('keeps the attachment download’s own sandbox policy', async () => {
    const { server, app } = await standalone()
    const authorization = await setupAdmin(server)
    const intake = await app.request(`/api/intake/${defaultFormKey(server)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dana Rivers', email: 'dana@example.com' }),
    })
    expect(intake.status).toBe(201)
    const [lead] = await server.db.select({ id: leads.id }).from(leads)
    const uploaded = await app.request(`/api/v1/leads/${lead!.id}/attachments?filename=cv.html`, {
      method: 'POST',
      headers: { 'content-type': 'text/html', authorization },
      body: '<script>alert(1)</script>',
    })
    const { lead: withFile } = (await uploaded.json()) as { lead: { attachments: { id: number }[] } }

    const res = await app.request(`/api/v1/leads/${lead!.id}/attachments/${withFile.attachments[0]!.id}`, {
      headers: { authorization },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    expect(res.headers.get('referrer-policy')).toBeNull()
  })

  describe('intake, posted to cross-origin from public websites', () => {
    const SITE_ORIGIN = 'https://www.example.com'

    it('answers a preflight exactly as the server does', async () => {
      const { server, app } = await standalone()
      const formKey = await createIntakeForm(server, 'careers-key', [SITE_ORIGIN])
      const init = {
        method: 'OPTIONS',
        headers: {
          origin: SITE_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      }
      const direct = await server.app.request(`/api/intake/${formKey}`, init)
      const res = await app.request(`/api/intake/${formKey}`, init)
      expect(res.status).toBe(direct.status)
      expect(res.headers.get('access-control-allow-origin')).toBe(SITE_ORIGIN)
      expect(headersOf(res)).toEqual(headersOf(direct))
      for (const header of PWA_HEADERS) expect(res.headers.get(header)).toBeNull()
    })

    it('answers a submission exactly as the server does', async () => {
      const { server, app } = await standalone()
      const formKey = await createIntakeForm(server, 'careers-key', [SITE_ORIGIN])
      const post = (body: unknown) => ({
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SITE_ORIGIN },
        body: JSON.stringify(body),
      })
      const direct = await server.app.request(`/api/intake/${formKey}`, post({ name: 'A', email: 'a@example.com' }))
      const res = await app.request(`/api/intake/${formKey}`, post({ name: 'B', email: 'b@example.com' }))
      expect(res.status).toBe(201)
      expect(res.status).toBe(direct.status)
      expect(res.headers.get('access-control-allow-origin')).toBe(SITE_ORIGIN)
      expect(headersOf(res)).toEqual(headersOf(direct))
      for (const header of PWA_HEADERS) expect(res.headers.get(header)).toBeNull()
    })
  })
})

/** A tenant's URLs, all on its own host. */
function urls(host: string) {
  return { publicBaseUrl: `https://${host}`, appUrl: `https://${host}`, mcpUrl: `https://${host}/mcp` }
}

describe('the standalone composition per tenant (ADR-0030)', () => {
  /** Two businesses, each with its own URLs, behind one composition, routed by host. */
  async function twoTenants() {
    const acme = await createTestApp(urls('acme.example.com'))
    const globex = await createTestApp(urls('globex.example.com'))
    // Test apps all open the one-tenant id; a hosted provider's are distinct.
    const byHost: Record<string, [string, TestApp]> = {
      'acme.example.com': ['acme', acme],
      'globex.example.com': ['globex', globex],
    }
    const tenancy = {
      resolve: (request: TenantRequest) => {
        const found = request.kind === 'http' ? byHost[request.host] : undefined
        return found === undefined ? undefined : { ...found[1].tenant, tenantId: found[0] }
      },
    }
    const server = {
      tenancy,
      app: createTenantRouter(tenancy, (tenant) => (tenant.tenantId === 'acme' ? acme.app : globex.app)),
    }
    return { app: composeStandalone(server, { webDir: createWebDir() }), acme, globex }
  }

  it("serves each tenant's MCP app for its own URLs, reaching its own API", async () => {
    const { app } = await twoTenants()

    for (const host of ['acme.example.com', 'globex.example.com']) {
      const res = await app.request(`https://${host}${PROTECTED_RESOURCE_METADATA_PATH}`)
      expect(res.status).toBe(200)
      const metadata = (await res.json()) as { resource: string; authorization_servers: string[] }
      expect(metadata.resource).toBe(`https://${host}/mcp`)
      // The issuer comes from the API the MCP app called in process: the same tenant's.
      expect(metadata.authorization_servers).toEqual([`https://${host}`])
    }
  })

  it("files a submission with the tenant whose host it was sent to, and serves the PWA to each", async () => {
    const { app, acme, globex } = await twoTenants()

    const res = await app.request(`https://globex.example.com/api/intake/${defaultFormKey(globex)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dana@example.com' }),
    })
    expect(res.status).toBe(201)
    expect(await globex.db.select().from(leads)).toHaveLength(1)
    expect(await acme.db.select().from(leads)).toHaveLength(0)

    const shell = await app.request('https://acme.example.com/leads')
    expect(shell.status).toBe(200)
    expect(await shell.text()).toContain('<title>Philo</title>')
  })

  it('answers a host no tenant owns 404, with no PWA', async () => {
    const { app } = await twoTenants()
    const res = await app.request('https://nobody.example.com/leads')
    expect(res.status).toBe(404)
  })
})
