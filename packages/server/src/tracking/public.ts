import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { clientKey } from '../client-key.ts'
import { TokenBucket } from '../intake/rate-limit.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { TRACKING_SCRIPT } from './script.ts'
import { readPageView, readTrackingSettings, recordPageView } from './service.ts'

/** `GET /t.js` and `POST /api/t` — ADR-0037. Public: the site origin list is the gate. */

const MAX_BODY_BYTES = 4 * 1024
/** Page views per caller: a burst of 60, then one a second. */
const BURST = 60
const REFILL_PER_SECOND = 1

export interface TrackingDeps {
  tenant: PhiloTenantContext
  trustProxy?: boolean | undefined
  now?: () => Date
}

/** The script. Served whether or not tracking is on: it still fills forms (ADR-0018). */
export function createTrackingScriptRoutes(): Hono {
  const app = new Hono()
  app.get('/', (c) =>
    c.body(TRACKING_SCRIPT, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      // Any site may load it; what it sends is checked on arrival.
      'Cross-Origin-Resource-Policy': 'cross-origin',
    }),
  )
  return app
}

function optedOut(c: Context): boolean {
  return c.req.header('sec-gpc') === '1' || c.req.header('dnt') === '1'
}

export function createTrackingRoutes(deps: TrackingDeps): Hono {
  const app = new Hono()
  const bucket = new TokenBucket({ capacity: BURST, refillPerSecond: REFILL_PER_SECOND })
  const now = deps.now ?? (() => new Date())

  /** The CORS answer for an allowed origin, or undefined. Nothing is said to any other. */
  async function allowed(c: Context): Promise<Record<string, string> | undefined> {
    const origin = c.req.header('origin')
    if (origin === undefined) return undefined
    const config = await readTrackingSettings(deps.tenant.db)
    if (!config.enabled || !config.origins.includes(origin)) return undefined
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
  }

  app.options('/', async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    return c.body(null, 204, {
      ...cors,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    })
  })

  app.post('/', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.body(null, 413) }), async (c) => {
    const cors = await allowed(c)
    if (cors === undefined) return c.body(null, 403)
    // ADR-0037: a browser asking not to be tracked is not, whatever the script did.
    if (optedOut(c)) return c.body(null, 204, cors)
    if (!bucket.take(clientKey(c, deps.trustProxy))) return c.body(null, 429, cors)
    let body: unknown
    try {
      // sendBeacon posts text/plain, so the body is read as text whatever the type says.
      body = JSON.parse(await c.req.text())
    } catch {
      return c.body(null, 400, cors)
    }
    const view = readPageView(body)
    if (view === undefined) return c.body(null, 400, cors)
    await recordPageView(deps.tenant, view, now())
    return c.body(null, 204, cors)
  })
  return app
}
