/*
 * Server-Sent Events over a plain Response, for clients that read with `fetch`
 * — `EventSource` cannot send the bearer token. Shared by the notification
 * stream (push/live.ts) and the change stream (events/routes.ts).
 */

import type { Context } from 'hono'
import { currentUser, type AuthEnv } from './auth/middleware.ts'

export interface LiveTuning {
  /** A comment line this often, so an idle proxy does not drop the connection. */
  heartbeatMs?: number
  /**
   * The stream ends after this long and the client reconnects. The credential
   * is checked once, at connect; this bounds how long a revoked or expired one
   * keeps receiving — well inside the access token's own hour.
   */
  maxDurationMs?: number
}

const HEARTBEAT_MS = 25_000
const MAX_DURATION_MS = 15 * 60 * 1000

/**
 * Open streams, both kinds together, per user and in total. Each holds a
 * socket for up to `MAX_DURATION_MS`. One account needs a handful of tabs and
 * an agent; the process total stays far below a container's descriptor limit,
 * so the listening socket and public intake always have room.
 */
export const MAX_STREAMS_PER_USER = 16
export const MAX_STREAMS_PER_PROCESS = 64

const HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  // nginx buffers proxied responses by default, which would hold every event.
  'X-Accel-Buffering': 'no',
} as const

/**
 * A count shared by every tenant's app in a process — ADR-0030 — so many
 * tenants' allowances cannot add up past what one process can hold.
 */
export class SlotCeiling {
  #held = 0
  readonly max: number

  constructor(max = MAX_STREAMS_PER_PROCESS) {
    this.max = max
  }

  /** Takes a slot, or returns undefined at the ceiling. The release is safe to call more than once. */
  acquire(): (() => void) | undefined {
    if (this.#held >= this.max) return undefined
    this.#held += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.#held -= 1
    }
  }
}

/**
 * Who holds which open stream. Keyed on the user, not the credential, so every
 * session, API key and OAuth grant of an account draws on the same allowance.
 * One per app, so one per tenant (ADR-0030); `ceiling`, when given, is shared
 * with the process's other tenants.
 */
export class StreamSlots {
  readonly #perUser = new Map<number, number>()
  #total = 0

  readonly maxPerUser: number
  readonly maxTotal: number
  readonly #ceiling: SlotCeiling | undefined

  // Plain fields, not parameter properties: the CLI runs this file through
  // Node's type stripping, which refuses them.
  constructor(maxPerUser = MAX_STREAMS_PER_USER, maxTotal = MAX_STREAMS_PER_PROCESS, ceiling?: SlotCeiling) {
    this.maxPerUser = maxPerUser
    this.maxTotal = maxTotal
    this.#ceiling = ceiling
  }

  /**
   * Takes a slot for `userId`, or returns undefined when either ceiling is
   * reached. The check and the take are one synchronous step, so concurrent
   * requests cannot both pass it. The release is safe to call more than once.
   */
  acquire(userId: number): (() => void) | undefined {
    const held = this.#perUser.get(userId) ?? 0
    if (held >= this.maxPerUser || this.#total >= this.maxTotal) return undefined
    const shared = this.#ceiling === undefined ? () => {} : this.#ceiling.acquire()
    if (shared === undefined) return undefined
    this.#perUser.set(userId, held + 1)
    this.#total += 1
    let released = false
    return () => {
      if (released) return
      released = true
      shared()
      this.#total -= 1
      const remaining = (this.#perUser.get(userId) ?? 1) - 1
      if (remaining > 0) this.#perUser.set(userId, remaining)
      else this.#perUser.delete(userId)
    }
  }
}

/** Writes one event: its name and a JSON body. */
export type SendEvent = (name: string, data: unknown) => void

/** Wires `send` to a source; returns what stops it. */
export type Subscribe = (send: SendEvent) => () => void

/**
 * The stream for an authenticated request, charged to its user. HEAD gets the
 * headers and nothing is subscribed; past a ceiling the answer is 429.
 */
export function openEventStream(
  c: Context<AuthEnv>,
  slots: StreamSlots,
  subscribe: Subscribe,
  tuning: LiveTuning = {},
): Response {
  if (c.req.method === 'HEAD') return new Response(null, { headers: HEADERS })
  const release = slots.acquire(currentUser(c).id)
  if (release === undefined) return c.json({ error: 'too_many_requests' }, 429)
  return eventStream(subscribe, tuning, release)
}

/**
 * A stream for a public caller — the chat widget, ADR-0038 — charged to `key`
 * in `slots` instead of a user. Undefined past a ceiling. `headers` adds the
 * CORS answer.
 */
export function openKeyedEventStream(
  slots: StreamSlots,
  key: number,
  subscribe: Subscribe,
  tuning: LiveTuning = {},
  headers: Record<string, string> = {},
): Response | undefined {
  const release = slots.acquire(key)
  if (release === undefined) return undefined
  return eventStream(subscribe, tuning, release, headers)
}

/** `onClose` runs once, whichever way the stream ends. */
function eventStream(
  subscribe: Subscribe,
  tuning: LiveTuning,
  onClose: () => void,
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder()
  let cleanup: () => void = onClose

  let body: ReadableStream<Uint8Array>
  try {
    body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string): void => {
          try {
            controller.enqueue(encoder.encode(text))
          } catch {
            cleanup()
          }
        }
        const unlisten = subscribe((name, data) => send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`))
        const heartbeat = setInterval(() => send(': keep-alive\n\n'), tuning.heartbeatMs ?? HEARTBEAT_MS)
        const deadline = setTimeout(() => {
          cleanup()
          try {
            controller.close()
          } catch {
            // Already cancelled by the client.
          }
        }, tuning.maxDurationMs ?? MAX_DURATION_MS)
        let closed = false
        cleanup = () => {
          if (closed) return
          closed = true
          unlisten()
          clearInterval(heartbeat)
          clearTimeout(deadline)
          onClose()
        }
        // Something on the wire at once, so the headers make it through any proxy
        // that waits for a first byte.
        send(': connected\n\n')
      },
      cancel() {
        cleanup()
      },
    })
  } catch (error: unknown) {
    cleanup()
    throw error
  }

  return new Response(body, { headers: { ...HEADERS, ...headers } })
}
