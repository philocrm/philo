import { and, asc, desc, eq } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenant } from '../db/dialect.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import { leadSequenceRuns, sequenceSteps, stageSequences, stages } from '../db/schema.ts'
import { findLead } from '../leads/service.ts'
import { SAMPLE_LEAD } from '../email/templates.ts'
import { err, ok, type Result } from '../result.ts'
import { renderStep } from './render.ts'
import { stopRunInTx } from './runs.ts'

/** ADR-0035's bounds. */
export const MAX_STEPS = 10
export const MAX_DELAY_MINUTES = 90 * 24 * 60
export const MAX_STEP_SUBJECT = 200
export const MAX_STEP_BODY = 10_000
const CHANNEL = /^[a-z][a-z0-9_-]{0,31}$/

export type SendMode = 'draft' | 'send'

export interface SequenceStep {
  delayMinutes: number
  channel: string
  subject: string
  body: string
  sendMode: SendMode
  /** Held, once due, until the lead starts a new visit on the operator's site — ADR-0037. */
  waitForVisit: boolean
}

export interface StageSequence {
  stageId: number
  enabled: boolean
  businessHours: boolean
  steps: SequenceStep[]
}

export type SequenceError = 'not_found' | 'invalid_request' | 'invalid_step' | 'invalid_template'

export interface LeadSequenceRun {
  id: number
  stageId: number
  status: 'active' | 'done' | 'stopped'
  /** Steps taken so far. */
  stepsTaken: number
  steps: number
  nextAt: string | null
  stopReason: string | null
  startedAt: string
  endedAt: string | null
}

async function stageExists(db: Executor, stageId: number): Promise<boolean> {
  return (await db.select({ id: stages.id }).from(stages).where(eq(stages.id, stageId)).limit(1)).length > 0
}

async function stepsOf(db: Executor, stageId: number): Promise<SequenceStep[]> {
  const rows = await db
    .select()
    .from(sequenceSteps)
    .where(eq(sequenceSteps.stageId, stageId))
    .orderBy(asc(sequenceSteps.position))
  return rows.map((row) => ({
    delayMinutes: row.delayMinutes,
    channel: row.channel,
    subject: row.subject,
    body: row.body,
    sendMode: row.sendMode,
    waitForVisit: row.waitForVisit,
  }))
}

/** A stage's sequence; a stage without one reads as off with no steps. */
export async function getSequence(
  ctx: PhiloTenantContext,
  stageId: number,
): Promise<Result<StageSequence, SequenceError>> {
  if (!(await stageExists(ctx.db, stageId))) return err('not_found')
  const [row] = await ctx.db.select().from(stageSequences).where(eq(stageSequences.stageId, stageId)).limit(1)
  return ok({
    stageId,
    enabled: row?.enabled ?? false,
    businessHours: row?.businessHours ?? true,
    steps: await stepsOf(ctx.db, stageId),
  })
}

/** Reads one step from a request; `undefined` names a bad one. */
function readStep(input: unknown): SequenceStep | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const value = input as Record<string, unknown>
  const delay = value['delayMinutes']
  if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_MINUTES) return undefined
  const channel = value['channel'] ?? 'email'
  if (typeof channel !== 'string' || !CHANNEL.test(channel)) return undefined
  const subject = value['subject'] ?? ''
  if (typeof subject !== 'string' || subject.length > MAX_STEP_SUBJECT) return undefined
  if (channel === 'email' && subject.trim() === '') return undefined
  const body = value['body']
  if (typeof body !== 'string' || body.trim() === '' || body.length > MAX_STEP_BODY) return undefined
  const sendMode = value['sendMode'] ?? 'draft'
  if (sendMode !== 'draft' && sendMode !== 'send') return undefined
  const waitForVisit = value['waitForVisit'] ?? false
  if (typeof waitForVisit !== 'boolean') return undefined
  return { delayMinutes: delay, channel, subject: channel === 'email' ? subject : '', body, sendMode, waitForVisit }
}

export function readSteps(input: unknown): Result<SequenceStep[], SequenceError> {
  if (!Array.isArray(input) || input.length > MAX_STEPS) return err('invalid_request')
  const steps: SequenceStep[] = []
  for (const [index, raw] of input.entries()) {
    const step = readStep(raw)
    if (step === undefined) return { ok: false, error: 'invalid_step', key: String(index) }
    steps.push(step)
  }
  return ok(steps)
}

/**
 * Replaces a stage's sequence whole — ADR-0035. Every template must render
 * for the sample lead first, so a broken one never reaches a run. Turning a
 * sequence off stops its runs now rather than at their next step.
 */
