/*
 * What an ad platform adapter is — ADR-0015. The core decides which leads go
 * out and what may be read about them; an adapter only knows its platform's
 * credentials, wire format and normalization quirks. It is never handed a
 * plaintext email or phone, a name, `details` or a field value.
 */

import type { Attribution } from '../intake/attribution.ts'
import type { Result } from '../result.ts'

/** One conversion, as the core hands it to an adapter. Everything personal in it is already hashed. */
export interface Conversion {
  /**
   * Stable per connection, lead and event, so the platform drops a resend —
   * ADR-0023. A website event uses the browser tag's id for the same submit
   * instead, when the form sent one — ADR-0026.
   */
  eventId: string
  eventName: string
  occurredAt: Date
  /** The platform's own ids for the lead, by id type, already checked by `normalizeId`. */
  ids: Record<string, string>
  /** SHA-256 hex of the normalized email, when it may be sent. */
  emailHash?: string | undefined
  /** SHA-256 hex of the phone in E.164 digits, when it may be sent. */
  phoneHash?: string | undefined
  /** SHA-256 hex of the instance salt and the lead id: ties a lead's conversions together. */
  externalId: string
  /** The lead's consent answer, when the connection names a consent key. */
  consent?: boolean | undefined
  /**
   * Set when this is the lead's first event sent as a website event — ADR-0026:
   * what the browser said at intake. Personal data; never logged. Absent, the
   * event is the platform's CRM kind.
   */
  website?: WebsiteFacts | undefined
}

/** A website event's required page and browser, and the caller's address when known. */
export interface WebsiteFacts {
  eventSourceUrl: string
  clientUserAgent: string
  clientIpAddress?: string | undefined
}

export interface SendOutcome {
  /** Null when there was no HTTP answer at all. */
  status: number | null
  ok: boolean
  /** A failure a retry cannot fix — a revoked token, a malformed id. Not retried. */
  permanent: boolean
  error: string | null
}

/** How an adapter reaches its platform. Tests substitute their own. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface SendContext {
  fetch: Fetch
  timeoutMs: number
}

export interface ConversionProvider<Config = Record<string, unknown>, Secret = Record<string, unknown>> {
  readonly id: string
  /** The kinds of platform-issued id a connection may map to intake keys. */
  readonly idTypes: readonly string[]
  readonly maxBatch: number
  /** A conversion older than this cannot be sent, so a retry past it is dropped. */
  readonly maxAgeMs: number
  /**
   * The event the platform's browser tag fires for a form submit (Meta: `Lead`).
   * When a lead's first stage is reported under this name, its first event goes
   * as a website event, deduplicated against the tag — ADR-0026. Undefined: the
   * platform has none, and every event is a CRM event.
   */
  readonly websiteEventName?: string
  /**
   * False when the platform is never sent a phone hash, whatever a connection's
   * `contactFields` say (Meta, ADR-0026). Default true.
   */
  readonly sendsPhone?: boolean
  /**
   * Checks and normalizes the non-secret settings, merged over what is stored.
   * Answers an error code for the caller to show.
   */
  parseConfig(raw: Record<string, unknown>): Result<Config, 'invalid_config'>
  parseSecret(raw: unknown): Result<Secret, 'invalid_secret'>
  /** Which account the credentials belong to. When it changes, stored credentials are cleared. */
  accountOf(config: Config): string
  /** A stage's event name when the connection gives none. */
  defaultEventName(stageName: string): string
  /** The normalized name, or undefined when the platform would refuse it. */
  normalizeEventName(raw: string): string | undefined
  /** The normalized id, or undefined when it is not one the platform issues. Never sent if undefined. */
  normalizeId(type: string, raw: unknown): string | undefined
  /**
   * Ids this platform builds from the click ids captured in the lead's
   * attribution — ADR-0018 — by id type, before `normalizeId`. Used only for a
   * type the connection's intake keys gave no valid id for. `filedAt` is when
   * the lead was filed, which is when Philo first saw the click id.
   */
  idsFromAttribution?(attribution: Attribution, filedAt: Date): Record<string, string>
  /** A stricter email normalization the platform defines, applied after the core's, before hashing. */
  normalizeEmail?(email: string): string
  /**
   * The platform's form of the core's E.164 digits (Google wants the `+`),
   * applied before hashing — ADR-0021.
   */
  normalizePhone?(digits: string): string
  /** Who the stored credentials sign in as, safe to show beside the connection (never the secret itself). */
  credentialLabel?(secret: Secret): string
  /**
   * Whether these credentials can send yet. Default: any the adapter parses.
   * Google's sign-in has a client secret before it has a refresh token — ADR-0021.
   */
  canSend?(config: Config, secret: Secret): boolean
  /** Asks the platform to forget credentials Philo is dropping. Best effort; failures are ignored. */
  revoke?(secret: Secret, context: SendContext): Promise<void>
  send(conversions: Conversion[], config: Config, secret: Secret, context: SendContext): Promise<SendOutcome>
  /**
   * The settings screen's Test: the platform's test event where it has one, else a credentials check.
   * `eventNames` are the connection's reported events (Google checks its conversion actions).
   */
  test(config: Config, secret: Secret, context: SendContext, eventNames?: readonly string[]): Promise<SendOutcome>
}
