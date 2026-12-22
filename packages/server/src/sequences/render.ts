import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { LeadRecord } from '../leads/service.ts'
import { readFunnelEmailSettings } from '../funnels/service.ts'
import { readEmailSettings, withFunnelOverrides } from '../email/settings.ts'
import { buildContext, renderSubjectResult } from '../email/render.ts'
import { bookingLinkContext } from '../bookings/service.ts'
import { siteTokenContext } from '../tracking/service.ts'
import { portalLinkContext } from '../portal/service.ts'

type ContextLead = Pick<LeadRecord, 'id' | 'name' | 'email' | 'phone' | 'source' | 'fields'>

export type StepRender = { ok: true; subject: string; body: string } | { ok: false; message: string }

/**
 * A step's subject and body for one lead — ADR-0035. Plain text both: the
 * message queue turns text into escaped HTML when it sends, so nothing a lead
 * typed into a form reaches a reader as markup.
 */
export async function renderStep(
  ctx: PhiloTenantContext,
  lead: ContextLead & { funnelId: number },
  step: { subject: string; body: string },
  /** False for the sample lead, which has no row and so no link of its own. */
  real = true,
): Promise<StepRender> {
  const funnel = await readFunnelEmailSettings(ctx.db, lead.funnelId)
  const config = withFunnelOverrides(await readEmailSettings(ctx.db), funnel)
  const context = buildContext(lead, {
    businessName: config.businessName,
    fromName: config.fromName,
    funnelName: funnel?.name ?? '',
    appUrl: ctx.urls.appUrl,
  })
  context.booking_link = await bookingLinkContext(ctx, real ? lead.id : null, [step.subject, step.body])
  context.site_token = await siteTokenContext(ctx, real ? lead.id : null, [step.subject, step.body])
  context.portal_link = await portalLinkContext(ctx, real ? lead.id : null, [step.subject, step.body])
  const subject = renderSubjectResult(step.subject, context)
  if (!subject.ok) return { ok: false, message: subject.message }
  const body = renderSubjectResult(step.body, context)
  if (!body.ok) return { ok: false, message: body.message }
  return { ok: true, subject: subject.value.trim(), body: body.value.trim() }
}
