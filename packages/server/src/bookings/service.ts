import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { recordAgentEvent } from '../agent-events/log.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import { bookings, bookingTypes, leadEvents, leads, stages, users } from '../db/schema.ts'
import { createLead, findLead, moveLeadInTx, setNextStepInTx } from '../leads/service.ts'
import { ensureReplyToken, leadIdForToken } from '../inbound/tokens.ts'
import { localClock, readTimezone } from '../settings/zone.ts'
import { err, ok, type Result } from '../result.ts'
import { normalizeEmailAddress } from '../email/settings.ts'
import { trimTrailingSlashes } from '../trim-slashes.ts'
import { DEFAULT_AVAILABILITY, openSlots, readAvailability, type Availability, type Busy } from './availability.ts'

/** ADR-0036's bounds. */
export const MAX_BOOKING_TYPES = 50
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/
const MAX_NAME = 100
const MAX_LOCATION = 300
const MAX_CALDAV_URL = 2000

export type BookingError =
  | 'not_found'
  | 'invalid_request'
  | 'invalid_slug'
  | 'slug_taken'
  | 'invalid_availability'
  | 'invalid_stage'
  | 'invalid_host'
  | 'invalid_caldav_url'
  | 'too_many_types'
  | 'slot_unavailable'
  | 'invalid_contact'
  | 'already_cancelled'

export interface BookingTypeRecord {
  id: number
  funnelId: number
  slug: string
  name: string
  durationMinutes: number
  bufferMinutes: number
  minNoticeMinutes: number
  horizonDays: number
  availability: Availability
  location: string
  hostUserId: number | null
  stageId: number | null
  /** Whether a CalDAV URL is stored. The URL itself is never returned: it may hold credentials. */
  caldavSet: boolean
  enabled: boolean
  /** The public page. */
  url: string
}

export interface BookingRecord {
  id: number
  typeId: number
  typeName: string
  leadId: number
  startsAt: string
  endsAt: string
  status: 'booked' | 'cancelled'
  location: string
  createdAt: string
  cancelledAt: string | null
}

type TypeRow = typeof bookingTypes.$inferSelect
type BookingRow = typeof bookings.$inferSelect

function base(ctx: PhiloTenantContext): string {
  return trimTrailingSlashes(ctx.urls.publicBaseUrl)
}

export function bookingPageUrl(ctx: PhiloTenantContext, slug: string): string {
  return `${base(ctx)}/b/${slug}`
}

export function cancelUrl(ctx: PhiloTenantContext, token: string): string {
  return `${base(ctx)}/b/cancel/${token}`
}

function parseStoredAvailability(raw: string): Availability {
  try {
    return readAvailability(JSON.parse(raw)) ?? {}
  } catch {
    return {}
  }
}

function toType(ctx: PhiloTenantContext, row: TypeRow): BookingTypeRecord {
  return {
    id: row.id,
    funnelId: row.pipelineId,
    slug: row.slug,
    name: row.name,
    durationMinutes: row.durationMinutes,
    bufferMinutes: row.bufferMinutes,
    minNoticeMinutes: row.minNoticeMinutes,
    horizonDays: row.horizonDays,
    availability: parseStoredAvailability(row.availability),
    location: row.location,
    hostUserId: row.hostUserId,
    stageId: row.stageId,
    caldavSet: row.caldavUrl !== null && row.caldavUrl !== '',
    enabled: row.enabled,
    url: bookingPageUrl(ctx, row.slug),
  }
}

export async function listBookingTypes(ctx: PhiloTenantContext): Promise<BookingTypeRecord[]> {
  const rows = await ctx.db.select().from(bookingTypes).orderBy(asc(bookingTypes.name), asc(bookingTypes.id))
  return rows.map((row) => toType(ctx, row))
}

export async function typeRow(db: Executor, id: number): Promise<TypeRow | undefined> {
  return (await db.select().from(bookingTypes).where(eq(bookingTypes.id, id)).limit(1))[0]
}

export async function typeBySlug(db: Executor, slug: string): Promise<TypeRow | undefined> {
  if (!SLUG.test(slug)) return undefined
  return (await db.select().from(bookingTypes).where(eq(bookingTypes.slug, slug)).limit(1))[0]
}

function int(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined
}

