import { createHmac, randomUUID } from 'node:crypto'
import { isOpen } from '../db/index.ts'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { ChangeEvent } from '../events/feed.ts'
import { findLead } from '../leads/service.ts'
import { isPublicAddress } from '../push/destination.ts'
import { VERSION } from '../version.ts'
import { findWebhookTarget, recordDelivery, webhooksFor, type WebhookDelivery, type WebhookTarget } from './service.ts'

export interface DeliveryTuning {
  timeoutMs?: number | undefined
  /** Waits before each retry; its length is how many retries there are. */
  retryDelaysMs?: readonly number[] | undefined
  /** Resolves a host to every address it has. Tests substitute their own. */
  resolve?: ((host: string) => Promise<string[]>) | undefined
}

const TIMEOUT_MS = 10_000
const RETRY_DELAYS_MS = [10_000, 60_000] as const

/**
 * Addresses no receiver lives at. Loopback and private ranges stay reachable on
 * purpose — ADR-0010: a workflow tool on the same host is a real target — but
 * link-local is where cloud metadata services answer, and nothing legitimate
 * listens on an unspecified or multicast address.
 */
const FORBIDDEN = new BlockList()
FORBIDDEN.addSubnet('0.0.0.0', 8, 'ipv4')
FORBIDDEN.addSubnet('169.254.0.0', 16, 'ipv4')
FORBIDDEN.addSubnet('224.0.0.0', 4, 'ipv4')
FORBIDDEN.addAddress('::', 'ipv6')
FORBIDDEN.addSubnet('fe80::', 10, 'ipv6')
FORBIDDEN.addSubnet('ff00::', 8, 'ipv6')

function isForbidden(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (mapped !== undefined) return FORBIDDEN.check(mapped, 'ipv4')
  return FORBIDDEN.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')
}

const REFUSED = 'address not allowed'

async function resolveAll(host: string): Promise<string[]> {
  const found = await dnsLookup(host, { all: true, verbatim: true })
  return found.map((entry) => entry.address)
}

/**
 * The socket's own resolver, refusing a host if any address it has is
 * forbidden. Because the connection uses exactly what this returns, a name
 * cannot pass a check and then resolve somewhere else to connect.
 */
function guardedLookup(
  resolve: (host: string) => Promise<string[]>,
  isRefused: (address: string) => boolean = isForbidden,
): LookupFunction {
  return (host, options, callback) => {
    resolve(host).then(
      (addresses) => {
        if (addresses.length === 0) return callback(new Error(`no address for ${host}`), '', 0)
        if (addresses.some(isRefused)) return callback(new Error(REFUSED), '', 0)
        const entries = addresses.map((address) => ({ address, family: isIP(address) }))
        if (options.all === true) return (callback as unknown as (e: null, a: typeof entries) => void)(null, entries)
        const [first] = entries
        callback(null, first!.address, first!.family)
      },
      (error: unknown) => callback(error as NodeJS.ErrnoException, '', 0),
    )
  }
}

/** One POST; answers the status. A redirect is a status like any other — it is never followed. */
export function post(url: URL, headers: Record<string, string>, body: string, tuning: DeliveryTuning): Promise<number> {
  // An address in the URL is never looked up, so it is checked here instead.
  const literal = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(literal) !== 0 && isForbidden(literal)) return Promise.reject(new Error(REFUSED))
  const options: RequestOptions = {
    method: 'POST',
    headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
    lookup: guardedLookup(tuning.resolve ?? resolveAll),
    signal: AbortSignal.timeout(tuning.timeoutMs ?? TIMEOUT_MS),
  }
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, (res) => {
      // Nothing in the answer is used; drain it so the socket is released.
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end(body)
  })
}

export interface GuardedAnswer {
  status: number
  contentType: string
  body: string
}

/**
 * One request that reads the answer, with the same address guard as a
 * delivery — used to read a calendar (ADR-0036). Redirects are not followed;
 * an answer longer than `maxBytes` is refused rather than cut. `publicOnly`
 * also refuses loopback and private addresses, for a URL that did not come
 * from an admin (ADR-0043).
 */
export function fetchGuarded(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string | undefined; maxBytes: number; publicOnly?: boolean },
  tuning: DeliveryTuning,
): Promise<GuardedAnswer> {
  const literal = url.hostname.replace(/^\[|\]$/g, '')
  const isRefused = init.publicOnly === true ? (address: string) => !isPublicAddress(address) : isForbidden
  if (isIP(literal) !== 0 && isRefused(literal)) return Promise.reject(new Error(REFUSED))
  const headers = { ...init.headers }
  if (init.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(init.body))
  const options: RequestOptions = {
    method: init.method,
    headers,
    lookup: guardedLookup(tuning.resolve ?? resolveAll, isRefused),
    signal: AbortSignal.timeout(tuning.timeoutMs ?? TIMEOUT_MS),
  }
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > init.maxBytes) {
          res.destroy()
          reject(new Error('answer too large'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(init.body)
  })
}

