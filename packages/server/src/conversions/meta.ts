/*
 * Meta's Conversions API — ADR-0015, the first adapter. Events go to a dataset
 * (pixel) as the CRM integration describes them: `action_source:
 * "system_generated"`, `custom_data.event_source: "crm"`, one event per stage
 * a lead enters, matched by Meta's lead id, its click id (`fbc`) and hashed
 * email. A website lead's first event is the pixel's own `Lead` instead, sent
 * as a website event with the pixel's event id so Meta counts the submit once
 * — ADR-0026. No phone hash is ever sent to Meta (ADR-0026).
 */

import { err, ok, type Result } from '../result.ts'
import { sha256Hex } from './hashing.ts'
import type { Conversion, ConversionProvider, SendContext, SendOutcome } from './provider.ts'

/**
 * The Graph API version events are sent to. Meta supports each for at least two
 * years; move it forward in an ordinary PR before it is retired.
 */
export const META_GRAPH_VERSION = 'v26.0'
const GRAPH = 'https://graph.facebook.com'

export interface MetaConfig {
  datasetId: string
  /** Sent as `test_event_code` while set, so events show in Events Manager's Test Events tab. */
  testEventCode: string
}

export interface MetaSecret {
  accessToken: string
}

export const MAX_EVENT_NAME_LENGTH = 100
const MAX_TEST_EVENT_CODE_LENGTH = 50
const MAX_ACCESS_TOKEN_LENGTH = 1_000
/** Stored per attempt; enough to say what went wrong, not a copy of the response. */
const MAX_ERROR_LENGTH = 300

/** The standard event Meta's pixel fires for a form submit, and a website lead's first server event — ADR-0026. */
export const META_LEAD_EVENT = 'Lead'
/**
 * The first stage's event name before ADR-0026. Retired: a connection that still
 * names it sends `Lead`, and saving the connection writes `Lead`.
 */
export const RETIRED_LEAD_EVENT = 'CRMLead'

/** The CRM integration's marker, on every event that is not a website event. */
const CRM_CUSTOM_DATA = { event_source: 'crm', lead_event_source: 'Philo' } as const

/**
 * Graph error codes that mean "later", not "never": unknown and service
 * errors, and the rate limits. Any other refusal in the 4xx range is permanent.
 */
const TRANSIENT_GRAPH_CODES = new Set([1, 2, 4, 17, 32, 341, 613])

function graphError(body: unknown): { message: string; code: number | undefined } | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return undefined
  const { message, code, error_user_msg: userMessage } = error as Record<string, unknown>
  const text = typeof userMessage === 'string' ? userMessage : typeof message === 'string' ? message : 'Graph API error'
  return { message: text, code: typeof code === 'number' ? code : undefined }
}

async function call(url: string, init: RequestInit, context: SendContext): Promise<SendOutcome> {
  let response: Response
  try {
    response = await context.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(context.timeoutMs) })
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught)
    return { status: null, ok: false, permanent: false, error: message.slice(0, MAX_ERROR_LENGTH) }
  }
  const text = await response.text().catch(() => '')
  if (response.ok) return { status: response.status, ok: true, permanent: false, error: null }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  const error = graphError(body)
  const status = response.status
  const transient =
    status === 429 || status >= 500 || (error?.code !== undefined && TRANSIENT_GRAPH_CODES.has(error.code))
  return {
    status,
    ok: false,
    permanent: !transient,
    error: (error === undefined ? `HTTP ${status}` : `HTTP ${status}: ${error.message}`).slice(0, MAX_ERROR_LENGTH),
  }
}

/**
 * One event on the wire. `user_data` never carries `ph`: the core does not hash
 * a phone for Meta (`sendsPhone`), and a phone hash handed in anyway is dropped
 * here too — ADR-0026.
 */
export function toEvent(conversion: Conversion): Record<string, unknown> {
  const userData: Record<string, unknown> = { external_id: [conversion.externalId] }
  const leadId = conversion.ids['lead_id']
  // A placeholder, swapped for the bare digits once serialized: see `serialize`.
  if (leadId !== undefined) userData['lead_id'] = `${LEAD_ID_MARK}${leadId}${LEAD_ID_MARK}`
  const fbc = conversion.ids['fbc']
  if (fbc !== undefined) userData['fbc'] = fbc
  if (conversion.emailHash !== undefined) userData['em'] = [conversion.emailHash]
  const event: Record<string, unknown> = {
    event_name: conversion.eventName,
    event_time: Math.floor(conversion.occurredAt.getTime() / 1000),
    event_id: conversion.eventId,
  }
  const { website } = conversion
  if (website === undefined) {
    return { ...event, action_source: 'system_generated', user_data: userData, custom_data: { ...CRM_CUSTOM_DATA } }
  }
  // A website event: Meta requires the page and the user agent, and recommends the address.
  userData['client_user_agent'] = website.clientUserAgent
  if (website.clientIpAddress !== undefined) userData['client_ip_address'] = website.clientIpAddress
  return { ...event, action_source: 'website', event_source_url: website.eventSourceUrl, user_data: userData }
}

/** Example data only, for the Test button with a test code: never a real lead. */
export const TEST_EMAIL = 'test@example.test'
export const TEST_SOURCE_URL = 'https://example.test/'
export const TEST_USER_AGENT = 'Mozilla/5.0 (compatible; Philo test event)'

