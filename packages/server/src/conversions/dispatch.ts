/*
 * The core of conversion tracking — ADR-0015. A consumer of the change feed,
 * beside the live stream and webhooks: when a lead enters a stage a funnel's
 * connection reports, it works out the conversion once, from the few things it
 * may read, and hands it to the adapter in a batch. Best-effort and in memory,
 * like webhooks: a restart drops what is waiting. Each lead goes once per
 * connection and event, and never while it is on the opt-out list — ADR-0023.
 */

import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { leads } from '../db/schema.ts'
import type { ChangeEvent, ChangeFeed } from '../events/feed.ts'
import type { LeadRecord } from '../leads/service.ts'
import { isConsent, normalizeEmail, normalizePhone, sha256Hex } from './hashing.ts'
import type { Conversion, Fetch, SendContext, SendOutcome } from './provider.ts'
import { claimSend, isSuppressed, markSent, releaseSend, releaseUnsent } from './suppressions.ts'
import { takeWebsiteContext, type WebsiteContext } from './website.ts'
import {
  countSent,
  countSkipped,
  currentTarget,
  enabledTargets,
  externalIdSalt,
  recordOutcome,
  type ConversionTarget,
} from './service.ts'

export interface ConversionTuning {
  fetch?: Fetch | undefined
  timeoutMs?: number | undefined
  /** Waits before each retry; its length is how many retries there are. */
  retryDelaysMs?: readonly number[] | undefined
  /** How long conversions for one connection are gathered before they go as one batch. */
  batchWindowMs?: number | undefined
}

const TIMEOUT_MS = 10_000
const RETRY_DELAYS_MS = [10_000, 60_000] as const
const BATCH_WINDOW_MS = 5_000

interface Pending {
  leadId: number
  conversion: Conversion
}

/** Stable per connection, lead and event, so the platform drops a resend — ADR-0023. */
export function conversionEventId(connectionId: number, leadId: number, eventName: string): string {
  return `philo-${leadId}-${sha256Hex(`${connectionId}:${eventName}`).slice(0, 16)}`
}

export function sendContext(tuning: ConversionTuning): SendContext {
  return { fetch: tuning.fetch ?? ((url, init) => fetch(url, init)), timeoutMs: tuning.timeoutMs ?? TIMEOUT_MS }
}

/**
 * The conversion for `lead` entering its stage, or undefined when the rules say
 * it must not go: on the opt-out list, no consent, no id the platform issued
 * while one is required, or nothing left to match on. Reads the platform ids
 * (from the named intake keys and the captured click ids), the email, the
 * phone and the consent answer, and nothing else about the lead.
 *
 * `website` is what intake kept from the browser, handed in only for the
 * lead's first event — ADR-0026. When the event is the platform's website
 * event, its event id is the browser tag's (else the stable one), and it goes
 * as a website event if both the page and the user agent are known; without
 * them it goes as a CRM event under the same name.
 */
