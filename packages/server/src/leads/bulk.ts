import { createHash } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import type { ChangeActor } from '../events/feed.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { transaction } from '../db/transaction.ts'
import { leadMessages, leads, sequenceSteps, stages, stageSequences } from '../db/schema.ts'
import { planStageEmail, queueStageEmail, type StageEmailPlan, type StageEmailSkip } from '../email/stage.ts'
import { isEmailConfigured, normalizeEmailAddress, type EmailSettings } from '../email/settings.ts'
import { checkValue, fieldsOf, type FieldDefinition, type FieldValue } from '../fields/service.ts'
import { readFunnelEmailSettings, type FunnelApproval } from '../funnels/service.ts'
import {
  funnelMailConfig,
  MAX_MESSAGE_BODY_LENGTH,
  needsApproval,
  queueMessage,
  sendMessage,
  type MessageDeps,
} from '../messages/service.ts'
import { err, ok, type Result } from '../result.ts'
import { renderStep } from '../sequences/render.ts'
import { SAMPLE_LEAD } from '../email/templates.ts'
import { findLead, moveLeadInTx, updateLead, type LeadRecord } from './service.ts'

/*
 * Bulk actions on leads — ADR-0042. Two calls: a preview works out what would
 * happen to each lead and hashes it, and an apply does it only for the leads
 * whose hash still matches. So nothing reaches a lead that the person was not
 * shown first, and one lead changing underneath does not stop the rest.
 */

/** Leads per action: one full page of the lead list (MAX_PAGE_SIZE). */
export const MAX_BULK_LEADS = 200
export const MAX_BULK_SUBJECT_LENGTH = 200
/** As a follow-up step's body, and small enough to fit the request with every hash beside it. */
export const MAX_BULK_BODY_LENGTH = 10_000

export type BulkError =
  | 'invalid_request'
  | 'too_many_leads'
  | 'invalid_stage'
  | 'invalid_answer'
  | 'invalid_subject'
  | 'invalid_body'
  | 'invalid_template'
  | 'bulk_running'

/** Why a lead is left alone. */
export type BulkSkip =
  | 'not_found'
  | 'spam'
  /** Already in the stage. */
  | 'unchanged'
  | 'no_email'
  | 'not_configured'
  /** An earlier lead in the selection has the same address. */
  | 'duplicate_email'
  /** The message came out empty, too long or broken for this lead. */
  | 'render_failed'

export interface BulkEmail {
  to: string
  subject: string
  /** The plain-text part. */
  text: string
  /** Saved for a person to approve, because the lead's funnel holds this caller's mail — ADR-0019. */
  draft: boolean
}

export interface BulkPreviewItem {
  leadId: number
  name: string | null
  /** The lead's stage now, or null when there is no such lead. */
  stage: { id: number; name: string; funnelId: number } | null
  /** Null when the lead is ready. */
  skipped: BulkSkip | null
  /** Names exactly what would happen to this lead; pass it back to apply. Null when skipped. */
  hash: string | null
  /** What would be sent to the lead, or null. */
  email: BulkEmail | null
  /** A move that asked for the stage's email: why this lead gets none. */
  emailSkipped: StageEmailSkip | null
  /** A move with an answer: the lead has a different one, which is overwritten. */
  replacesAnswer: boolean
}

export interface BulkPreview {
  items: BulkPreviewItem[]
  ready: number
  skipped: number
  /** A move: the target stage, and whether entering it starts follow-ups (ADR-0035). */
  stage: { id: number; name: string; funnelId: number; isTerminal: boolean; startsSequence: boolean } | null
}

export interface BulkResultItem {
  leadId: number
  /**
   * `changed`: no longer what the preview showed, so left alone. `failed`:
   * something went wrong on the server.
   */
  status: 'done' | 'skipped' | 'changed' | 'failed'
  skipped: BulkSkip | null
  /** Whether an email went to the send queue or was saved as a draft. */
  email: 'sending' | 'draft' | null
}

