import { and, asc, eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import type { Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { emailTemplates, stages } from '../db/schema.ts'
import { findLead, type LeadRecord } from '../leads/service.ts'
import { buildContext, renderBodyResult, renderSubjectResult, type TemplateContext } from './render.ts'
import { generatedText, templateTextResult } from './text.ts'
import type { EmailTrigger, StageEmailTrigger } from './service.ts'
import { readFunnelEmailSettings } from '../funnels/service.ts'
import { readEmailSettings, withFunnelOverrides } from './settings.ts'

/** The pair the MVP sends. Mirrors the `trigger` column's enum — DESIGN.md (Email). */
export const TEMPLATE_TRIGGERS = ['new_lead_notify', 'new_lead_ack'] as const satisfies readonly EmailTrigger[]

/**
 * Handlebars source, not the rendered header — `renderSubject` caps what
 * actually reaches a header at MAX_SUBJECT_LENGTH, and a subject written with a
 * block helper in it is longer as source than as output.
 */
export const MAX_TEMPLATE_SUBJECT_LENGTH = 500

/**
 * Chosen against the 64 KiB request ceiling in app.ts, which counts bytes while
 * this counts UTF-16 code units. For text — three UTF-8 bytes per unit at worst
 * — a full-length body and subject together come to about 61 KiB, so this cap is
 * what refuses an over-long template and the operator gets a named field back.
 *
 * Not a guarantee, and deliberately not one: JSON escapes a control character to
 * `\uXXXX`, six bytes for one unit, so a body made of them trips the body limit
 * first and comes back as a 413. That is a refusal either way, and the shape of
 * input that reaches it is not one an editor produces — web/src/api.ts names the
 * 413 rather than pretending it cannot happen.
 */
export const MAX_TEMPLATE_BODY_LENGTH = 20_000

export interface EmailTemplateRecord {
  trigger: EmailTrigger
  subject: string
  body: string
  /** The plain-text part's own source, or null: made from the HTML — #175. */
  textBody: string | null
  enabled: boolean
  updatedAt: string
}

export type EmailTemplateError =
  | 'not_found'
  | 'invalid_subject'
  | 'invalid_body'
  | 'invalid_text_body'
  | 'invalid_enabled'
  | 'invalid_subject_template'
  | 'invalid_body_template'
  | 'invalid_text_body_template'
  | 'invalid_lead'
  | 'not_deletable'

/**
 * Like `Result`, plus the sentence Handlebars gave. The two template codes are
 * useless without it: "that is not valid Handlebars" does not tell an operator
 * which brace they left open. Same shape as `TestEmailResult` in service.ts,
 * which carries an SMTP server's complaint for the same reason.
 */
export type TemplateResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: EmailTemplateError; detail?: string | undefined }

function fail<T>(error: EmailTemplateError, detail?: string): TemplateResult<T> {
  return { ok: false, error, ...(detail === undefined ? {} : { detail }) }
}

/**
 * The lead a preview renders against when none is named — so the editor works
 * on an instance that has not taken a lead yet, which is exactly when the
 * templates are being written. Pre-screening answers only: no DOT/DQ fields
 * (AGENTS.md, Scope Guardrail).
 */
export const SAMPLE_LEAD = {
  /** Not a real row. Numbered so `{{lead_url}}` previews as a link and not as `/leads/0`. */
  id: 1,
  name: 'Sample Applicant',
  email: 'applicant@example.com',
  phone: '555-0100',
  source: 'Careers page',
  fields: {
    years_experience: '6',
    endorsements: 'Hazmat, Tanker',
    equipment: 'Dry van',
    available_from: 'Immediately',
  } as Record<string, unknown>,
} satisfies Pick<LeadRecord, 'id' | 'name' | 'email' | 'phone' | 'source' | 'fields'>

const STAGE_TRIGGER = /^stage_changed:([1-9][0-9]{0,15})$/

/** The trigger of a stage's email — ADR-0019. By id, so a rename keeps it. */
export function stageTrigger(stageId: number): StageEmailTrigger {
  return `stage_changed:${stageId}`
}

/** The stage a trigger names, or undefined for the two arrival emails. */
export function stageIdOf(trigger: string): number | undefined {
  const match = STAGE_TRIGGER.exec(trigger)
  if (match === null) return undefined
  const id = Number(match[1])
  return Number.isSafeInteger(id) ? id : undefined
}

export function isEmailTrigger(value: string): value is EmailTrigger {
  return (TEMPLATE_TRIGGERS as readonly string[]).includes(value) || stageIdOf(value) !== undefined
}

async function stageInFunnel(db: Executor, funnelId: number, stageId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: stages.id })
    .from(stages)
    .where(and(eq(stages.id, stageId), eq(stages.pipelineId, funnelId)))
    .limit(1)
  return row !== undefined
}