export async function setSequence(
  ctx: PhiloTenantContext,
  stageId: number,
  input: { enabled?: unknown; businessHours?: unknown; steps?: unknown },
): Promise<Result<StageSequence, SequenceError>> {
  const current = await getSequence(ctx, stageId)
  if (!current.ok) return current
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return err('invalid_request')
  if (input.businessHours !== undefined && typeof input.businessHours !== 'boolean') return err('invalid_request')
  const parsed = input.steps === undefined ? ok(current.value.steps) : readSteps(input.steps)
  if (!parsed.ok) return parsed
  const steps = parsed.value

  const [stage] = await ctx.db
    .select({ funnelId: stages.pipelineId })
    .from(stages)
    .where(eq(stages.id, stageId))
    .limit(1)
  for (const [index, step] of steps.entries()) {
    const rendered = await renderStep(ctx, { ...SAMPLE_LEAD, funnelId: stage!.funnelId }, step, false)
    if (!rendered.ok) return { ok: false, error: 'invalid_template', key: String(index) }
  }

  const enabled = input.enabled ?? current.value.enabled
  const businessHours = input.businessHours ?? current.value.businessHours
  await transaction(ctx, async (tx) => {
    const now = new Date()
    await tx
      .insert(stageSequences)
      .values({ stageId, enabled, businessHours, updatedAt: now })
      .onConflictDoUpdate({
        target: perTenant<SQLiteColumn>(stageSequences, stageSequences.stageId),
        set: { enabled, businessHours, updatedAt: now },
      })
    await tx.delete(sequenceSteps).where(eq(sequenceSteps.stageId, stageId))
    if (steps.length > 0) {
      await tx.insert(sequenceSteps).values(steps.map((step, position) => ({ stageId, position, ...step })))
    }
    if (!enabled) {
      const active = await tx
        .select({ leadId: leadSequenceRuns.leadId })
        .from(leadSequenceRuns)
        .where(and(eq(leadSequenceRuns.stageId, stageId), eq(leadSequenceRuns.status, 'active')))
      for (const run of active) await stopRunInTx(tx, run.leadId, 'sequence_off', 'system', now)
    }
  })
  return ok({ stageId, enabled, businessHours, steps })
}

export interface StepPreview {
  subject: string
  body: string
  error: string | null
}

/** Each step rendered for a real lead, or the sample lead when none is named. */
export async function previewSequence(
  ctx: PhiloTenantContext,
  stageId: number,
  input: { steps?: unknown; leadId?: unknown },
): Promise<Result<StepPreview[], SequenceError>> {
  const current = await getSequence(ctx, stageId)
  if (!current.ok) return current
  const parsed = input.steps === undefined ? ok(current.value.steps) : readSteps(input.steps)
  if (!parsed.ok) return parsed
  let lead
  if (input.leadId === undefined || input.leadId === null) {
    const [stage] = await ctx.db
      .select({ funnelId: stages.pipelineId })
      .from(stages)
      .where(eq(stages.id, stageId))
      .limit(1)
    lead = { ...SAMPLE_LEAD, funnelId: stage!.funnelId }
  } else {
    if (typeof input.leadId !== 'number' || !Number.isInteger(input.leadId)) return err('invalid_request')
    lead = await findLead(ctx.db, input.leadId)
    if (lead === undefined) return err('not_found')
  }
  const previews: StepPreview[] = []
  const real = input.leadId !== undefined && input.leadId !== null
  for (const step of parsed.value) {
    const rendered = await renderStep(ctx, lead, step, real)
    previews.push(
      rendered.ok
        ? { subject: rendered.subject, body: rendered.body, error: null }
        : { subject: '', body: '', error: rendered.message },
    )
  }
  return ok(previews)
}

/** The lead's latest run, or null when it never had one. */
export async function leadSequence(
  ctx: PhiloTenantContext,
  leadId: number,
): Promise<Result<LeadSequenceRun | null, SequenceError>> {
  if ((await findLead(ctx.db, leadId)) === undefined) return err('not_found')
  const [run] = await ctx.db
    .select()
    .from(leadSequenceRuns)
    .where(eq(leadSequenceRuns.leadId, leadId))
    .orderBy(desc(leadSequenceRuns.startedAt), desc(leadSequenceRuns.id))
    .limit(1)
  if (run === undefined) return ok(null)
  const steps = (await stepsOf(ctx.db, run.stageId)).length
  return ok({
    id: run.id,
    stageId: run.stageId,
    status: run.status,
    stepsTaken: run.nextStep,
    steps,
    nextAt: run.nextAt?.toISOString() ?? null,
    stopReason: run.stopReason,
    startedAt: run.startedAt.toISOString(),
    endedAt: run.endedAt?.toISOString() ?? null,
  })
}

/** A person stops the lead's run — ADR-0035. Stopping nothing is not an error. */
export async function stopLeadSequence(
  ctx: PhiloTenantContext,
  leadId: number,
  actor: string,
): Promise<Result<LeadSequenceRun | null, SequenceError>> {
  if ((await findLead(ctx.db, leadId)) === undefined) return err('not_found')
  await transaction(ctx, (tx) => stopRunInTx(tx, leadId, 'stopped_by_person', actor))
  return leadSequence(ctx, leadId)
}
