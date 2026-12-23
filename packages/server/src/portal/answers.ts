import { and, eq } from 'drizzle-orm'
import { chatPushDeps } from '../chat/alerts.ts'
import type { Db } from '../db/index.ts'
import { leadEvents, leads, stages } from '../db/schema.ts'
import { coerceIntakeValue, fieldsOf, type FieldDefinition, type FieldValue } from '../fields/service.ts'
import type { FormDefinition, FormQuestion } from '../forms/definition.ts'
import { readSubmission } from '../forms/submission.ts'
import { translator } from '../i18n/catalog.ts'
import type { Language } from '../i18n/languages.ts'
import { addAttachment, type AttachmentQuota } from '../leads/attachments.ts'
import { updateLead } from '../leads/service.ts'
import { sendPushToUsers } from '../push/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { urlUnder } from '../trim-slashes.ts'
import { readPortalRequests, requestQuestions } from './requests.ts'

/*
 * What the portal asks a lead for, and what it does with the answers —
 * ADR-0041, 19.1b. The questions are the current stage's requests that are
 * still missing; answers fill the lead's fields and attachments directly.
 */

/** The actor a lead's own portal answers are recorded under. */
export const PORTAL_ACTOR = 'lead'

export interface PortalForm {
  fields: FieldDefinition[]
  questions: FormQuestion[]
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
}

/** File requests this lead has already answered on the portal, from its own events. */
async function answeredFiles(db: Db, leadId: number): Promise<Set<string>> {
  const rows = await db
    .select({ payload: leadEvents.payload })
    .from(leadEvents)
    .where(and(eq(leadEvents.leadId, leadId), eq(leadEvents.type, 'portal_answered')))
  const answered = new Set<string>()
  for (const row of rows) {
    try {
      const files = (JSON.parse(row.payload) as { files?: unknown }).files
      if (Array.isArray(files)) for (const id of files) if (typeof id === 'string') answered.add(id)
    } catch {
      // A payload that will not parse answers nothing.
    }
  }
  return answered
}

/** The questions still open for this lead in its current stage. */
export async function portalForm(db: Db, leadId: number): Promise<PortalForm> {
  const [row] = await db
    .select({ fieldValues: leads.fieldValues, funnelId: stages.pipelineId, requests: stages.portalRequests })
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .where(eq(leads.id, leadId))
    .limit(1)
  if (row === undefined) return { fields: [], questions: [] }
  const requests = readPortalRequests(row.requests)
  if (requests.fields.length === 0 && requests.files.length === 0) return { fields: [], questions: [] }
  const fields = await fieldsOf(db, row.funnelId)
  let values: Record<string, unknown> = {}
  try {
    values = JSON.parse(row.fieldValues) as Record<string, unknown>
  } catch {
    values = {}
  }
  const missing = new Set(fields.filter((field) => isEmpty(values[field.key])).map((field) => field.key))
  const labels = new Map(fields.map((field) => [field.key, field.label]))
  const questions = requestQuestions(requests, labels, missing, await answeredFiles(db, leadId))
  return { fields, questions }
}

/** The questions as a form definition, so the form page's controls and checks apply. */
export function portalDefinition(questions: FormQuestion[], submitLabel: string): FormDefinition {
  return { title: '', intro: null, submitLabel, successMessage: '', redirectUrl: null, accent: null, questions }
}

export type PortalAnswerResult =
  | { ok: true; saved: number }
  | { ok: false; errors: Record<string, string>; values: Record<string, string[]> }

/**
 * Reads and stores a lead's answers. Only the questions open right now are
 * read; anything else in the post is dropped. An answer that does not fit its
 * field is refused with the others kept, so the lead can fix just that one.
 */
export async function submitPortalAnswers(
  ctx: PhiloTenantContext,
  leadId: number,
  raw: Record<string, string | File | (string | File)[]>,
  options: { quota: AttachmentQuota; language: Language },
): Promise<PortalAnswerResult> {
  const t = translator(options.language)
  const { fields, questions } = await portalForm(ctx.db, leadId)
  const read = await readSubmission(portalDefinition(questions, ''), fields, raw, t)
  const errors = { ...read.errors }

  const fieldValues: Record<string, FieldValue> = {}
  for (const question of questions) {
    if (question.kind !== 'field' || errors[question.id] !== undefined) continue
    const given = read.payload[question.id]
    if (given === undefined) continue
    const field = fields.find((candidate) => candidate.key === question.field)
    if (field === undefined) continue
    const value = coerceIntakeValue(field, given)
    if (value === undefined) errors[question.id] = t('portal', 'doesNotFit')
    else fieldValues[field.key] = value
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors, values: read.values }

  const keys = Object.keys(fieldValues)
  if (keys.length === 0 && read.files.length === 0) {
    return { ok: false, errors: { _form: t('portal', 'nothingSent') }, values: read.values }
  }

  if (keys.length > 0) {
    const updated = await updateLead(ctx, leadId, { fieldValues }, PORTAL_ACTOR)
    if (!updated.ok) return { ok: false, errors: { _form: t('portal', 'notSaved') }, values: read.values }
  }
  let stored = 0
  // A request counts as answered only by a file that was kept; the rest stay open and say so.
  const answered = new Set<string>()
  for (const file of read.files) {
    const added = await addAttachment(
      ctx,
      leadId,
      { filename: file.filename, contentType: file.contentType, data: file.data },
      PORTAL_ACTOR,
      options.quota,
    )
    if (added.ok) {
      stored += 1
      answered.add(file.questionId)
    } else {
      console.error(`portal answers for lead ${leadId}: a file was not stored (${added.error})`)
      errors[file.questionId] = t('portal', 'notSaved')
    }
  }
  for (const id of answered) delete errors[id]
  if (stored === 0 && keys.length === 0) return { ok: false, errors, values: read.values }

  // Keys and request ids only: what was asked, never what was answered.
  await ctx.db.insert(leadEvents).values({
    leadId,
    type: 'portal_answered',
    payload: JSON.stringify({ fields: keys, files: [...answered].map((id) => id.replace(/^file__/, '')), fileCount: stored }),
    actor: PORTAL_ACTOR,
    createdAt: new Date(),
  })
  await ctx.feed.publishLead(ctx.db, 'lead.updated', leadId, 'system')
  await alertStaff(ctx, leadId)
  if (Object.keys(errors).length > 0) return { ok: false, errors, values: read.values }
  return { ok: true, saved: keys.length + stored }
}

/** In the app, and by push to everyone, as a new chat is. Never throws. */
async function alertStaff(ctx: PhiloTenantContext, leadId: number): Promise<void> {
  try {
    const [lead] = await ctx.db.select({ name: leads.name }).from(leads).where(eq(leads.id, leadId)).limit(1)
    const notification = {
      title: 'A lead sent answers from the portal',
      body: lead?.name ?? `Lead ${leadId}`,
      navigate: urlUnder(ctx.urls.appUrl, `/leads/${leadId}`),
      tag: `philo-portal-${leadId}`,
    }
    ctx.live.publish(notification)
    const push = chatPushDeps(ctx)
    if (push === undefined) return
    const alert = { title: notification.title, body: 'Open Philo to read them.' }
    await sendPushToUsers(push, 'everyone', { notification, alert }, `portal ${leadId}`)
  } catch (error: unknown) {
    console.error(`portal answers for lead ${leadId}: alert failed`, error)
  }
}
