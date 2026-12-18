/*
 * The core of conversion tracking — ADR-0015. A consumer of the change feed,
 * beside the live stream and webhooks: when a lead enters a stage a funnel's
 * connection reports, it works out the conversion once, from the few things it
 * may read, and hands it to the adapter in a batch. Best-effort and in memory,
 * like webhooks: a restart drops what is waiting. Each lead goes once per
 * connection and event, and never while it is on the opt-out list — ADR-0023.
 */

import { eq } from 'drizzle-orm'
import { isOpen } from '../db/index.ts'
import type { Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { leads } from '../db/schema.ts'
import type { ChangeEvent, ChangeFeed } from '../events/feed.ts'
import type { LeadRecord } from '../leads/service.ts'
import { isConsent, normalizeEmail, normalizePhone, sha256Hex } from './hashing.ts'
import type { Conversion, Fetch, SendContext, SendOutcome } from './provider.ts'
import { claimSend, isSuppressed, markSent, releaseSend, releaseUnsent } from './suppressions.ts'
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
 */
export async function buildConversion(
  db: Executor,
  target: ConversionTarget,
  lead: LeadRecord,
  eventName: string,
  change: { occurredAt: string },
  salt: string,
): Promise<Conversion | undefined> {
  const { provider } = target
  // The opt-out list beats everything, consent included — ADR-0023.
  if (await isSuppressed(db, lead.email, lead.phone, target.phoneCountryCode)) return undefined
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
  if (target.contactFields.includes('phone')) {
    const phone = normalizePhone(lead.phone, target.phoneCountryCode)
    if (phone !== undefined) phoneHash = sha256Hex(provider.normalizePhone?.(phone) ?? phone)
  }
  if (Object.keys(ids).length === 0 && emailHash === undefined && phoneHash === undefined) return undefined

  return {
    eventId: conversionEventId(target.id, lead.id, eventName),
    eventName,
    occurredAt: new Date(change.occurredAt),
    ids,
    emailHash,
    phoneHash,
    externalId: sha256Hex(`${salt}:${lead.id}`),
    consent: target.consentKey === '' ? undefined : true,
  }
}

/** The lead's contact details as they now stand, or undefined once it is erased. */
async function currentContact(db: Executor, id: number): Promise<{ email: string | null; phone: string | null } | undefined> {
  const [row] = await db.select({ email: leads.email, phone: leads.phone }).from(leads).where(eq(leads.id, id)).limit(1)
  return row
}

/** Reports stage entries to every enabled connection of the lead's funnel. Returns the stop. */
export function startConversionDelivery(
  ctx: PhiloTenantContext,
  feed: ChangeFeed,
  tuning: ConversionTuning = {},
): () => void {
  const { db } = ctx
  const context = sendContext(tuning)
  // Claims from before a restart belonged to a queue that is gone; new claims wait for that.
  const ready = releaseUnsent(db).catch((caught: unknown) => {
    console.error('could not release unsent conversion claims', caught)
  })
  const delays = tuning.retryDelaysMs ?? RETRY_DELAYS_MS
  const queues = new Map<number, Pending[]>()
  const timers = new Set<NodeJS.Timeout>()

  function later(fn: () => Promise<void>, ms: number) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!isOpen(db)) return
      fn().catch((caught: unknown) => console.error('conversion delivery failed', caught))
    }, ms)
    timer.unref()
    timers.add(timer)
  }

  async function release(connectionId: number, items: Pending[]): Promise<void> {
    try {
      for (const item of items) await releaseSend(db, connectionId, item.leadId, item.conversion.eventName)
    } catch (caught: unknown) {
      console.error('could not release a conversion send', caught)
    }
  }

  /**
   * What may still go: the lead not erased, not put on the opt-out list since,
   * and young enough for the platform to take. The rest is released.
   */
  async function stillSendable(target: ConversionTarget, items: Pending[]): Promise<Pending[]> {
    const oldest = Date.now() - target.provider.maxAgeMs
    const keep: Pending[] = []
    const drop: Pending[] = []
    for (const item of items) {
      const contact = await currentContact(db, item.leadId)
      const ok =
        item.conversion.occurredAt.getTime() > oldest &&
        contact !== undefined &&
        !(await isSuppressed(db, contact.email, contact.phone, target.phoneCountryCode))
      ;(ok ? keep : drop).push(item)
    }
    await release(target.id, drop)
    return keep
  }

  async function record(id: number, outcome: SendOutcome): Promise<void> {
    try {
      await recordOutcome(db, id, outcome.status, outcome.error)
    } catch (caught: unknown) {
      // A closed database at shutdown; the send itself already happened or not.
      console.error('could not record a conversion send', caught)
    }
  }

  async function send(connectionId: number, items: Pending[], retry: number): Promise<void> {
    // Re-read on every attempt: turned off, deleted or emptied since means it does not go.
    const target = await currentTarget(db, connectionId)
    if (target === undefined) return release(connectionId, items)
    const batch = await stillSendable(target, items)
    if (batch.length === 0) return
    const outcome = await target.provider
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
    await record(connectionId, outcome)
    if (outcome.ok) {
      try {
        for (const item of batch) await markSent(db, connectionId, item.leadId, item.conversion.eventName)
      } catch (caught: unknown) {
        console.error('could not record a conversion send', caught)
      }
      return countSent(db, connectionId, batch.length)
    }
    const delay = delays[retry]
    if (outcome.permanent || delay === undefined) return release(connectionId, batch)
    later(() => send(connectionId, batch, retry + 1), delay)
  }

  async function flush(connectionId: number): Promise<void> {
    const items = queues.get(connectionId) ?? []
    queues.delete(connectionId)
    const target = await currentTarget(db, connectionId)
    if (target === undefined) return release(connectionId, items)
    const sends: Promise<void>[] = []
    for (let start = 0; start < items.length; start += target.provider.maxBatch) {
      sends.push(send(connectionId, items.slice(start, start + target.provider.maxBatch), 0))
    }
    await Promise.all(sends)
  }

  function enqueue(connectionId: number, item: Pending) {
    const queue = queues.get(connectionId)
    if (queue !== undefined) return void queue.push(item)
    queues.set(connectionId, [item])
    later(() => flush(connectionId), tuning.batchWindowMs ?? BATCH_WINDOW_MS)
  }

  async function onChange(event: ChangeEvent): Promise<void> {
    if (event.type === 'lead.deleted') {
      // Erasure: nothing waiting about this lead goes. Retries check again, by id.
      const { leadId } = event.data
      for (const [id, queue] of queues) queues.set(id, queue.filter((item) => item.leadId !== leadId))
      return
    }
    if (event.type !== 'lead.created' && event.type !== 'lead.stage_changed') return
    const { lead } = event.data
    if (lead === undefined || lead.isSpam) return
    await ready
    const targets = await enabledTargets(db, lead.funnelId)
    if (targets.length === 0) return
    const salt = await externalIdSalt(db)
    for (const target of targets) {
      const eventName = target.stageEvents.get(lead.stageId)
      if (eventName === undefined) continue
      const conversion = await buildConversion(db, target, lead, eventName, event, salt)
      // Already sent, or on its way, for this connection and event: once is all — ADR-0023.
      if (conversion === undefined || !(await claimSend(db, target.id, lead.id, eventName))) countSkipped(db, target.id)
      else enqueue(target.id, { leadId: lead.id, conversion })
    }
  }

  const unsubscribe = feed.listen((event) => {
    onChange(event).catch((caught: unknown) => console.error('could not queue a conversion', caught))
  })
  return () => {
    unsubscribe()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    queues.clear()
  }
}

/** The settings screen's Test: one call, no retries, answered with how it went. */
export async function testConnection(ctx: PhiloTenantContext, target: ConversionTarget, tuning: ConversionTuning = {}): Promise<SendOutcome> {
  const outcome = await target.provider
    .test(target.config, target.secret, sendContext(tuning), [...target.stageEvents.values()])
    .catch((caught: unknown): SendOutcome => {
      const message = caught instanceof Error ? caught.message : String(caught)
      return { status: null, ok: false, permanent: false, error: message }
    })
  await recordOutcome(ctx.db, target.id, outcome.status, outcome.error)
  return outcome
}
