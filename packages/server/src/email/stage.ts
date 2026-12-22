import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { emailTemplates, stages } from '../db/schema.ts'
import { readFunnelEmailSettings } from '../funnels/service.ts'
import { findLead } from '../leads/service.ts'
import { buildContext, renderBody, renderSubject } from './render.ts'
import { approvalForLead, needsApproval, queueMessage, type MessageRecord } from '../messages/service.ts'
import { templateText } from './text.ts'
import {
  isEmailConfigured,
  normalizeEmailAddress,
  readEmailSettings,
  withFunnelOverrides,
  type EmailSettings,
} from './settings.ts'
import { stageTrigger } from './templates.ts'
import { bookingLinkContext } from '../bookings/service.ts'
import { siteTokenContext } from '../tracking/service.ts'
import { portalLinkContext } from '../portal/service.ts'

/**
 * Stage emails — ADR-0019, roadmap 5.1. A funnel may keep one template per
 * stage, and a person moving a lead into that stage may choose to send it.
 * Nothing here runs on its own: a rule's move, an import, a funnel change all
 * leave it alone, because an email nobody asked for cannot be taken back.
 */

/** Why a requested stage email is not going out. */
export type StageEmailSkip =
  /** The move did not ask for one. */
  | 'not_requested'
  /** The lead was already in the stage, so nothing moved. */
  | 'unchanged'
  /** The stage has no email, or it is switched off, or it does not render. */
  | 'no_template'
  /** The lead has no address a mail server would take. */
  | 'no_email'
  /** SMTP is not set up. */
  | 'not_configured'
  /** The lead is quarantined as spam. */
  | 'spam'

/** What a move says about its stage email. */
export type StageEmailOutcome =
  | { status: 'sending'; to: string }
  /** Saved for a person to approve — ADR-0019. */
  | { status: 'draft'; to: string }
  | { status: 'not_sent'; reason: StageEmailSkip }

/** The email as it would go out now, for the person to read before they send it. */
export interface StageEmailPreview {
  to: string
  subject: string
  body: string
  /** The plain-text part it goes with — #175. */
  text: string
  /**
   * Names this exact email. A move that passes it back sends only if the
   * email would still be the same, so the person sends what they read.
   */
  hash: string
}

/** Recipient, subject and both parts, so any change to what goes out changes it. */
function hashOf(to: string, subject: string, body: string, text: string): string {
  return createHash('sha256').update(`${to}\n${subject}\n${body}\n${text}`).digest('hex').slice(0, 32)
}

export interface StageEmailPlan extends StageEmailPreview {
  config: EmailSettings
  stageName: string
}

/**
 * Renders the stage's email for the lead as it stands, or says why there is
 * none. The template is the lead's own funnel's, so a stage from another
 * funnel never matches.
 */
export async function planStageEmail(
  ctx: PhiloTenantContext,
  appUrl: string,
  leadId: number,
  stageId: number,
): Promise<{ ok: true; plan: StageEmailPlan } | { ok: false; reason: Exclude<StageEmailSkip, 'not_requested' | 'unchanged'> }> {
  const { db } = ctx
  const lead = await findLead(db, leadId)
  if (lead === undefined) return { ok: false, reason: 'no_template' }
  if (lead.isSpam) return { ok: false, reason: 'spam' }

  const [template] = await db
    .select({
      subject: emailTemplates.subject,
      body: emailTemplates.body,
      textBody: emailTemplates.textBody,
      enabled: emailTemplates.enabled,
    })
    .from(emailTemplates)
    .where(and(eq(emailTemplates.pipelineId, lead.funnelId), eq(emailTemplates.trigger, stageTrigger(stageId))))
    .limit(1)
  if (template === undefined || !template.enabled) return { ok: false, reason: 'no_template' }

  // The same boundary the acknowledgment uses: no whitespace, so a stored
  // address cannot write headers.
  const to = lead.email === null ? undefined : normalizeEmailAddress(lead.email)
  if (to === undefined) return { ok: false, reason: 'no_email' }

  const funnel = await readFunnelEmailSettings(db, lead.funnelId)
  const config = withFunnelOverrides(await readEmailSettings(db), funnel)
  if (!isEmailConfigured(config)) return { ok: false, reason: 'not_configured' }

  const context = buildContext(lead, {
    businessName: config.businessName,
    fromName: config.fromName,
    funnelName: funnel?.name ?? '',
    appUrl,
  })
  context.booking_link = await bookingLinkContext(ctx, leadId, [template.subject, template.body, template.textBody ?? ''])
  context.site_token = await siteTokenContext(ctx, leadId, [template.subject, template.body, template.textBody ?? ''])
  context.portal_link = await portalLinkContext(ctx, leadId, [template.subject, template.body, template.textBody ?? ''])
  const subject = renderSubject(template.subject, context)
  const body = renderBody(template.body, context)
  if (subject === undefined || body === undefined) return { ok: false, reason: 'no_template' }
  const text = templateText(template.textBody, body, context)

  const [stage] = await db.select({ name: stages.name }).from(stages).where(eq(stages.id, stageId)).limit(1)
  return {
    ok: true,
    plan: { to, subject, body, text, hash: hashOf(to, subject, body, text), config, stageName: stage?.name ?? 'stage' },
  }
}

/** For the PWA's confirm step: what would be sent, or null and why not. */
export async function previewStageEmail(
  ctx: PhiloTenantContext,
  appUrl: string,
  leadId: number,
  stageId: number,
): Promise<{ email: StageEmailPreview; reason: null } | { email: null; reason: StageEmailSkip }> {
  const planned = await planStageEmail(ctx, appUrl, leadId, stageId)
  if (!planned.ok) return { email: null, reason: planned.reason }
  const { to, subject, body, text, hash } = planned.plan
  return { email: { to, subject, body, text, hash }, reason: null }
}

/**
 * Queues the confirmed email as a message — ADR-0019: what was rendered for
 * the person is what is stored and sent, retried from the queue, and recorded
 * as `message_sent` by them when it goes.
 */
export async function queueStageEmail(
  ctx: PhiloTenantContext,
  leadId: number,
  plan: StageEmailPlan,
  actor: string,
): Promise<MessageRecord> {
  return queueMessage(ctx, {
    // Where the funnel holds this actor's mail, the confirmed email waits for a person — ADR-0019.
    draft: needsApproval(await approvalForLead(ctx.db, leadId), actor),
    leadId,
    kind: 'stage_email',
    from: plan.config.fromAddress,
    to: plan.to,
    subject: plan.subject,
    bodyText: plan.text,
    bodyHtml: plan.body,
    actor,
  })
}