export function buildConversion(
  db: Db,
  target: ConversionTarget,
  lead: LeadRecord,
  eventName: string,
  change: { occurredAt: string },
  salt: string,
  website?: WebsiteContext,
): Conversion | undefined {
  const { provider } = target
  // The opt-out list beats everything, consent included — ADR-0023.
  if (isSuppressed(db, lead.email, lead.phone, target.phoneCountryCode)) return undefined
  if (target.consentKey !== '' && !isConsent(lead.fields[target.consentKey])) return undefined

  const ids: Record<string, string> = {}
  for (const [type, key] of Object.entries(target.clickIdKeys)) {
    const value = provider.normalizeId(type, lead.fields[key])
    if (value !== undefined) ids[type] = value
  }
  // Click ids captured at intake, for a type the intake keys gave nothing for — ADR-0018.
  const derived = provider.idsFromAttribution?.(lead.attribution, new Date(lead.createdAt)) ?? {}
  for (const [type, raw] of Object.entries(derived)) {
    if (ids[type] !== undefined || !provider.idTypes.includes(type)) continue
    const value = provider.normalizeId(type, raw)
    if (value !== undefined) ids[type] = value
  }
  if (target.requirePlatformId && Object.keys(ids).length === 0) return undefined

  let emailHash: string | undefined
  let phoneHash: string | undefined
  // Only the identifiers the connection lists are even read — ADR-0023.
  if (target.contactFields.includes('email')) {
    const email = normalizeEmail(lead.email)
    if (email !== undefined) emailHash = sha256Hex(provider.normalizeEmail?.(email) ?? email)
  }
  // A platform that is never sent a phone never has one read — ADR-0026.
  if (target.contactFields.includes('phone') && provider.sendsPhone !== false) {
    const phone = normalizePhone(lead.phone, target.phoneCountryCode)
    if (phone !== undefined) phoneHash = sha256Hex(provider.normalizePhone?.(phone) ?? phone)
  }
  if (Object.keys(ids).length === 0 && emailHash === undefined && phoneHash === undefined) return undefined

  const site = website !== undefined && eventName === provider.websiteEventName ? website : undefined
  const { eventSourceUrl, clientUserAgent, clientIpAddress } = site ?? {}
  return {
    eventId: site?.eventId ?? conversionEventId(target.id, lead.id, eventName),
    eventName,
    occurredAt: new Date(change.occurredAt),
    ids,
    emailHash,
    phoneHash,
    externalId: sha256Hex(`${salt}:${lead.id}`),
    consent: target.consentKey === '' ? undefined : true,
    website:
      eventSourceUrl == null || clientUserAgent == null
        ? undefined
        : { eventSourceUrl, clientUserAgent, clientIpAddress: clientIpAddress ?? undefined },
  }
}

/** The lead's contact details as they now stand, or undefined once it is erased. */
function currentContact(db: Db, id: number): { email: string | null; phone: string | null } | undefined {
  const [row] = db.select({ email: leads.email, phone: leads.phone }).from(leads).where(eq(leads.id, id)).limit(1).all()
  return row
}