/** Checks the fields given; `create` requires the ones a type cannot be without. */
async function readTypeInput(
  db: Executor,
  input: Record<string, unknown>,
  current: TypeRow | undefined,
): Promise<Result<Partial<typeof bookingTypes.$inferInsert>, BookingError>> {
  const values: Partial<typeof bookingTypes.$inferInsert> = {}
  const has = (key: string) => input[key] !== undefined

  if (current === undefined || has('funnelId')) {
    const funnelId = int(input['funnelId'], 1, Number.MAX_SAFE_INTEGER)
    if (funnelId === undefined) return err('invalid_request')
    values.pipelineId = funnelId
  }
  if (current === undefined || has('slug')) {
    const slug = input['slug']
    if (typeof slug !== 'string' || !SLUG.test(slug)) return err('invalid_slug')
    values.slug = slug
  }
  if (current === undefined || has('name')) {
    const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
    if (name === '' || name.length > MAX_NAME) return err('invalid_request')
    values.name = name
  }
  if (current === undefined || has('durationMinutes')) {
    const duration = int(input['durationMinutes'], 5, 480)
    if (duration === undefined) return err('invalid_request')
    values.durationMinutes = duration
  }
  const numbers: [string, 'bufferMinutes' | 'minNoticeMinutes' | 'horizonDays', number, number][] = [
    ['bufferMinutes', 'bufferMinutes', 0, 240],
    ['minNoticeMinutes', 'minNoticeMinutes', 0, 30 * 24 * 60],
    ['horizonDays', 'horizonDays', 1, 365],
  ]
  for (const [key, column, min, max] of numbers) {
    if (!has(key)) continue
    const value = int(input[key], min, max)
    if (value === undefined) return err('invalid_request')
    values[column] = value
  }
  if (has('availability')) {
    const availability = readAvailability(input['availability'])
    if (availability === undefined) return err('invalid_availability')
    values.availability = JSON.stringify(availability)
  } else if (current === undefined) {
    values.availability = JSON.stringify(DEFAULT_AVAILABILITY)
  }
  if (has('location')) {
    const location = input['location']
    if (typeof location !== 'string' || location.length > MAX_LOCATION) return err('invalid_request')
    values.location = location.trim()
  }
  if (has('enabled')) {
    if (typeof input['enabled'] !== 'boolean') return err('invalid_request')
    values.enabled = input['enabled']
  }
  if (has('hostUserId')) {
    const host = input['hostUserId']
    if (host === null) values.hostUserId = null
    else {
      const id = int(host, 1, Number.MAX_SAFE_INTEGER)
      const [user] =
        id === undefined ? [] : await db.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1)
      if (user === undefined) return err('invalid_host')
      values.hostUserId = user.id
    }
  }
  const funnelId = values.pipelineId ?? current?.pipelineId
  if (has('stageId')) {
    const stage = input['stageId']
    if (stage === null) values.stageId = null
    else {
      const id = int(stage, 1, Number.MAX_SAFE_INTEGER)
      const [row] =
        id === undefined
          ? []
          : await db
              .select({ id: stages.id, funnelId: stages.pipelineId })
              .from(stages)
              .where(eq(stages.id, id))
              .limit(1)
      if (row === undefined || row.funnelId !== funnelId) return err('invalid_stage')
      values.stageId = row.id
    }
  } else if (current !== undefined && values.pipelineId !== undefined && values.pipelineId !== current.pipelineId) {
    // Another funnel's stage would move a lead out of the funnel it booked in.
    values.stageId = null
  }
  if (has('caldavUrl')) {
    const url = input['caldavUrl']
    if (url === null || url === '') values.caldavUrl = null
    else {
      if (typeof url !== 'string' || url.length > MAX_CALDAV_URL) return err('invalid_caldav_url')
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return err('invalid_caldav_url')
      } catch {
        return err('invalid_caldav_url')
      }
      values.caldavUrl = url
    }
  }
  return ok(values)
}

async function funnelHasStage(db: Executor, funnelId: number): Promise<boolean> {
  return (await db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, funnelId)).limit(1)).length > 0
}

export async function createBookingType(
  ctx: PhiloTenantContext,
  input: Record<string, unknown>,
): Promise<Result<BookingTypeRecord, BookingError>> {
  const read = await readTypeInput(ctx.db, input, undefined)
  if (!read.ok) return read
  const values = read.value as typeof bookingTypes.$inferInsert
  if (!(await funnelHasStage(ctx.db, values.pipelineId))) return err('invalid_request')
  const outcome = await transaction(ctx, async (tx) => {
    const [count] = await tx.select({ n: sql<number>`count(*)` }).from(bookingTypes)
    if (Number(count?.n ?? 0) >= MAX_BOOKING_TYPES) return 'too_many_types' as const
    if ((await typeBySlug(tx, values.slug)) !== undefined) return 'slug_taken' as const
    const [row] = await tx.insert(bookingTypes).values(values).returning()
    return row!
  })
  return typeof outcome === 'string' ? err(outcome) : ok(toType(ctx, outcome))
}