export interface BulkResult {
  results: BulkResultItem[]
  done: number
}

interface MoveAction {
  type: 'move'
  stage: NonNullable<BulkPreview['stage']>
  sendEmail: boolean
  answer: { key: string; value: FieldValue | null } | undefined
}

interface MessageAction {
  type: 'message'
  subject: string
  body: string
  draft: boolean
}

type Action = MoveAction | MessageAction

type Plan = {
  lead: LeadRecord
  hash: string
  email: BulkEmail | null
  emailSkipped: StageEmailSkip | null
  replacesAnswer: boolean
  stageEmail: StageEmailPlan | undefined
  from: string
}

/** Read once per request, so 200 leads of one funnel do not ask 200 times. */
interface Cache {
  approval: Map<number, FunnelApproval>
  mail: Map<number, EmailSettings>
}

async function cached<T>(map: Map<number, T>, key: number, load: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit !== undefined) return hit
  const value = await load()
  map.set(key, value)
  return value
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** The answer to the field the stage asks for — ADR-0024: on a terminal stage, the close reason. */
async function readAnswer(
  ctx: PhiloTenantContext,
  stage: { funnelId: number; askFieldId: number | null },
  raw: unknown,
): Promise<{ key: string; value: FieldValue | null } | undefined> {
  if (stage.askFieldId === null) return undefined
  const field: FieldDefinition | undefined = (await fieldsOf(ctx.db, stage.funnelId)).find((one) => one.id === stage.askFieldId)
  const value = field === undefined ? undefined : checkValue(field, raw)
  // Clearing an answer on many leads is not what the question is for.
  return field === undefined || value === undefined || value === null ? undefined : { key: field.key, value }
}

async function readMove(ctx: PhiloTenantContext, input: Record<string, unknown>): Promise<Result<MoveAction, BulkError>> {
  if (!isId(input['stageId'])) return err('invalid_stage')
  const sendEmail = input['sendEmail'] ?? false
  if (typeof sendEmail !== 'boolean') return err('invalid_request')
  const [stage] = await ctx.db
    .select({
      id: stages.id,
      name: stages.name,
      funnelId: stages.pipelineId,
      isTerminal: stages.isTerminal,
      askFieldId: stages.askFieldId,
    })
    .from(stages)
    .where(eq(stages.id, input['stageId']))
    .limit(1)
  if (stage === undefined) return err('invalid_stage')
  let answer: MoveAction['answer']
  if (input['answer'] !== undefined && input['answer'] !== null) {
    answer = await readAnswer(ctx, stage, input['answer'])
    if (answer === undefined) return err('invalid_answer')
  }
  const [sequence] = await ctx.db
    .select({ stageId: stageSequences.stageId })
    .from(stageSequences)
    .innerJoin(sequenceSteps, eq(sequenceSteps.stageId, stageSequences.stageId))
    .where(and(eq(stageSequences.stageId, stage.id), eq(stageSequences.enabled, true)))
    .limit(1)
  const { askFieldId: _, ...target } = stage
  return ok({ type: 'move', stage: { ...target, startsSequence: sequence !== undefined }, sendEmail, answer })
}

async function readMessage(ctx: PhiloTenantContext, input: Record<string, unknown>): Promise<Result<MessageAction, BulkError>> {
  const { subject, body } = input
  const draft = input['draft'] ?? false
  if (typeof draft !== 'boolean') return err('invalid_request')
  if (typeof subject !== 'string' || subject.trim() === '' || subject.length > MAX_BULK_SUBJECT_LENGTH) return err('invalid_subject')
  if (typeof body !== 'string' || body.trim() === '' || body.length > MAX_BULK_BODY_LENGTH) return err('invalid_body')
  // Said once for the whole message, rather than as a broken render per lead.
  const sample = await renderStep(ctx, { ...SAMPLE_LEAD, funnelId: 0 }, { subject, body }, false)
  if (!sample.ok) return { ok: false, error: 'invalid_template', key: sample.message }
  return ok({ type: 'message', subject, body, draft })
}

