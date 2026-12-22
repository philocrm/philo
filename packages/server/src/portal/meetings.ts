import { and, asc, eq, gte, inArray } from 'drizzle-orm'
import { bookingPageUrl, cancelUrl } from '../bookings/service.ts'
import { bookings, bookingTypes, leads, stages } from '../db/schema.ts'
import { ensureReplyToken } from '../inbound/tokens.ts'
import type { Language } from '../i18n/languages.ts'
import { readTimezone } from '../settings/zone.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { readPortalRequests } from './requests.ts'

/*
 * "Your meetings" on the portal — ADR-0041, 19.1c: upcoming bookings with the
 * cancel link the confirmation already carries, and the stage's meeting types
 * offered as "Book a time" on the lead's own booking link.
 */

export interface PortalMeeting {
  name: string
  /** In the business's time zone and the lead's language. */
  when: string
  cancelUrl: string
  /** The type's page as this lead, to pick another time. Null once the type is off. */
  rebookUrl: string | null
}

export interface PortalMeetings {
  upcoming: PortalMeeting[]
  offers: { name: string; url: string }[]
}

export async function portalMeetings(
  ctx: PhiloTenantContext,
  leadId: number,
  language: Language,
  now: Date,
): Promise<PortalMeetings> {
  const upcomingRows = await ctx.db
    .select({
      startsAt: bookings.startsAt,
      cancelToken: bookings.cancelToken,
      name: bookingTypes.name,
      slug: bookingTypes.slug,
      enabled: bookingTypes.enabled,
    })
    .from(bookings)
    .innerJoin(bookingTypes, eq(bookingTypes.id, bookings.typeId))
    .where(and(eq(bookings.leadId, leadId), eq(bookings.status, 'booked'), gte(bookings.startsAt, now)))
    .orderBy(asc(bookings.startsAt))
    .limit(20)

  const [stage] = await ctx.db
    .select({ requests: stages.portalRequests })
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .where(eq(leads.id, leadId))
    .limit(1)
  const offered = readPortalRequests(stage?.requests).meetings
  const offerRows =
    offered.length === 0
      ? []
      : await ctx.db
          .select({ id: bookingTypes.id, name: bookingTypes.name, slug: bookingTypes.slug })
          .from(bookingTypes)
          .where(and(inArray(bookingTypes.id, offered), eq(bookingTypes.enabled, true)))
  if (upcomingRows.length === 0 && offerRows.length === 0) return { upcoming: [], offers: [] }

  // The lead's own booking link books as them without asking again — ADR-0036.
  const token = await ensureReplyToken(ctx.db, leadId)
  // Undefined only for a lead that is gone: the plain page then asks who they are.
  const own = (slug: string) =>
    token === undefined ? bookingPageUrl(ctx, slug) : `${bookingPageUrl(ctx, slug)}?t=${token}`
  const timezone = await readTimezone(ctx.db)
  const format = new Intl.DateTimeFormat(language, { timeZone: timezone, dateStyle: 'full', timeStyle: 'short' })
  return {
    upcoming: upcomingRows.map((row) => ({
      name: row.name,
      when: format.format(row.startsAt),
      cancelUrl: cancelUrl(ctx, row.cancelToken),
      rebookUrl: row.enabled ? own(row.slug) : null,
    })),
    // In the order the stage lists them.
    offers: offered.flatMap((id) => {
      const row = offerRows.find((candidate) => candidate.id === id)
      return row === undefined ? [] : [{ name: row.name, url: own(row.slug) }]
    }),
  }
}