export async function updateBookingType(
  ctx: PhiloTenantContext,
  id: number,
  input: Record<string, unknown>,
): Promise<Result<BookingTypeRecord, BookingError>> {
  const current = await typeRow(ctx.db, id)
  if (current === undefined) return err('not_found')
  const read = await readTypeInput(ctx.db, input, current)
  if (!read.ok) return read
  if (read.value.pipelineId !== undefined && !(await funnelHasStage(ctx.db, read.value.pipelineId)))
    return err('invalid_request')
  const outcome = await transaction(ctx, async (tx) => {
    if (read.value.slug !== undefined && read.value.slug !== current.slug) {
      const other = await typeBySlug(tx, read.value.slug)
      if (other !== undefined && other.id !== id) return 'slug_taken' as const
    }
    if (Object.keys(read.value).length === 0) return current
    const [row] = await tx.update(bookingTypes).set(read.value).where(eq(bookingTypes.id, id)).returning()
    return row!
  })
  return typeof outcome === 'string' ? err(outcome) : ok(toType(ctx, outcome))
}

/** Deleting a type deletes its bookings' rows; their leads and timeline stay. */
export async function deleteBookingType(ctx: PhiloTenantContext, id: number): Promise<Result<null, BookingError>> {
  const deleted = await ctx.db.delete(bookingTypes).where(eq(bookingTypes.id, id)).returning({ id: bookingTypes.id })
  return deleted.length === 0 ? err('not_found') : ok(null)
}

/** Booked meetings that block `type`: its own, and its host's on other types. */
async function busyFor(db: Executor, type: TypeRow, from: Date, to: Date): Promise<Busy[]> {
  const typeIds =
    type.hostUserId === null
      ? [type.id]
      : (
          await db
            .select({ id: bookingTypes.id })
            .from(bookingTypes)
            .where(eq(bookingTypes.hostUserId, type.hostUserId))
        ).map((row) => row.id)
  const rows = await db
    .select({ start: bookings.startsAt, end: bookings.endsAt })
    .from(bookings)
    .where(
      and(
        inArray(bookings.typeId, typeIds.length === 0 ? [type.id] : typeIds),
        eq(bookings.status, 'booked'),
        lt(bookings.startsAt, to),
        gt(bookings.endsAt, from),
      ),
    )
  return rows.map((row) => ({ start: row.start, end: row.end }))
}

/** Busy times from outside Philo — CalDAV, 15.3. Empty until then. */
export type ExternalBusy = (type: TypeRow, from: Date, to: Date) => Promise<Busy[]>

export async function slotsFor(
  ctx: PhiloTenantContext,
  type: TypeRow,
  now: Date,
  external?: ExternalBusy,
): Promise<{ slots: Date[]; timezone: string }> {
  const timezone = await readTimezone(ctx.db)
  const to = new Date(now.getTime() + (type.horizonDays + 2) * 24 * 60 * 60_000)
  const busy = [...(await busyFor(ctx.db, type, now, to)), ...((await external?.(type, now, to)) ?? [])]
  const slots = openSlots(
    {
      availability: parseStoredAvailability(type.availability),
      durationMinutes: type.durationMinutes,
      bufferMinutes: type.bufferMinutes,
      minNoticeMinutes: type.minNoticeMinutes,
      horizonDays: type.horizonDays,
    },
    timezone,
    now,
    busy,
  )
  return { slots, timezone }
}

/** Who is booking: a known lead by token, or a visitor's own details. */
export type Booker = { token: string } | { name: unknown; email: unknown; phone?: unknown }

export interface Booked {
  booking: BookingRow
  type: TypeRow
  leadId: number
  timezone: string
}

