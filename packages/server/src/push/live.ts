/*
 * The in-app fallback for push. A browser with no push service to subscribe to
 * — Brave with Google's push messaging switched off, a de-Googled Chromium —
 * can still show a notification while Philo is open, if something tells it a
 * lead arrived. This is that something: a Server-Sent Events stream fed by the
 * same hook as email and push, so it fires for exactly the leads they do.
 *
 * In memory, deliberately. One instance per business means one process, and a
 * listener exists only while a tab holds the stream open — there is nothing to
 * persist, and a lead that arrives while no tab is open still gets its email.
 */

import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { findLead } from '../leads/service.ts'
import type { LeadCreatedHook } from '../notify.ts'
import type { Context } from 'hono'
import type { AuthEnv } from '../auth/middleware.ts'
import { openEventStream, type LiveTuning, type StreamSlots } from '../sse.ts'
import { buildLeadNotification, type DeclarativeNotification } from './service.ts'

export type { LiveTuning } from '../sse.ts'

/** What a stream event carries: the whole alert, details included, since the stream is signed in (ADR-0046). */
export type LiveNotification = DeclarativeNotification['notification']

type Listener = (notification: LiveNotification) => void

export class LiveFeed {
  readonly #listeners = new Set<Listener>()

  /** Returns the unsubscribe. */
  listen(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  publish(notification: LiveNotification): void {
    // A listener whose stream has closed may remove itself mid-loop, which a Set
    // iterator tolerates.
    for (const listener of this.#listeners) {
      try {
        listener(notification)
      } catch (error: unknown) {
        console.error('live feed listener failed', error)
      }
    }
  }

  get listenerCount(): number {
    return this.#listeners.size
  }
}

export interface LiveHookDeps {
  tenant: PhiloTenantContext
}

/** What `AppOptions.onLeadCreated` is wired to beside email and push — see boot.ts. */
export function createLiveLeadHook(deps: LiveHookDeps): LeadCreatedHook {
  return async (created) => {
    if (created.isSpam) return
    const lead = await findLead(deps.tenant.db, created.id)
    if (lead === undefined || lead.isSpam) return
    deps.tenant.live.publish(buildLeadNotification(lead, deps.tenant.urls.appUrl).notification)
  }
}

export function liveStream(c: Context<AuthEnv>, slots: StreamSlots, feed: LiveFeed, tuning: LiveTuning = {}): Response {
  return openEventStream(c, slots, (send) => feed.listen((notification) => send('lead', notification)), tuning)
}
