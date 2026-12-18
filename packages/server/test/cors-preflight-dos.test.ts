import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTestApps, createTestApp, withServer } from './support/app.ts'
import { PREFLIGHT_SLACK_MS, preflightHeaderValue, sendPreflight } from './support/preflight.ts'

/**
 * Public CORS preflights have to answer without occupying the process.
 *
 * `cors()` with no allow-headers list splits `Access-Control-Request-Headers`
 * on a comma pattern. A long run of spaces and no comma makes that split
 * quadratic, and it runs on the request path before any credential is checked.
 * The comma-shaped header of the same length is the linear cost of that
 * split. These assertions fail while the no-comma header still costs that
 * quadratic gap, and pass once the header is not parsed that way.
 */
const PUBLIC_PREFLIGHTS = [
  '/oauth/register',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/userinfo',
  '/oauth/jwks',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
]

afterEach(cleanupTestApps)

async function preflightGap(baseUrl: string, path: string): Promise<number> {
  const comma = await sendPreflight(baseUrl, path, preflightHeaderValue(true))
  const plain = await sendPreflight(baseUrl, path, preflightHeaderValue(false))
  expect(comma.status, path).toBe('HTTP/1.1 204 No Content')
  expect(plain.status, path).toBe('HTTP/1.1 204 No Content')
  return plain.ms - comma.ms
}

describe('public CORS preflights', () => {
  it.each(PUBLIC_PREFLIGHTS)('%s stays within the cost of a linear header split', async (path) => {
    const testApp = await createTestApp()
    await withServer(testApp, async (baseUrl) => {
      expect(await preflightGap(baseUrl, path)).toBeLessThan(PREFLIGHT_SLACK_MS)
    })
  })

  it('does not stall the event loop on an anonymous token preflight', async () => {
    const testApp = await createTestApp()
    await withServer(testApp, async (baseUrl) => {
      await sendPreflight(baseUrl, '/oauth/token', preflightHeaderValue(true))
      let ticks = 0
      const timer = setInterval(() => {
        ticks += 1
      }, 20)
      try {
        const started = performance.now()
        const plain = await sendPreflight(baseUrl, '/oauth/token', preflightHeaderValue(false))
        const elapsed = performance.now() - started
        expect(plain.status).toBe('HTTP/1.1 204 No Content')
        // 20ms ticks. A preflight that holds the loop until it finishes leaves
        // the count behind the clock; one that returns or yields does not.
        expect(ticks).toBeGreaterThan(elapsed / 20 - 2)
      } finally {
        clearInterval(timer)
      }
    })
  })
})
