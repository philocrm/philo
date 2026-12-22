import { Hono, type Context } from 'hono'
import { actorOf, type AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { readJsonBody } from '../json-body.ts'
import type { EmailSenderFactory } from '../email/transport.ts'
import { sendBookingEmails } from './notify.ts'
import {
  cancelBooking,
  createBookingType,
  deleteBookingType,
  listBookingTypes,
  updateBookingType,
  type BookingError,
} from './service.ts'

/** Meeting types and bookings — ADR-0036. Any user reads and cancels; an admin edits types. */

const STATUS: Record<BookingError, 400 | 404 | 409> = {
  not_found: 404,
  invalid_request: 400,
  invalid_slug: 400,
  slug_taken: 409,
  invalid_availability: 400,
  invalid_stage: 400,
  invalid_host: 400,
  invalid_caldav_url: 400,
  too_many_types: 409,
  slot_unavailable: 409,
  invalid_contact: 400,
  already_cancelled: 409,
}

function fail(c: Context, error: BookingError) {
  return c.json({ error }, STATUS[error])
}

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export interface BookingRoutesDeps {
  tenant: PhiloTenantContext
  createSender?: EmailSenderFactory | undefined
}

export function createBookingTypeRoutes(deps: BookingRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  routes.get('/', async (c) => c.json({ types: await listBookingTypes(deps.tenant) }))

  routes.post('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await createBookingType(deps.tenant, body)
    return result.ok ? c.json({ type: result.value }, 201) : fail(c, result.error)
  })

  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await updateBookingType(deps.tenant, id, body)
    return result.ok ? c.json({ type: result.value }) : fail(c, result.error)
  })

  routes.delete('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await deleteBookingType(deps.tenant, id)
    return result.ok ? c.body(null, 204) : fail(c, result.error)
  })

  return routes
}

export function createBookingRoutes(deps: BookingRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  /** A person cancels a meeting; the lead and host get a cancellation. */
  routes.post('/:id/cancel', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await cancelBooking(deps.tenant, { id }, actorOf(c))
    if (!result.ok) return fail(c, result.error)
    const { booking, type, timezone } = result.value
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', booking.leadId, actorOf(c))
    await sendBookingEmails(deps.tenant, 'cancelled', booking, type, timezone, deps.createSender)
    return c.json({
      booking: {
        id: booking.id,
        typeId: booking.typeId,
        typeName: type.name,
        leadId: booking.leadId,
        startsAt: booking.startsAt.toISOString(),
        endsAt: booking.endsAt.toISOString(),
        status: booking.status,
        location: type.location,
        createdAt: booking.createdAt.toISOString(),
        cancelledAt: booking.cancelledAt?.toISOString() ?? null,
      },
    })
  })

  return routes
}
