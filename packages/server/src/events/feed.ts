/*
 * What changed, for anyone listening — ADR-0010. Routes publish one event after
 * each committed change; the live stream and the webhook dispatcher consume
 * them. In memory, like the notification feed: one instance per business is one
 * process, and nothing here is the record of anything — the database is.
 */

import { randomUUID } from 'node:crypto'
import type { Principal } from '../auth/middleware.ts'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { leadMessages } from '../db/schema.ts'
import { findLead, type LeadRecord } from '../leads/service.ts'

export const CHANGE_TYPES = [
  'lead.created',
  'lead.updated',
  'lead.stage_changed',
  'lead.deleted',
  'funnel.changed',
  'lead.message',
  'lead.visited',
] as const
export type ChangeType = (typeof CHANGE_TYPES)[number]

/**
 * Who made the change, in the timeline's words: the credential behind the
 * request (`user:<id>`, `api_key:<id>`, `oauth:<client_id>`), or the form a
 * submission came through (`form:<form_key>`).
 */
export type ChangeActor = Principal['actor'] | `form:${string}` | `rule:${number}` | 'system'

const ACTOR_PATTERN = /^(?:user:\d+|api_key:\d+|oauth:.+|form:.+|rule:\d+|system)$/

/** A stored actor string (a message's `actor`) as a change actor; anything unrecognised is `system`. */
export function toChangeActor(raw: string): ChangeActor {
  return ACTOR_PATTERN.test(raw) ? (raw as ChangeActor) : 'system'
}

export interface StageRef {
  id: number
  name: string
  funnelId: number
}

/**
 * `lead.message`'s view of a message — ADR-0019, "Changes and reply
 * notifications". Metadata only: no subject, body or address.
 */
export interface MessageRef {
  id: number
  direction: 'in' | 'out'
  kind: 'composed' | 'stage_email' | 'reply' | 'imported'
  status: 'received' | 'sent'
  /** Inbound: an auto-reply or bulk mail. */
  auto: boolean
  /** When it was sent or received. */
  at: string
}

/**
 * `lead.visited`'s view of a visit a known lead started on the operator's
 * site — ADR-0037. Path and referrer host only, as stored.
 */
export interface VisitRef {
  id: number
  landingPath: string
  referrerHost: string | null
  startedAt: string
  /** True for the first visit in 24 hours, the one people are told about. */
  alert: boolean
}

export interface ChangeEvent {
  /** Unique per event, so a receiver can drop a retried delivery it already handled. */
  id: string
  type: ChangeType
  occurredAt: string
  /**
   * Who made it — so a receiver that writes back can recognise its own
   * changes, and an integration can tell a person from an agent.
   */
  actor: ChangeActor
  /** The funnel the change happened in — for a moved lead, the one it is in now. */
  funnelId: number
  data: {
    /** Every lead event but `lead.deleted`, which carries only `leadId`. */
    lead?: LeadRecord
    leadId?: number
    /** `lead.stage_changed` only: where it was. May be in another funnel. */
    from?: StageRef
    /** `lead.message` only, beside `leadId`. */
    message?: MessageRef
    /** `lead.visited` only, beside `leadId` — ADR-0037. */
    visit?: VisitRef
  }
}

/** True when the event is about `funnelId` — including a lead leaving it. */
export function touchesFunnel(event: ChangeEvent, funnelId: number): boolean {
  return event.funnelId === funnelId || event.data.from?.funnelId === funnelId
}

type Listener = (event: ChangeEvent) => void

export class ChangeFeed {
  readonly #listeners = new Set<Listener>()

  /** Returns the unsubscribe. */
  listen(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  publish(type: ChangeType, funnelId: number, actor: ChangeActor, data: ChangeEvent['data'] = {}): void {
    const event: ChangeEvent = { id: randomUUID(), type, occurredAt: new Date().toISOString(), actor, funnelId, data }
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch (error: unknown) {
        console.error('change feed listener failed', error)
      }
    }
  }

  /**
   * A lead event, with the lead as it now stands. Quarantined leads are not
   * announced — ADR-0010 — and neither is one that vanished in between.
   */
  async publishLead(
    db: Db,
    type: Exclude<ChangeType, 'lead.deleted' | 'funnel.changed' | 'lead.message' | 'lead.visited'>,
    leadId: number,
    actor: ChangeActor,
    from?: StageRef,
  ): Promise<void> {
    const lead = await findLead(db, leadId)
    if (lead === undefined || lead.isSpam) return
    this.publish(type, lead.funnelId, actor, from === undefined ? { lead } : { lead, from })
  }

  /**
   * `lead.message` for a stored message that is `received` or `sent` on a
   * lead outside the quarantine — ADR-0019. Anything else publishes nothing.
   * `actor` defaults to the message's own. Answers the actor it was
   * published as, or undefined when it was not.
   */
  async publishMessage(db: Db, messageId: number, actor?: ChangeActor): Promise<ChangeActor | undefined> {
    const [row] = await db.select().from(leadMessages).where(eq(leadMessages.id, messageId)).limit(1)
    if (row === undefined || row.leadId === null) return undefined
    if (row.status !== 'received' && row.status !== 'sent') return undefined
    const lead = await findLead(db, row.leadId)
    if (lead === undefined || lead.isSpam) return undefined
    const message: MessageRef = {
      id: row.id,
      direction: row.direction,
      kind: row.kind,
      status: row.status,
      auto: row.auto,
      at: (row.sentAt ?? row.createdAt).toISOString(),
    }
    const by = actor ?? toChangeActor(row.actor)
    this.publish('lead.message', lead.funnelId, by, { leadId: lead.id, message })
    return by
  }

  /**
   * After messages were stored on one lead: `lead.message` for each, then
   * one `lead.updated` if any was published. Never throws — the mail is
   * already committed, and a listener's trouble is not the sender's.
   */
  async publishMessages(db: Db, leadId: number, messageIds: readonly number[], actor?: ChangeActor): Promise<void> {
    try {
      let by: ChangeActor | undefined
      for (const id of messageIds) by = (await this.publishMessage(db, id, actor)) ?? by
      if (by !== undefined) await this.publishLead(db, 'lead.updated', leadId, by)
    } catch (error: unknown) {
      console.error(`lead ${leadId}: could not publish its messages`, error)
    }
  }

  get listenerCount(): number {
    return this.#listeners.size
  }
}