async function leadFor(ctx: PhiloTenantContext, type: TypeRow, booker: Booker): Promise<Result<number, BookingError>> {
  if ('token' in booker) {
    const id = await leadIdForToken(ctx.db, booker.token)
    return id === undefined ? err('invalid_contact') : ok(id)
  }
  const email = typeof booker.email === 'string' ? normalizeEmailAddress(booker.email.trim()) : undefined
  const name = typeof booker.name === 'string' ? booker.name.trim() : ''
  if (email === undefined || name === '') return err('invalid_contact')
  // The newest lead with this address, quarantined ones aside, is this person. Both are stored lowercase.
  const [existing] = await ctx.db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.email, email), eq(leads.isSpam, false)))
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(1)
  if (existing !== undefined) return ok(existing.id)
  const phone = typeof booker.phone === 'string' && booker.phone.trim() !== '' ? booker.phone.trim() : undefined
  const actor = `booking:${type.slug}`
  const created = await createLead(
    ctx,
    {
      name,
      email,
      ...(phone === undefined ? {} : { phone }),
      funnelId: type.pipelineId,
      source: `Booking: ${type.name}`,
    },
    actor,
    { via: 'booking' },
  )
  if (!created.ok) return err('invalid_contact')
  await ctx.feed.publishLead(ctx.db, 'lead.created', created.value.id, 'system')
  return ok(created.value.id)
}

/**
 * Books `startsAt` — ADR-0036. The slot must still be open, checked again
 * inside the transaction that takes it, so two visitors cannot both have it.
 */
export async function book(
  ctx: PhiloTenantContext,
  type: TypeRow,
  startsAt: Date,
  booker: Booker,
  now = new Date(),
  external?: ExternalBusy,
): Promise<Result<Booked, BookingError>> {
  if (!type.enabled) return err('not_found')
  const open = await slotsFor(ctx, type, now, external)
  if (!open.slots.some((slot) => slot.getTime() === startsAt.getTime())) return err('slot_unavailable')
  const lead = await leadFor(ctx, type, booker)
  if (!lead.ok) return lead
  const leadId = lead.value
  const endsAt = new Date(startsAt.getTime() + type.durationMinutes * 60_000)
  const actor = `booking:${type.slug}`

  const outcome = await transaction(ctx, async (tx) => {
    const buffer = type.bufferMinutes * 60_000
    const clash = await busyFor(tx, type, new Date(startsAt.getTime() - buffer), new Date(endsAt.getTime() + buffer))
    if (clash.length > 0) return 'slot_unavailable' as const
    const [row] = await tx
      .insert(bookings)
      .values({
        typeId: type.id,
        leadId,
        startsAt,
        endsAt,
        status: 'booked',
        uid: `${randomUUID()}@philo`,
        cancelToken: randomBytes(18).toString('base64url'),
        createdAt: now,
      })
      .returning()
    await tx.insert(leadEvents).values({
      leadId,
      type: 'booking_created',
      payload: JSON.stringify({
        bookingId: row!.id,
        typeId: type.id,
        type: type.name,
        startsAt: startsAt.toISOString(),
      }),
      actor,
      createdAt: now,
    })
    // The meeting is what is owed next — ADR-0017, on the business's clock.
    await setNextStepInTx(
      tx,
      leadId,
      { at: localClock(open.timezone, startsAt).now, note: type.name.slice(0, 200) },
      actor,
    )
    if (type.stageId !== null) {
      const [current] = await tx
        .select({ stageId: leads.currentStageId })
        .from(leads)
        .where(eq(leads.id, leadId))
        .limit(1)
      const [target] = await tx
        .select({ funnelId: stages.pipelineId })
        .from(stages)
        .where(eq(stages.id, type.stageId))
        .limit(1)
      const [from] =
        current === undefined
          ? []
          : await tx.select({ funnelId: stages.pipelineId }).from(stages).where(eq(stages.id, current.stageId)).limit(1)
      // Only within the funnel the lead is in: a booking never carries a lead across funnels.
      if (target !== undefined && from !== undefined && target.funnelId === from.funnelId) {
        await moveLeadInTx(tx, leadId, type.stageId, actor, { via: 'booking' })
      }
    }
    return row!
  })
  if (typeof outcome === 'string') return err(outcome)
  // The lead's own funnel, which a returning lead need not share with the meeting type.
  await recordAgentEvent(ctx, {
    name: 'lead.booked',
    leadId,
    funnelId: (await findLead(ctx.db, leadId))?.funnelId ?? type.pipelineId,
    actor: 'system',
    data: { bookingId: outcome.id, startsAt: outcome.startsAt.toISOString() },
  })
  return ok({ booking: outcome, type, leadId, timezone: open.timezone })
}

function toBooking(row: BookingRow, type: Pick<TypeRow, 'name' | 'location'>): BookingRecord {
  return {
    id: row.id,
    typeId: row.typeId,
    typeName: type.name,
    leadId: row.leadId,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    status: row.status,
    location: type.location,
    createdAt: row.createdAt.toISOString(),
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
  }
}