/** What a receiver verifies: HMAC-SHA256 over `<timestamp>.<body>` — ADR-0010. */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

interface Payload {
  id: string
  type: string
  body: string
}

/** One attempt. Never throws: the outcome is recorded on the registration and returned. */
async function attempt(ctx: PhiloTenantContext, target: WebhookTarget, payload: Payload, tuning: DeliveryTuning): Promise<WebhookDelivery> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  let status: number | null = null
  let error: string | null = null
  try {
    status = await post(
      new URL(target.url),
      {
        ...(target.authHeader && { [target.authHeader.name]: target.authHeader.value }),
        'Content-Type': 'application/json',
        'User-Agent': `philo/${VERSION}`,
        'X-Philo-Event': payload.type,
        'X-Philo-Delivery': payload.id,
        'X-Philo-Timestamp': timestamp,
        'X-Philo-Signature': signPayload(target.secret, timestamp, payload.body),
      },
      payload.body,
      tuning,
    )
    if (status < 200 || status >= 300) error = `HTTP ${status}`
  } catch (caught: unknown) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  try {
    await recordDelivery(ctx.db, target.id, status, error)
  } catch (caught: unknown) {
    // A closed database at shutdown; the delivery itself already happened or not.
    console.error('could not record a webhook delivery', caught)
  }
  return { at: new Date().toISOString(), status, ok: error === null, error }
}

/**
 * The event as a retry may still send it: only to a registration that still
 * wants it, and with the lead as it now stands. A lead deleted or quarantined
 * since is not sent again — its erasure must not be undone by a retry.
 */
async function refreshed(ctx: PhiloTenantContext, event: ChangeEvent, targetId: number): Promise<ChangeEvent | undefined> {
  const { db } = ctx
  if (!(await webhooksFor(db, event)).some((target) => target.id === targetId)) return undefined
  const { lead } = event.data
  if (lead === undefined) {
    // `lead.message` and `lead.visited` name their lead by id only; the same rule holds for them.
    if ((event.type !== 'lead.message' && event.type !== 'lead.visited') || event.data.leadId === undefined) return event
    const current = await findLead(db, event.data.leadId)
    return current === undefined || current.isSpam ? undefined : event
  }
  const current = await findLead(db, lead.id)
  if (current === undefined || current.isSpam) return undefined
  return { ...event, data: { ...event.data, lead: current } }
}

function deliver(ctx: PhiloTenantContext, target: WebhookTarget, event: ChangeEvent, tuning: DeliveryTuning, retry = 0): void {
  const payload = { id: event.id, type: event.type, body: JSON.stringify(event) }
  void attempt(ctx, target, payload, tuning).then((outcome) => {
    const delays = tuning.retryDelaysMs ?? RETRY_DELAYS_MS
    const delay = delays[retry]
    if (outcome.ok || delay === undefined) return
    setTimeout(() => {
      if (!isOpen(ctx.db)) return
      void retryDelivery(ctx, target.id, event, tuning, retry + 1).catch((caught: unknown) => {
        // A closed database at shutdown; the retry is dropped.
        console.error('could not retry a webhook delivery', caught)
      })
    }, delay).unref()
  })
}

async function retryDelivery(
  ctx: PhiloTenantContext,
  targetId: number,
  event: ChangeEvent,
  tuning: DeliveryTuning,
  retry: number,
): Promise<void> {
  const current = await findWebhookTarget(ctx, targetId)
  const again = current && (await refreshed(ctx, event, targetId))
  if (current && again) deliver(ctx, current, again, tuning, retry)
}

/** Posts each change to every registration that wants it. Returns the stop. */
export function startWebhookDelivery(ctx: PhiloTenantContext, tuning: DeliveryTuning = {}): () => void {
  return ctx.feed.listen((event: ChangeEvent) => {
    void webhooksFor(ctx.db, event).then(
      (targets) => {
        for (const target of targets) deliver(ctx, target, event, tuning)
      },
      (caught: unknown) => console.error('could not find webhooks for a change', caught),
    )
  })
}

/** The settings screen's Test button: one `ping`, no retries, answered with how it went. */
export function sendTestDelivery(ctx: PhiloTenantContext, target: WebhookTarget, tuning: DeliveryTuning = {}): Promise<WebhookDelivery> {
  const id = randomUUID()
  const body = JSON.stringify({ id, type: 'ping', occurredAt: new Date().toISOString(), data: {} })
  return attempt(ctx, target, { id, type: 'ping', body }, tuning)
}