/** Reports stage entries to every enabled connection of the lead's funnel. Returns the stop. */
export function startConversionDelivery(db: Db, feed: ChangeFeed, tuning: ConversionTuning = {}): () => void {
  const context = sendContext(tuning)
  // Claims from before a restart belonged to a queue that is gone.
  releaseUnsent(db)
  const delays = tuning.retryDelaysMs ?? RETRY_DELAYS_MS
  const queues = new Map<number, Pending[]>()
  const timers = new Set<NodeJS.Timeout>()

  function later(fn: () => void, ms: number) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (db.$client.open) fn()
    }, ms)
    timer.unref()
    timers.add(timer)
  }

  function release(connectionId: number, items: Pending[]) {
    try {
      for (const item of items) releaseSend(db, connectionId, item.leadId, item.conversion.eventName)
    } catch (caught: unknown) {
      console.error('could not release a conversion send', caught)
    }
  }

  /**
   * What may still go: the lead not erased, not put on the opt-out list since,
   * and young enough for the platform to take. The rest is released.
   */
  function stillSendable(target: ConversionTarget, items: Pending[]): Pending[] {
    const oldest = Date.now() - target.provider.maxAgeMs
    const keep: Pending[] = []
    const drop: Pending[] = []
    for (const item of items) {
      const contact = currentContact(db, item.leadId)
      const ok =
        item.conversion.occurredAt.getTime() > oldest &&
        contact !== undefined &&
        !isSuppressed(db, contact.email, contact.phone, target.phoneCountryCode)
      ;(ok ? keep : drop).push(item)
    }
    release(target.id, drop)
    return keep
  }

  function record(id: number, outcome: SendOutcome) {
    try {
      recordOutcome(db, id, outcome.status, outcome.error)
    } catch (caught: unknown) {
      // A closed database at shutdown; the send itself already happened or not.
      console.error('could not record a conversion send', caught)
    }
  }

  function send(connectionId: number, items: Pending[], retry: number) {
    // Re-read on every attempt: turned off, deleted or emptied since means it does not go.
    const target = currentTarget(db, connectionId)
    if (target === undefined) return release(connectionId, items)
    const batch = stillSendable(target, items)
    if (batch.length === 0) return
    void target.provider
      .send(
        batch.map((item) => item.conversion),
        target.config,
        target.secret,
        context,
      )
      .catch((caught: unknown): SendOutcome => {
        const message = caught instanceof Error ? caught.message : String(caught)
        return { status: null, ok: false, permanent: false, error: message }
      })
      .then((outcome) => {
        record(connectionId, outcome)
        if (outcome.ok) {
          try {
            for (const item of batch) markSent(db, connectionId, item.leadId, item.conversion.eventName)
          } catch (caught: unknown) {
            console.error('could not record a conversion send', caught)
          }
          return countSent(db, connectionId, batch.length)
        }
        const delay = delays[retry]
        if (outcome.permanent || delay === undefined) return release(connectionId, batch)
        later(() => send(connectionId, batch, retry + 1), delay)
      })
  }

  function flush(connectionId: number) {
    const items = queues.get(connectionId) ?? []
    queues.delete(connectionId)
    const target = currentTarget(db, connectionId)
    if (target === undefined) return release(connectionId, items)
    for (let start = 0; start < items.length; start += target.provider.maxBatch) {
      send(connectionId, items.slice(start, start + target.provider.maxBatch), 0)
    }
  }

  function enqueue(connectionId: number, item: Pending) {
    const queue = queues.get(connectionId)
    if (queue !== undefined) return void queue.push(item)
    queues.set(connectionId, [item])
    later(() => flush(connectionId), tuning.batchWindowMs ?? BATCH_WINDOW_MS)
  }

  function onChange(event: ChangeEvent) {
    if (event.type === 'lead.deleted') {
      // Erasure: nothing waiting about this lead goes. Retries check again, by id.
      const { leadId } = event.data
      for (const [id, queue] of queues) queues.set(id, queue.filter((item) => item.leadId !== leadId))
      return
    }
    if (event.type !== 'lead.created' && event.type !== 'lead.stage_changed') return
    const { lead } = event.data
    if (lead === undefined || lead.isSpam) return
    // Kept by intake for the first event only, so taken (and deleted) here whatever happens next — ADR-0026.
    const website = event.type === 'lead.created' ? takeWebsiteContext(db, lead.id) : undefined
    const targets = enabledTargets(db, lead.funnelId)
    if (targets.length === 0) return
    const salt = externalIdSalt(db)
    for (const target of targets) {
      const eventName = target.stageEvents.get(lead.stageId)
      if (eventName === undefined) continue
      const conversion = buildConversion(db, target, lead, eventName, event, salt, website)
      // Already sent, or on its way, for this connection and event: once is all — ADR-0023.
      if (conversion === undefined || !claimSend(db, target.id, lead.id, eventName)) countSkipped(db, target.id)
      else enqueue(target.id, { leadId: lead.id, conversion })
    }
  }

  const unsubscribe = feed.listen(onChange)
  return () => {
    unsubscribe()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    queues.clear()
  }
}

/** The settings screen's Test: one call, no retries, answered with how it went. */
export async function testConnection(db: Db, target: ConversionTarget, tuning: ConversionTuning = {}): Promise<SendOutcome> {
  const outcome = await target.provider
    .test(target.config, target.secret, sendContext(tuning), [...target.stageEvents.values()])
    .catch((caught: unknown): SendOutcome => {
      const message = caught instanceof Error ? caught.message : String(caught)
      return { status: null, ok: false, permanent: false, error: message }
    })
  recordOutcome(db, target.id, outcome.status, outcome.error)
  return outcome
}
