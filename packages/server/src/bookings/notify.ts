import { eq } from 'drizzle-orm'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { bookings, bookingTypes, users } from '../db/schema.ts'
import { findLead } from '../leads/service.ts'
import { funnelMailConfig, htmlOfText } from '../messages/service.ts'
import { isEmailConfigured, normalizeEmailAddress } from '../email/settings.ts'
import { smtpSender, type EmailSenderFactory } from '../email/transport.ts'
import { urlUnder } from '../trim-slashes.ts'
import { icsEvent } from './ics.ts'
import { cancelUrl } from './service.ts'
import { translator } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, isLanguage, type Language } from '../i18n/languages.ts'

/**
 * The confirmation and cancellation emails — ADR-0036: to the lead and the
 * host, each with an iCalendar invite. Best-effort: a booking stands when its
 * email fails, as an acknowledgment does.
 */

export function formatMeetingTime(at: Date, timezone: string, language: Language = DEFAULT_LANGUAGE): string {
  const when = new Intl.DateTimeFormat(language, { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' }).format(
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
            .select({ name: users.name, email: users.email, language: users.language })
            .from(users)
            .where(eq(users.id, type.hostUserId))
            .limit(1)
    const leadEmail = lead.email === null ? undefined : normalizeEmailAddress(lead.email)
    const leadName = lead.name ?? leadEmail ?? translator(config.leadLanguage)('bookings', 'lead')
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
      summary:
        config.businessName === ''
          ? type.name
          : translator(config.leadLanguage)('bookings', 'summary', { type: type.name, business: config.businessName }),
      location: type.location,
      description: '',
      organizer,
      attendees,
    })
    const icalEvent = { method: kind === 'booked' ? ('REQUEST' as const) : ('CANCEL' as const), content: ics }
    const sign = config.businessName === '' ? '' : `\n\n${config.businessName}`
    const where = (language: Language) =>
      type.location === '' ? '' : `\n${translator(language)('bookings', 'where', { where: type.location })}`

    if (leadEmail !== undefined) {
      const language = config.leadLanguage
      const t = translator(language)
      const when = formatMeetingTime(booking.startsAt, timezone, language)
      const values = { name: leadName, type: type.name, when }
      const text =
        kind === 'booked'
          ? `${t('bookings', 'leadBooked', values)}${where(language)}\n\n${t('bookings', 'toCancel', { url: cancelUrl(ctx, booking.cancelToken) })}${sign}`
          : `${t('bookings', 'leadCancelled', values)}${sign}`
      await send({
        to: [leadEmail],
        subject: t('bookings', kind === 'booked' ? 'leadBookedSubject' : 'cancelledSubject', values),
        text,
        html: htmlOfText(text),
        icalEvent,
      })
    }
    if (host !== undefined) {
      const link = urlUnder(ctx.urls.appUrl, `/leads/${lead.id}`)
      // The host reads in their own language — ADR-0040.
      const language = isLanguage(host.language) ? host.language : DEFAULT_LANGUAGE
      const t = translator(language)
      const when = formatMeetingTime(booking.startsAt, timezone, language)
      const values = { name: leadName, type: type.name, when }
      const text =
        kind === 'booked'
          ? `${t('bookings', 'hostBooked', values)}${where(language)}\n\n${link}`
          : `${t('bookings', 'hostCancelled', values)}\n\n${link}`
      await send({
        to: [host.email],
        subject: t('bookings', kind === 'booked' ? 'hostBookedSubject' : 'cancelledSubject', {
          ...values,
          type: leadName,
        }),
        text,
        html: htmlOfText(text),
        icalEvent,
      })
    }
  } catch (error: unknown) {
    console.error(`booking ${booking.id}: ${kind} email failed`, error)
  }
}