function toRecord(row: {
  trigger: EmailTrigger
  subject: string
  body: string
  textBody: string | null
  enabled: boolean
  updatedAt: Date
}): EmailTemplateRecord {
  return { ...row, updatedAt: row.updatedAt.toISOString() }
}

const TEMPLATE_COLUMNS = {
  trigger: emailTemplates.trigger,
  subject: emailTemplates.subject,
  body: emailTemplates.body,
  textBody: emailTemplates.textBody,
  enabled: emailTemplates.enabled,
  updatedAt: emailTemplates.updatedAt,
} as const

/**
 * One funnel's templates — ADR-0009. Ordered by id, which is seed order — so
 * the editor's two panels never swap places.
 */
export async function listEmailTemplates(ctx: PhiloTenantContext, funnelId: number): Promise<EmailTemplateRecord[]> {
  const { db } = ctx
  return (await db
    .select(TEMPLATE_COLUMNS)
    .from(emailTemplates)
    .where(eq(emailTemplates.pipelineId, funnelId))
    .orderBy(asc(emailTemplates.id)))
    .map(toRecord)
}

function scoped(funnelId: number, trigger: EmailTrigger) {
  return and(eq(emailTemplates.pipelineId, funnelId), eq(emailTemplates.trigger, trigger))
}

export async function getEmailTemplate(
  ctx: PhiloTenantContext,
  funnelId: number,
  trigger: EmailTrigger,
): Promise<EmailTemplateRecord | undefined> {
  const { db } = ctx
  const [row] = await db
    .select(TEMPLATE_COLUMNS)
    .from(emailTemplates)
    .where(scoped(funnelId, trigger))
    .limit(1)
  return row === undefined ? undefined : toRecord(row)
}

/** What a template is: the halves that get rendered, plus whether it fires. */
interface TemplateFields {
  subject: string
  body: string
  textBody: string | null
  enabled: boolean
}

/**
 * What an edit starts from: the stored template, or, for a stage of this
 * funnel that has no email yet, an empty one the edit must fill — ADR-0019.
 * Stage emails are made by saving one; none are seeded.
 */
async function editBase(
  ctx: PhiloTenantContext,
  funnelId: number,
  trigger: EmailTrigger,
): Promise<{ fields: TemplateFields; stored: boolean } | undefined> {
  const stored = await getEmailTemplate(ctx, funnelId, trigger)
  if (stored !== undefined) return { fields: await fieldsOf(stored), stored: true }
  const stageId = stageIdOf(trigger)
  if (stageId === undefined || !(await stageInFunnel(ctx.db, funnelId, stageId))) return undefined
  return { fields: { subject: '', body: '', textBody: null, enabled: true }, stored: false }
}

/**
 * The writable columns, picked out rather than spread from the record —
 * a spread would carry `trigger` and the serialized `updatedAt` into the
 * update's `set`, where the string date is not a date the driver can bind.
 */
function fieldsOf(record: EmailTemplateRecord): TemplateFields {
  return { subject: record.subject, body: record.body, textBody: record.textBody, enabled: record.enabled }
}

