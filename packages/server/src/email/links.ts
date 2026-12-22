import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { bookingLinkContext } from '../bookings/service.ts'
import { portalLinkContext } from '../portal/service.ts'
import { siteTokenContext } from '../tracking/service.ts'
import type { TemplateContext } from './render.ts'

/**
 * The lead's own links — `{{booking_link.<slug>}}`, `{{track_link}}` and
 * `{{portal_link}}` — for whichever of them `sources` use. Every template that
 * goes to a lead gets its links here, so a tag works in one as in another.
 * `leadId` null is the sample lead, which has none of its own.
 */
export async function leadLinks(
  ctx: PhiloTenantContext,
  leadId: number | null,
  sources: readonly string[],
): Promise<Pick<TemplateContext, 'booking_link' | 'site_token' | 'portal_link'>> {
  return {
    booking_link: await bookingLinkContext(ctx, leadId, sources),
    site_token: await siteTokenContext(ctx, leadId, sources),
    portal_link: await portalLinkContext(ctx, leadId, sources),
  }
}
