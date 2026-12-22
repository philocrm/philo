import { eq } from 'drizzle-orm'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { bookings, bookingTypes, users } from '../db/schema.ts'
import { findLead } from '../leads/service.ts'
import { funnelMailConfig, htmlOfText } from '../messages/service.ts'
import { isEmailConfigured, normalizeEmailAddress } from '../email/settings.ts'
import { smtpSender, type EmailSenderFactory } from '../email/transport.ts'
import { icsEvent } from './ics.ts'
import { cancelUrl } from './service.ts'

/**
 * The confirmation and cancellation emails — ADR-0036: to the lead and the
 * host, each with an iCalendar invite. Best-effort: a booking stands when its
 * email fails, as an acknowledgment does.
 */

export function formatMeetingTime(at: Date, timezone: string): string {
  const when = new Intl.DateTimeFormat('en-US', { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' }).format(
    at,
  )
  return `${when} (${timezone.replaceAll('_', ' ')})`
}

export async function sendBookingEmails(
  ctx: PhiloTenantContext,
  kind: 'booked' | 'cancelled',
  booking: typeof bookings.$inferSelect,
  type: typeof bookingTypes.$inferSelect,
  timezone: string,
  createSender: EmailSenderFactory = smtpSender,
): Promise<void> {
  try {
    const lead = await findLead(ctx.db, booking.leadId)
    if (lead === undefined) return
    const config = await funnelMailConfig(ctx.db, lead.funnelId)
    if (!isEmailConfigured(config)) return
    const send = createSender(config)
    const [host] =
      type.hostUserId === null
        ? []
        : await ctx.db
            .select({ name: users.name, email: users.email })
            .from(users)
            .where(eq(users.id, type.hostUserId))
            .limit(1)
    const leadEmail = lead.email === null ? undefined : normalizeEmailAddress(lead.email)
    const leadName = lead.name ?? leadEmail ?? 'Lead'
    const when = formatMeetingTime(booking.startsAt, timezone)
    const organizer = {
      name: config.fromName === '' ? config.businessName : config.fromName,
      email: config.fromAddress,
    }
    const attendees = [
      ...(leadEmail === undefined ? [] : [{ name: leadName, email: leadEmail }]),
      ...(host === undefined ? [] : [{ name: host.name ?? host.email, email: host.email }]),
    ]
    const ics = icsEvent({
      method: kind === 'booked' ? 'REQUEST' : 'CANCEL',
      uid: booking.uid,
      sequence: kind === 'booked' ? 0 : 1,
      start: booking.startsAt,
      end: booking.endsAt,
      summary: config.businessName === '' ? type.name : `${type.name} with ${config.businessName}`,
      location: type.location,
      description: '',
      organizer,
      attendees,
    })
    const icalEvent = { method: kind === 'booked' ? ('REQUEST' as const) : ('CANCEL' as const), content: ics }
    const where = type.location === '' ? '' : `\nWhere: ${type.location}`
    const sign = config.businessName === '' ? '' : `\n\n${config.businessName}`

    if (leadEmail !== undefined) {
      const text =
        kind === 'booked'
          ? `Hi ${leadName},\n\nYou're booked: ${type.name}, ${when}.${where}\n\nTo cancel or pick another time: ${cancelUrl(ctx, booking.cancelToken)}${sign}`
          : `Hi ${leadName},\n\nYour ${type.name} on ${when} is cancelled.${sign}`
      await send({
        to: [leadEmail],
        subject: kind === 'booked' ? `Booked: ${type.name}, ${when}` : `Cancelled: ${type.name}, ${when}`,
        text,
        html: htmlOfText(text),
        icalEvent,
      })
    }
    if (host !== undefined) {
      const link = `${ctx.urls.appUrl.replace(/\/+$/, '')}/leads/${lead.id}`
      const text =
        kind === 'booked'
          ? `${leadName} booked ${type.name}, ${when}.${where}\n\n${link}`
          : `${leadName}'s ${type.name} on ${when} is cancelled.\n\n${link}`
      await send({
        to: [host.email],
        subject: kind === 'booked' ? `New booking: ${leadName}, ${when}` : `Cancelled: ${leadName}, ${when}`,
        text,
        html: htmlOfText(text),
        icalEvent,
      })
    }
  } catch (error: unknown) {
    console.error(`booking ${booking.id}: ${kind} email failed`, error)
  }
}