/** The test payload: a website `Lead` built from example data, by the same code as a real one. */
export function testLeadEvent(now: Date): Record<string, unknown> {
  return toEvent({
    eventId: `philo-test-${now.getTime()}`,
    eventName: META_LEAD_EVENT,
    occurredAt: now,
    ids: {},
    emailHash: sha256Hex(TEST_EMAIL),
    externalId: sha256Hex('philo-test'),
    website: { eventSourceUrl: TEST_SOURCE_URL, clientUserAgent: TEST_USER_AGENT },
  })
}

/**
 * Meta wants `lead_id` as a JSON integer, and a 16- or 17-digit lead id is past
 * what a JS number holds exactly, so `Number()` would send a different lead. The
 * id is carried as a marked string and written into the JSON as its digits.
 * `normalizeId` has already checked it is 15 to 17 digits, so nothing else can
 * be written there.
 */
const LEAD_ID_MARK = '\u0000philo-lead-id\u0000'
const LEAD_ID_PLACEHOLDER = /"\\u0000philo-lead-id\\u0000(\d{15,17})\\u0000philo-lead-id\\u0000"/g

export function serialize(body: Record<string, unknown>): string {
  return JSON.stringify(body).replace(LEAD_ID_PLACEHOLDER, '$1')
}

function eventsUrl(config: MetaConfig): string {
  return `${GRAPH}/${META_GRAPH_VERSION}/${config.datasetId}/events`
}

function post(config: MetaConfig, secret: MetaSecret, data: Record<string, unknown>[], context: SendContext) {
  const body: Record<string, unknown> = { data, access_token: secret.accessToken }
  if (config.testEventCode !== '') body['test_event_code'] = config.testEventCode
  return call(eventsUrl(config), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: serialize(body),
  }, context)
}

export const metaProvider: ConversionProvider<MetaConfig, MetaSecret> = {
  id: 'meta',
  idTypes: ['lead_id', 'fbc'],
  maxBatch: 1_000,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  websiteEventName: META_LEAD_EVENT,
  sendsPhone: false,

  parseConfig(raw): Result<MetaConfig, 'invalid_config'> {
    const { datasetId, testEventCode = '' } = raw
    if (typeof datasetId !== 'string' || !/^\d{1,20}$/.test(datasetId.trim())) return err('invalid_config')
    if (typeof testEventCode !== 'string') return err('invalid_config')
    const code = testEventCode.trim()
    if (code.length > MAX_TEST_EVENT_CODE_LENGTH || !/^[A-Za-z0-9_-]*$/.test(code)) return err('invalid_config')
    return ok({ datasetId: datasetId.trim(), testEventCode: code })
  },

  parseSecret(raw): Result<MetaSecret, 'invalid_secret'> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_secret')
    const { accessToken } = raw as Record<string, unknown>
    if (typeof accessToken !== 'string') return err('invalid_secret')
    const token = accessToken.trim()
    if (token === '' || token.length > MAX_ACCESS_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) return err('invalid_secret')
    return ok({ accessToken: token })
  },

  accountOf: (config) => config.datasetId,

  defaultEventName: (stageName) => stageName.trim().slice(0, MAX_EVENT_NAME_LENGTH),

  normalizeEventName(raw) {
    const name = raw.trim()
    // eslint-disable-next-line no-control-regex
    if (name === '' || name.length > MAX_EVENT_NAME_LENGTH || /[\x00-\x1f\x7f]/.test(name)) return undefined
    return name === RETIRED_LEAD_EVENT ? META_LEAD_EVENT : name
  },

  normalizeId(type, raw) {
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) raw = String(raw)
    if (typeof raw !== 'string') return undefined
    const value = raw.trim()
    // The Instant Forms `leadgen_id`. Meta rejects the whole event for a malformed one.
    if (type === 'lead_id') return /^\d{15,17}$/.test(value) ? value : undefined
    // `fb.<subdomain index>.<creation time>.<fbclid>`.
    if (type === 'fbc') return /^fb\.\d\.\d{10,13}\.[A-Za-z0-9_-]{1,500}$/.test(value) ? value : undefined
    return undefined
  },

  // A site without Meta's pixel has no `fbc` cookie to post, but the ad click
  // still put `fbclid` on the landing URL. Meta's format, with the time Philo
  // first saw it — ADR-0018. Subdomain index 1: the site's registrable domain.
  idsFromAttribution(attribution, filedAt) {
    return attribution.fbclid === undefined ? {} : { fbc: `fb.1.${filedAt.getTime()}.${attribution.fbclid}` }
  },

  send(conversions, config, secret, context) {
    return post(config, secret, conversions.map(toEvent), context)
  },

  test(config, secret, context) {
    if (config.testEventCode === '') {
      // No test code: a real event would count. Check the token can read the dataset instead.
      const url = `${GRAPH}/${META_GRAPH_VERSION}/${config.datasetId}?fields=id`
      return call(url, { method: 'GET', headers: { Authorization: `Bearer ${secret.accessToken}` } }, context)
    }
    // With a test code the event lands in the Test Events tab and never counts.
    return post(config, secret, [testLeadEvent(new Date())], context)
  },
}