function text(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length > max) return undefined
  // Empty is refused rather than stored: a template with no subject or no body
  // is one that sends a blank email, which is worse than not sending at all.
  return raw.trim() === '' ? undefined : raw
}

/**
 * Patch semantics, matching the settings route above it: a key the body leaves
 * out keeps its stored value.
 */
function applyPatch(
  current: TemplateFields,
  patch: Record<string, unknown>,
): TemplateResult<TemplateFields> {
  const next = { ...current }

  if ('subject' in patch) {
    // Trimmed on the way in — a subject is a single header line, and leading
    // whitespace in one is invisible in the editor and wrong in the mailbox.
    const subject = text(patch['subject'], MAX_TEMPLATE_SUBJECT_LENGTH)
    if (subject === undefined) return fail('invalid_subject')
    next.subject = subject.trim()
  }
  if ('body' in patch) {
    // Not trimmed: a body is HTML the operator laid out, and whitespace in it
    // is theirs to keep.
    const body = text(patch['body'], MAX_TEMPLATE_BODY_LENGTH)
    if (body === undefined) return fail('invalid_body')
    next.body = body
  }
  if ('textBody' in patch) {
    // Null or blank goes back to text made from the HTML; a blank override
    // would otherwise be a text part that says nothing — #175.
    const raw = patch['textBody']
    if (raw === null || (typeof raw === 'string' && raw.trim() === '')) next.textBody = null
    else {
      const textBody = text(raw, MAX_TEMPLATE_BODY_LENGTH)
      if (textBody === undefined) return fail('invalid_text_body')
      next.textBody = textBody
    }
  }
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return fail('invalid_enabled')
    next.enabled = patch['enabled']
  }

  return { ok: true, value: next }
}

/** What a template renders to, with the lead it was rendered against. */
export interface TemplatePreview {
  subject: string
  body: string
  /** The plain-text part as it would be sent: the override rendered, or text made from `body`. */
  text: string
  /** True when `text` was made from the HTML because there is no override. */
  textGenerated: boolean
  /**
   * The body's source as text, `{{variables}}` intact: where an editor starts
   * a hand-written text part from.
   */
  generatedTextSource: string
  /** Null when the built-in sample was used rather than a stored lead. */
  leadId: number | null
}

/**
 * The context a preview renders in: a real lead when one is named, the sample
 * otherwise. `{{business.name}}`, `{{funnel.name}}` and `{{lead_url}}` come from
 * the same settings the send path reads — the edited template's funnel's — so a
 * preview is a statement about the real thing.
 */
async function previewContext(
  db: Db,
  appUrl: string,
  funnelId: number,
  rawLeadId: unknown,
): Promise<TemplateResult<{ context: TemplateContext; leadId: number | null }>> {
  const funnel = await readFunnelEmailSettings(db, funnelId)
  const config = withFunnelOverrides(await readEmailSettings(db), funnel)
  const options = {
    businessName: config.businessName,
    fromName: config.fromName,
    funnelName: funnel?.name ?? '',
    appUrl,
  }

  if (rawLeadId === undefined || rawLeadId === null) {
    return { ok: true, value: { context: buildContext(SAMPLE_LEAD, options), leadId: null } }
  }
  if (!Number.isInteger(rawLeadId)) return fail('invalid_lead')

  const lead = await findLead(db, rawLeadId as number)
  if (lead === undefined) return fail('invalid_lead')
  return { ok: true, value: { context: buildContext(lead, options), leadId: lead.id } }
}

/**
 * Renders a draft — the boxes as they are typed, falling back to what is stored
 * for anything the caller left out. Nothing is written: this is what makes
 * edit → preview a loop that costs no saves, and it is the same code the save
 * path runs to decide whether a template is valid at all.
 */
