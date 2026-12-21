import type { ChannelDriver, ChannelInbound } from '@philo/contracts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { settings } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { VERSION } from '../version.ts'
import { post, signPayload, type DeliveryTuning } from '../webhooks/deliver.ts'

/*
 * The generic webhook channel — ADR-0034, roadmap 13.3. A bridge to any
 * gateway a self-hoster runs (an SMS modem, a chat bot of their own): Philo
 * POSTs each outgoing message, signed as its webhooks are (ADR-0010), and the
 * gateway POSTs inbound messages back to a secret URL with the same signature.
 */

const KEYS = { url: 'channel_webhook.url', secret: 'channel_webhook.secret', key: 'channel_webhook.key' } as const
/** How far a signed inbound request's timestamp may be from now. */
export const MAX_SKEW_SECONDS = 300
export const MAX_GATEWAY_TEXT = 4096

export interface GatewaySettings {
  url: string
  secret: string
  /** The secret part of the inbound URL. */
  key: string
}

export async function readGatewaySettings(db: Db): Promise<GatewaySettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const value = (key: string) => rows.find((row) => row.key === key)?.value ?? ''
  return { url: value(KEYS.url), secret: value(KEYS.secret), key: value(KEYS.key) }
}

export async function writeGatewaySettings(ctx: PhiloTenantContext, config: GatewaySettings): Promise<void> {
  await transaction(ctx, async (tx) => {
    for (const [key, value] of [
      [KEYS.url, config.url],
      [KEYS.secret, config.secret],
      [KEYS.key, config.key],
    ] as const) {
      await tx
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
    }
  })
}

export function newGatewaySecret(): string {
  return randomBytes(32).toString('base64url')
}

export function newGatewayKey(): string {
  return randomBytes(18).toString('base64url')
}

export function gatewayDriver(config: { url: string; secret: string }, tuning: DeliveryTuning = {}): ChannelDriver {
  return {
    id: 'webhook',
    capabilities: {
      subject: false,
      html: false,
      attachments: false,
      firstContact: 'any',
      replyWindowHours: null,
      templates: false,
    },
    async send(message) {
      const body = JSON.stringify({
        type: 'message',
        id: String(message.messageId),
        to: message.to,
        text: message.text,
      })
      const timestamp = String(Math.floor(Date.now() / 1000))
      try {
        const status = await post(
          new URL(config.url),
          {
            'Content-Type': 'application/json',
            'User-Agent': `philo/${VERSION}`,
            'X-Philo-Timestamp': timestamp,
            'X-Philo-Signature': signPayload(config.secret, timestamp, body),
          },
          body,
          tuning,
        )
        if (status >= 200 && status < 300) return { ok: true, externalId: null }
        const retryable = status === 408 || status === 429 || status >= 500 || status < 200
        return { ok: false, error: `The gateway answered HTTP ${status}.`, retryable }
      } catch (error: unknown) {
        return {
          ok: false,
          error: `Could not reach the gateway: ${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        }
      }
    },
  }
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Whether an inbound request is the gateway's: the URL key, a fresh timestamp and the signature. */
export function verifyGatewayRequest(
  config: GatewaySettings,
  key: string,
  timestamp: string | undefined,
  signature: string | undefined,
  body: string,
  now = Date.now(),
): boolean {
  if (config.url === '' || config.key === '' || !same(key, config.key)) return false
  if (timestamp === undefined || signature === undefined || !/^\d{1,12}$/.test(timestamp)) return false
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false
  return same(signature, signPayload(config.secret, timestamp, body))
}

/** The gateway's JSON as the core reads it, or nothing when it is not one of the two shapes. */
export function readGatewayBody(raw: unknown, now = new Date()): ChannelInbound | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const body = raw as Record<string, unknown>
  const from = typeof body['from'] === 'string' ? body['from'].trim() : ''
  if (from === '' || from.length > 320) return undefined
  if (body['type'] === 'opt_out') return { kind: 'opt_out', from, receivedAt: now }
  if (body['type'] !== 'message') return undefined
  const text = typeof body['text'] === 'string' ? body['text'].slice(0, MAX_GATEWAY_TEXT) : ''
  const id = typeof body['id'] === 'string' && body['id'].trim() !== '' ? body['id'].trim().slice(0, 200) : undefined
  if (text.trim() === '' || id === undefined) return undefined
  const token = typeof body['token'] === 'string' ? body['token'] : undefined
  return { kind: 'message', from, text, externalId: id, receivedAt: now, token }
}
