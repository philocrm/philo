/*
 * What a push alert is about, for the device it woke — ADR-0046. The push
 * itself names nobody: the push service holds it encrypted to a P-256 key,
 * which a quantum computer could open later. It carries a one-use token
 * instead, and the service worker trades that for the words over its own TLS
 * connection. A token read out of a recorded push years later opens nothing.
 *
 * In memory, deliberately: a restart costs the alerts in flight their detail,
 * and they still show and still open the right page.
 */

import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { readJsonBody } from '../json-body.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/** The two lines of a notification. */
export interface AlertText {
  title: string
  body: string
}

/** Reads the words when the device asks, so a lead deleted since, or a device removed, answers undefined. */
export type ReadAlertText = () => Promise<AlertText | undefined>

/** Beyond a full house of devices on a busy day; the oldest go first. */
const MAX_HELD = 2_000

const MAX_BODY_BYTES = 1_024

const held = new WeakMap<PhiloTenantContext, Map<string, { read: ReadAlertText; expires: number }>>()

/** Holds the words for one device's alert for as long as the push service may hold the push. */
export function holdAlertText(ctx: PhiloTenantContext, read: ReadAlertText, ttlSeconds: number): string {
  let entries = held.get(ctx)
  if (entries === undefined) held.set(ctx, (entries = new Map()))
  const now = Date.now()
  // Every entry lives equally long, so the expired ones are the first ones.
  for (const [token, entry] of entries) {
    if (entry.expires > now && entries.size < MAX_HELD) break
    entries.delete(token)
  }
  const token = randomBytes(32).toString('base64url')
  entries.set(token, { read, expires: now + ttlSeconds * 1000 })
  return token
}

/** The words behind a token, once. */
export async function takeAlertText(ctx: PhiloTenantContext, token: string): Promise<AlertText | undefined> {
  const entries = held.get(ctx)
  const entry = entries?.get(token)
  if (entry === undefined) return undefined
  entries!.delete(token)
  return entry.expires > Date.now() ? entry.read() : undefined
}

/**
 * `POST /api/push/alert`, outside the signed-in API: a service worker has no
 * bearer token (ADR-0006), and the one-use token is the credential.
 */
export function createAlertTextRoutes(tenant: PhiloTenantContext): Hono {
  const routes = new Hono()
  routes.post('/', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'invalid_request' }, 413) }), async (c) => {
    c.header('Cache-Control', 'no-store')
    const token = (await readJsonBody(c))?.['token']
    if (typeof token !== 'string') return c.json({ error: 'invalid_request' }, 400)
    const text = await takeAlertText(tenant, token)
    return text === undefined ? c.json({ error: 'not_found' }, 404) : c.json({ title: text.title, body: text.body })
  })
  return routes
}