export async function leadBookings(
  ctx: PhiloTenantContext,
  leadId: number,
): Promise<Result<BookingRecord[], BookingError>> {
  if ((await findLead(ctx.db, leadId)) === undefined) return err('not_found')
  const rows = await ctx.db
    .select({ booking: bookings, name: bookingTypes.name, location: bookingTypes.location })
    .from(bookings)
    .innerJoin(bookingTypes, eq(bookingTypes.id, bookings.typeId))
    .where(eq(bookings.leadId, leadId))
    .orderBy(desc(bookings.startsAt))
  return ok(rows.map((row) => toBooking(row.booking, row)))
}

export interface Cancelled {
  booking: BookingRow
  type: TypeRow
  timezone: string
}

/** By id (a person) or by the link's token (the lead). Cancelling twice is an error. */
export async function cancelBooking(
  ctx: PhiloTenantContext,
  by: { id: number } | { token: string },
  actor: string,
  now = new Date(),
): Promise<Result<Cancelled, BookingError>> {
  const where = 'id' in by ? eq(bookings.id, by.id) : eq(bookings.cancelToken, by.token)
  const [found] = await ctx.db.select().from(bookings).where(where).limit(1)
  if (found === undefined) return err('not_found')
  const type = await typeRow(ctx.db, found.typeId)
  if (type === undefined) return err('not_found')
  const timezone = await readTimezone(ctx.db)
  const outcome = await transaction(ctx, async (tx) => {
    const [row] = await tx
      .update(bookings)
      .set({ status: 'cancelled', cancelledAt: now })
      .where(and(eq(bookings.id, found.id), ne(bookings.status, 'cancelled')))
      .returning()
    if (row === undefined) return 'already_cancelled' as const
    await tx.insert(leadEvents).values({
      leadId: row.leadId,
      type: 'booking_cancelled',
      payload: JSON.stringify({
        bookingId: row.id,
        typeId: type.id,
        type: type.name,
        startsAt: row.startsAt.toISOString(),
      }),
      actor,
      createdAt: now,
    })
    // The next step goes only if it is still this meeting.
    const [lead] = await tx.select({ at: leads.nextStepAt }).from(leads).where(eq(leads.id, row.leadId)).limit(1)
    if (lead?.at === localClock(timezone, row.startsAt).now) await setNextStepInTx(tx, row.leadId, null, actor)
    return row
  })
  if (typeof outcome === 'string') return err(outcome)
  return ok({ booking: outcome, type, timezone })
}

/** A lead's own link to a type's page: books as them without asking again. */
export async function leadBookingLinks(
  ctx: PhiloTenantContext,
  leadId: number,
): Promise<Result<{ typeId: number; name: string; url: string }[], BookingError>> {
  if ((await findLead(ctx.db, leadId)) === undefined) return err('not_found')
  const token = await ensureReplyToken(ctx.db, leadId)
  const types = await ctx.db
    .select()
    .from(bookingTypes)
    .where(eq(bookingTypes.enabled, true))
    .orderBy(asc(bookingTypes.name))
  return ok(
    types.map((type) => ({
      typeId: type.id,
      name: type.name,
      // Undefined only if the lead was deleted in between: the plain page asks who they are.
      url: token === undefined ? bookingPageUrl(ctx, type.slug) : `${bookingPageUrl(ctx, type.slug)}?t=${token}`,
    })),
  )
}

/**
 * `{{booking_link.<slug>}}` for a template that uses it — ADR-0036: the lead's
 * own link to each enabled type. Undefined when the template does not ask, so
 * no lead gets a token it does not need. `leadId` null is the sample lead.
 */
export async function bookingLinkContext(
  ctx: PhiloTenantContext,
  leadId: number | null,
  sources: readonly string[],
): Promise<Record<string, string> | undefined> {
  if (!sources.some((source) => source.includes('booking_link'))) return undefined
  const types = await ctx.db
    .select({ slug: bookingTypes.slug })
    .from(bookingTypes)
    .where(eq(bookingTypes.enabled, true))
  const token = leadId === null ? undefined : await ensureReplyToken(ctx.db, leadId)
  return Object.fromEntries(
    types.map((type) => [
      type.slug,
      token === undefined ? bookingPageUrl(ctx, type.slug) : `${bookingPageUrl(ctx, type.slug)}?t=${token}`,
    ]),
  )
}
