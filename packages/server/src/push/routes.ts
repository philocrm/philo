import { Hono } from 'hono'
import { credentialHeld, currentPrincipal, unauthorized, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { readJsonBody } from '../json-body.ts'
import type { StreamSlots } from '../sse.ts'
import { resolvesOnlyToPublicAddresses } from './destination.ts'
import { liveStream, type LiveFeed, type LiveTuning } from './live.ts'
import { deleteSubscription, saveSubscription, validateSubscription } from './subscriptions.ts'

export interface PushRoutesDeps {
  tenant: PhiloTenantContext
  /**
   * The VAPID public key the browser needs as `applicationServerKey`. Public by
   * construction — it is what the push service verifies our signature against.
   */
  vapidPublicKey: string
  liveFeed: LiveFeed
  /** Shared with the change stream — sse.ts. */
  streams: StreamSlots
  liveTuning?: LiveTuning | undefined
}

export function createPushRoutes(deps: PushRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  // A subscription is stored against the user the credential acts for —
  // ADR-0007 — so an agent can register one, though without a browser to
  // receive pushes it has little reason to.

  /**
   * What the settings toggle subscribes with. Behind a credential like everything
   * else under the API prefix — not because the key is a secret, but because
   * nothing on this instance is readable without signing in.
   */
  routes.get('/key', (c) => c.json({ publicKey: deps.vapidPublicKey }))

  /**
   * New leads as Server-Sent Events, for a browser that cannot subscribe to push
   * — see live.ts. Read with `fetch` rather than `EventSource`, which cannot
   * send the bearer token.
   */
  routes.get('/live', (c) => liveStream(c, deps.streams, deps.liveFeed, deps.liveTuning))

  routes.post('/subscriptions', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const validated = validateSubscription(body)
    if (!validated.ok) return c.json({ error: validated.error }, 400)
    if (!(await resolvesOnlyToPublicAddresses(validated.value.endpoint))) {
      return c.json({ error: 'invalid_subscription' }, 400)
    }

    const principal = currentPrincipal(c)
    const saved = await saveSubscription(deps.tenant, principal.user.id, validated.value, (tx) => credentialHeld(tx, principal))
    if (!saved.ok && saved.error === 'credential_revoked') return unauthorized(c)
    if (!saved.ok) return c.json({ error: saved.error }, 409)
    // Nothing to hand back: the browser already holds the subscription, and the
    // row is keyed on the endpoint it just sent.
    return c.json({ ok: true }, 201)
  })

  /**
   * Idempotent: an endpoint that is not stored is the state the caller asked
   * for. A browser that dropped its subscription while the app was closed would
   * otherwise get an error for reporting the truth.
   */
  routes.delete('/subscriptions', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const endpoint = body['endpoint']
    if (typeof endpoint !== 'string' || endpoint === '') {
      return c.json({ error: 'invalid_subscription' }, 400)
    }

    await deleteSubscription(deps.tenant.db, endpoint)
    return c.json({ ok: true })
  })

  return routes
}