export async function previewEmailTemplate(
  ctx: PhiloTenantContext,
  appUrl: string,
  funnelId: number,
  trigger: EmailTrigger,
  input: Record<string, unknown>,
): Promise<TemplateResult<TemplatePreview>> {
  const { db } = ctx
  const base = await editBase(ctx, funnelId, trigger)
  if (base === undefined) return fail('not_found')

  const draft = applyPatch(base.fields, input)
  if (!draft.ok) return draft
  // A stage email not saved yet has nothing stored to fall back on.
  if (draft.value.subject === '') return fail('invalid_subject')
  if (draft.value.body === '') return fail('invalid_body')

  const resolved = await previewContext(db, appUrl, funnelId, input['leadId'])
  if (!resolved.ok) return resolved

  const subject = renderSubjectResult(draft.value.subject, resolved.value.context)
  if (!subject.ok) return fail('invalid_subject_template', subject.message)
  const body = renderBodyResult(draft.value.body, resolved.value.context)
  if (!body.ok) return fail('invalid_body_template', body.message)
  const plain = templateTextResult(draft.value.textBody, body.value, resolved.value.context)
  if (!plain.ok) return fail('invalid_text_body_template', plain.message)

  return {
    ok: true,
    value: {
      subject: subject.value,
      body: body.value,
      text: plain.value,
      textGenerated: draft.value.textBody === null,
      generatedTextSource: generatedText(draft.value.body),
      leadId: resolved.value.leadId,
    },
  }
}

/**
 * Saves an edit, but only one that renders. Handlebars compiles lazily, so a
 * template with an unclosed block is accepted by `compile` and only throws when
 * a lead is finally put through it — by which time the send path has already
 * swallowed it as "no email" (see service.ts). Rendering it here against the
 * sample is what turns that into a message someone can act on.
 */
export async function updateEmailTemplate(
  ctx: PhiloTenantContext,
  appUrl: string,
  funnelId: number,
  trigger: EmailTrigger,
  patch: Record<string, unknown>,
): Promise<TemplateResult<EmailTemplateRecord>> {
  const { db } = ctx
  const base = await editBase(ctx, funnelId, trigger)
  if (base === undefined) return fail('not_found')

  const next = applyPatch(base.fields, patch)
  if (!next.ok) return next
  // Creating a stage email takes both halves; there is nothing to keep.
  if (next.value.subject === '') return fail('invalid_subject')
  if (next.value.body === '') return fail('invalid_body')

  // Only when there is new source to check, so a patch that touches nothing but
  // `enabled` cannot be refused by source it did not write.
  //
  // Deliberately against the sample rather than any lead the caller named: the
  // question here is whether the template is well-formed, and one lead's data
  // must not be what decides whether a save is allowed.
  if ('subject' in patch || 'body' in patch || 'textBody' in patch) {
    const rendered = await previewEmailTemplate(ctx, appUrl, funnelId, trigger, {
      subject: next.value.subject,
      body: next.value.body,
      textBody: next.value.textBody,
    })
    if (!rendered.ok) return rendered
  }

  const [row] = base.stored
    ? await db.update(emailTemplates).set(next.value).where(scoped(funnelId, trigger)).returning(TEMPLATE_COLUMNS)
    : await db
        .insert(emailTemplates)
        .values({ pipelineId: funnelId, trigger, ...next.value })
        .returning(TEMPLATE_COLUMNS)
  if (row === undefined) return fail('not_found')
  return { ok: true, value: toRecord(row) }
}

/**
 * Removes a stage's email — ADR-0019. The two arrival emails are part of every
 * funnel and are switched off rather than deleted.
 */
export async function deleteEmailTemplate(ctx: PhiloTenantContext, funnelId: number, trigger: EmailTrigger): Promise<TemplateResult<null>> {
  const { db } = ctx
  if (stageIdOf(trigger) === undefined) return fail('not_deletable')
  const removed = await db.delete(emailTemplates).where(scoped(funnelId, trigger)).returning({ id: emailTemplates.id })
  if (removed.length === 0) return fail('not_found')
  return { ok: true, value: null }
}
