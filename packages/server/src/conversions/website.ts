/*
 * The browser side of a website lead — ADR-0026. A platform that also has a
 * browser tag on the operator's site (Meta's pixel) counts a form submit once
 * when the server's event carries the same name and event id as the tag's, and
 * takes a server event as a website event only with the page it happened on
 * and the browser that sent it.
 *
 * So intake keeps four values for a lead whose funnel reports its first stage
 * as that event: the event id the form sent, the page (scheme, host and path
 * only), the user agent and the caller's public address. The two keys the form
 * sends are taken out of the lead's `fields` whether or not any of this is kept
 * (intake/payload.ts, mapSubmission). Dispatch takes them
 * when the lead's first event is worked out, and they are deleted then. They
 * go with the lead on erasure, never reach the API, webhooks or the timeline,
 * and are never logged.
 */

import { isIP } from 'node:net'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { conversionWebsiteContexts } from '../db/schema.ts'
import { enabledTargets } from './service.ts'

/** The browser tag's event id for this submit, so the platform counts it once. */
export const EVENT_ID_INTAKE_KEY = 'event_id'
/** The full URL of the page the form was on. Only its scheme, host and path are kept. */
export const PAGE_URL_INTAKE_KEY = 'page_url'

export const MAX_EVENT_ID_LENGTH = 100
export const MAX_SOURCE_URL_LENGTH = 2_048
export const MAX_USER_AGENT_LENGTH = 1_000

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/

export interface WebsiteContext {
  eventId: string | null
  eventSourceUrl: string | null
  clientUserAgent: string | null
  clientIpAddress: string | null
}

/**
 * The submitted event id as sent, or undefined when it is not one: not a
 * string, blank, past the bound, or holding a control character. Not trimmed,
 * because it must equal the browser tag's id to the character.
 */
export function parseEventId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.trim() === '' || raw.length > MAX_EVENT_ID_LENGTH || CONTROL.test(raw)) return undefined
  return raw
}

/**
 * An http(s) URL reduced to scheme, host and path: no credentials, query or
 * fragment, which is where a URL carries personal data. Undefined for anything
 * else, the `null` origin and `*` included.
 */
export function sourceUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text === '' || text.length > MAX_SOURCE_URL_LENGTH || CONTROL.test(text)) return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const reduced = `${url.origin}${url.pathname}`
  return reduced.length > MAX_SOURCE_URL_LENGTH ? undefined : reduced
}

export function parseUserAgent(raw: string | undefined): string | undefined {
  const text = raw?.trim()
  if (text === undefined || text === '' || text.length > MAX_USER_AGENT_LENGTH || CONTROL.test(text)) return undefined
  return text
}

/** What a submission's request says, as intake read it. */
export interface WebsiteRequest {
  /** The submission's `event_id`, as sent. */
  eventId: unknown
  /** The submission's `page_url`, as sent. */
  pageUrl: unknown
  userAgent?: string | undefined
  referer?: string | undefined
  origin?: string | undefined
  /** The form's allowed origins, in their stored order. */
  allowedOrigins: readonly string[]
  /** The caller's public address, from `publicClientAddress`. */
  clientAddress?: string | undefined
}

/**
 * The context for a submission. The page is `page_url`, else the `Referer`,
 * else the `Origin`, else the form's first allowed origin; a value that does
 * not parse falls through to the next. An invalid event id is no event id.
 */
export function captureWebsiteContext(request: WebsiteRequest): WebsiteContext {
  const page =
    sourceUrl(request.pageUrl) ??
    sourceUrl(request.referer) ??
    sourceUrl(request.origin) ??
    request.allowedOrigins.map(sourceUrl).find((url) => url !== undefined)
  const address = request.clientAddress
  return {
    eventId: parseEventId(request.eventId) ?? null,
    eventSourceUrl: page ?? null,
    clientUserAgent: parseUserAgent(request.userAgent) ?? null,
    clientIpAddress: address !== undefined && isIP(address) !== 0 ? address : null,
  }
}

/**
 * Whether a lead filed into `stageId` of `funnelId` will have its first event
 * reported as a website event by some enabled connection, so the context is
 * worth keeping at all.
 */
export function wantsWebsiteContext(db: Db, funnelId: number, stageId: number): boolean {
  return enabledTargets(db, funnelId).some((target) => {
    const name = target.provider.websiteEventName
    return name !== undefined && target.stageEvents.get(stageId) === name
  })
}

export function storeWebsiteContext(db: Pick<Db, 'insert'>, leadId: number, context: WebsiteContext): void {
  db.insert(conversionWebsiteContexts).values({ leadId, ...context }).onConflictDoNothing().run()
}

/** The lead's context, deleted as it is read: it serves the first event and nothing after. */
export function takeWebsiteContext(db: Db, leadId: number): WebsiteContext | undefined {
  const [row] = db
    .delete(conversionWebsiteContexts)
    .where(eq(conversionWebsiteContexts.leadId, leadId))
    .returning({
      eventId: conversionWebsiteContexts.eventId,
      eventSourceUrl: conversionWebsiteContexts.eventSourceUrl,
      clientUserAgent: conversionWebsiteContexts.clientUserAgent,
      clientIpAddress: conversionWebsiteContexts.clientIpAddress,
    })
    .all()
  return row
}