async function readAction(ctx: PhiloTenantContext, raw: unknown): Promise<Result<Action, BulkError>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_request')
  const input = raw as Record<string, unknown>
  if (input['type'] === 'move') return await readMove(ctx, input)
  if (input['type'] === 'message') return await readMessage(ctx, input)
  return err('invalid_request')
}

function hashOf(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

async function holds(ctx: PhiloTenantContext, cache: Cache, funnelId: number, actor: string): Promise<boolean> {
  const approval = await cached(
    cache.approval,
    funnelId,
    async () => (await readFunnelEmailSettings(ctx.db, funnelId))?.approval ?? 'off',
  )
  return needsApproval(approval, actor)
}

async function planMove(
  ctx: PhiloTenantContext,
  action: MoveAction,
  lead: LeadRecord,
  actor: string,
  cache: Cache,
): Promise<Plan | BulkSkip> {
  if (lead.stageId === action.stage.id) return 'unchanged'
  let stageEmail: StageEmailPlan | undefined
  let emailSkipped: StageEmailSkip | null = null
  if (action.sendEmail) {
    const planned = await planStageEmail(ctx, ctx.urls.appUrl, lead.id, action.stage.id)
    if (planned.ok) stageEmail = planned.plan
    else emailSkipped = planned.reason
  }
  const email =
    stageEmail === undefined
      ? null
      : {
          to: stageEmail.to,
          subject: stageEmail.subject,
          text: stageEmail.text,
          draft: await holds(ctx, cache, lead.funnelId, actor),
        }
  const stored = action.answer === undefined ? undefined : lead.fieldValues[action.answer.key]
  const replacesAnswer =
    stored !== undefined && stored !== null && JSON.stringify(stored) !== JSON.stringify(action.answer?.value)
  return {
    lead,
    hash: hashOf([
      'move',
      lead.id,
      lead.stageId,
      action.stage.id,
      action.stage.startsSequence,
      action.answer ?? null,
      replacesAnswer,
      stageEmail?.hash ?? emailSkipped,
      email?.draft ?? null,
    ]),
    email,
    emailSkipped,
    replacesAnswer,
    stageEmail,
    from: '',
  }
}

async function planMessage(
  ctx: PhiloTenantContext,
  action: MessageAction,
  lead: LeadRecord,
  actor: string,
  cache: Cache,
  taken: Set<string>,
): Promise<Plan | BulkSkip> {
  const to = lead.email === null ? undefined : normalizeEmailAddress(lead.email)
  if (to === undefined) return 'no_email'
  const config = await cached(cache.mail, lead.funnelId, () => funnelMailConfig(ctx.db, lead.funnelId))
  if (!isEmailConfigured(config)) return 'not_configured'
  if (taken.has(to.toLowerCase())) return 'duplicate_email'
  const rendered = await renderStep(ctx, lead, action)
  // A header line, so whitespace is collapsed as a composed subject's is.
  const subject = rendered.ok ? rendered.subject.replace(/\s+/g, ' ') : ''
  if (!rendered.ok || subject === '' || rendered.body === '' || rendered.body.length > MAX_MESSAGE_BODY_LENGTH) {
    return 'render_failed'
  }
  taken.add(to.toLowerCase())
  const draft = action.draft || (await holds(ctx, cache, lead.funnelId, actor))
  // The lead's newest outgoing message is part of what was previewed: once
  // this one is stored the hash is spent, so a repeated request sends nothing.
  const [last] = await ctx.db
    .select({ id: leadMessages.id })
    .from(leadMessages)
    .where(and(eq(leadMessages.leadId, lead.id), eq(leadMessages.direction, 'out')))
    .orderBy(desc(leadMessages.id))
    .limit(1)
  return {
    lead,
    hash: hashOf(['message', lead.id, to, subject, rendered.body, draft, last?.id ?? 0]),
    email: { to, subject, text: rendered.body, draft },
    emailSkipped: null,
    replacesAnswer: false,
    stageEmail: undefined,
    from: config.fromAddress,
  }
}

async function plan(
  ctx: PhiloTenantContext,
  action: Action,
  leadId: number,
  actor: string,
  cache: Cache,
  taken: Set<string>,
): Promise<{ lead: LeadRecord | undefined; outcome: Plan | BulkSkip }> {
  const lead = await findLead(ctx.db, leadId)
  if (lead === undefined) return { lead, outcome: 'not_found' }
  if (lead.isSpam) return { lead, outcome: 'spam' }
  const outcome =
    action.type === 'move'
      ? await planMove(ctx, action, lead, actor, cache)
      : await planMessage(ctx, action, lead, actor, cache, taken)
  return { lead, outcome }
}

/** What the action would do to each lead, in the order given. Changes and sends nothing. */
export async function previewBulk(
  ctx: PhiloTenantContext,
  input: { leadIds?: unknown; action?: unknown },
  actor: string,
): Promise<Result<BulkPreview, BulkError>> {
  if (!Array.isArray(input.leadIds) || input.leadIds.length === 0 || !input.leadIds.every(isId)) return err('invalid_request')
  const leadIds = [...new Set(input.leadIds)]
  if (leadIds.length > MAX_BULK_LEADS) return err('too_many_leads')
  const action = await readAction(ctx, input.action)
  if (!action.ok) return action

  const cache: Cache = { approval: new Map(), mail: new Map() }
  const taken = new Set<string>()
  const items: BulkPreviewItem[] = []
  for (const leadId of leadIds) {
    const { lead, outcome } = await plan(ctx, action.value, leadId, actor, cache, taken)
    const ready = typeof outcome === 'string' ? undefined : outcome
    items.push({
      leadId,
      name: lead?.name ?? null,
      stage: lead === undefined ? null : { id: lead.stageId, name: lead.stageName, funnelId: lead.funnelId },
      skipped: typeof outcome === 'string' ? outcome : null,
      hash: ready?.hash ?? null,
      email: ready?.email ?? null,
      emailSkipped: ready?.emailSkipped ?? null,
      replacesAnswer: ready?.replacesAnswer ?? false,
    })
  }
  const ready = items.filter((item) => item.skipped === null).length
  return ok({
    items,
    ready,
    skipped: items.length - ready,
    stage: action.value.type === 'move' ? action.value.stage : null,
  })
}

/** One apply at a time per business, so a double click cannot run the same preview twice side by side. */
const runningOf = perTenantState(() => ({ busy: false }))

/**
 * Applies the action to each lead whose `hash` still names what would happen
 * to it. One lead at a time, each in its own transaction and with its own
 * timeline entries, exactly as if it had been done from the lead's page.
 */
export async function applyBulk(
  deps: MessageDeps,
  input: { items?: unknown; action?: unknown },
  actor: ChangeActor,
): Promise<Result<BulkResult, BulkError>> {
  const ctx = deps.tenant
  if (!Array.isArray(input.items) || input.items.length === 0) return err('invalid_request')
  const wanted = new Map<number, string>()
  for (const raw of input.items as unknown[]) {
    const item = raw as { leadId?: unknown; hash?: unknown } | null
    if (typeof item !== 'object' || item === null || !isId(item.leadId) || typeof item.hash !== 'string') return err('invalid_request')
    wanted.set(item.leadId, item.hash)
  }
  if (wanted.size > MAX_BULK_LEADS) return err('too_many_leads')

  const running = runningOf(ctx)
  if (running.busy) return err('bulk_running')
  running.busy = true
  const queued: number[] = []
  try {
    const action = await readAction(ctx, input.action)
    if (!action.ok) return action
    const cache: Cache = { approval: new Map(), mail: new Map() }
    const taken = new Set<string>()
    const results: BulkResultItem[] = []
    for (const [leadId, hash] of wanted) {
      try {
        const { outcome } = await plan(ctx, action.value, leadId, actor, cache, taken)
        if (typeof outcome === 'string') results.push({ leadId, status: 'skipped', skipped: outcome, email: null })
        else if (outcome.hash !== hash) results.push({ leadId, status: 'changed', skipped: null, email: null })
        else if (action.value.type === 'move') results.push(await applyMove(ctx, action.value, outcome, actor, queued))
        else results.push(await applyMessage(ctx, outcome, actor, queued))
      } catch (error: unknown) {
        console.error(`bulk ${action.value.type}: lead ${leadId} failed`, error)
        results.push({ leadId, status: 'failed', skipped: null, email: null })
      }
    }
    return ok({ results, done: results.filter((one) => one.status === 'done').length })
  } finally {
    running.busy = false
    // One after another, not all at once: a mail server that sees 200
    // connections open together refuses most of them. Anything a restart cuts
    // off is still queued, and the minute sweep takes it.
    void (async () => {
      for (const id of queued) await sendMessage(deps, id)
    })()
  }
}

async function applyMove(
  ctx: PhiloTenantContext,
  action: MoveAction,
  planned: Plan,
  actor: ChangeActor,
  queued: number[],
): Promise<BulkResultItem> {
  const { lead } = planned
  const moved = await transaction(ctx, async (tx) => {
    // Read again inside the move's own transaction: someone may have moved it since the plan.
    const [current] = await tx.select({ stageId: leads.currentStageId }).from(leads).where(eq(leads.id, lead.id)).limit(1)
    if (current?.stageId !== lead.stageId) return false
    return (await moveLeadInTx(tx, lead.id, action.stage.id, actor)) === 'moved'
  })
  if (!moved) return { leadId: lead.id, status: 'changed', skipped: null, email: null }
  // After the move, so the answer is checked against the funnel that asked for it.
  if (action.answer !== undefined) {
    const saved = await updateLead(ctx, lead.id, { fieldValues: { [action.answer.key]: action.answer.value } }, actor)
    if (!saved.ok) console.error(`bulk move: lead ${lead.id} moved, but its answer was refused: ${saved.error}`)
  }
  let email: BulkResultItem['email'] = null
  if (planned.stageEmail !== undefined) {
    try {
      const message = await queueStageEmail(ctx, lead.id, planned.stageEmail, actor)
      if (message.status === 'queued') queued.push(message.id)
      email = message.status === 'queued' ? 'sending' : 'draft'
    } catch (error: unknown) {
      // The move is committed, so it is still announced and reported; the count of emails says one is missing.
      console.error(`bulk move: lead ${lead.id} moved, but its stage email was not queued`, error)
    }
  }
  await ctx.feed.publishLead(ctx.db, 'lead.stage_changed', lead.id, actor, {
    id: lead.stageId,
    name: lead.stageName,
    funnelId: lead.funnelId,
  })
  return { leadId: lead.id, status: 'done', skipped: null, email }
}

async function applyMessage(
  ctx: PhiloTenantContext,
  planned: Plan,
  actor: ChangeActor,
  queued: number[],
): Promise<BulkResultItem> {
  const email = planned.email!
  const message = await queueMessage(ctx, {
    leadId: planned.lead.id,
    kind: 'composed',
    from: planned.from,
    to: email.to,
    subject: email.subject,
    bodyText: email.text,
    bodyHtml: null,
    actor,
    draft: email.draft,
  })
  if (message.status === 'queued') queued.push(message.id)
  return { leadId: planned.lead.id, status: 'done', skipped: null, email: email.draft ? 'draft' : 'sending' }
}
