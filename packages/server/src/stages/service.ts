import { and, asc, eq, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import type { Db } from '../db/index.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { bookingTypes, emailTemplates, funnelFields, leads, stages } from '../db/schema.ts'
import { resolveFunnelId } from '../funnels/service.ts'
import { err, ok, type Result } from '../result.ts'
import { rulesNamingStage } from '../rules/service.ts'
import { isEmptyRequests, parsePortalRequests, readPortalRequests, type PortalRequests } from '../portal/requests.ts'
import { fieldsOf } from '../fields/service.ts'

export const MAX_STAGE_NAME_LENGTH = 80
/** Enough for any funnel a person will read; a ceiling so reorder stays cheap. */
export const MAX_STAGES = 50

export type StageError =
  | 'not_found'
  | 'invalid_name'
  | 'invalid_terminal'
  | 'invalid_ask_field'
  | 'invalid_portal_label'
  | 'invalid_portal_message'
  | 'invalid_portal_requests'
  | 'invalid_order'
  | 'stage_not_empty'
  | 'stage_in_use'
  | 'last_stage'
  | 'too_many_stages'
  | 'no_pipeline'
  | 'funnel_not_found'

export interface StageRecord {
  id: number
  name: string
  position: number
  isTerminal: boolean
  /**
   * The typed field of this funnel the PWA asks for when a person moves a
   * lead in, or null — ADR-0024. On a terminal stage it is the close reason.
   */
  askFieldId: number | null
  /** What a lead sees on the portal while here, or null — ADR-0041. */
  portalLabel: string | null
  portalMessage: string | null
  /** What the portal asks a lead here for, while still missing. */
  portalRequests: PortalRequests
  /**
   * Every lead sitting in this stage, spam included. Counting all of them is
   * what makes `leadCount === 0` mean the same thing as "deletable" — a count
   * that hid quarantined leads would show an empty stage that refuses to go.
   */
  leadCount: number
}

/**
 * The funnel a call acts on — ADR-0009: the one named, or the default. Every
 * query here is scoped to it, so one funnel's edit can never reach another's.
 */
async function scope(db: Db, funnelId: number | undefined): Promise<Result<number, StageError>> {
  const id = await resolveFunnelId(db, funnelId)
  if (id !== undefined) return ok(id)
  return err(funnelId === undefined ? 'no_pipeline' : 'funnel_not_found')
}

/** The funnel a stage belongs to — what an id-addressed edit is scoped by. */
export async function funnelOfStage(ctx: Pick<PhiloTenantContext, 'db'>, id: number): Promise<number | undefined> {
  const [stage] = await ctx.db
    .select({ pipelineId: stages.pipelineId })
    .from(stages)
    .where(eq(stages.id, id))
    .limit(1)
  return stage?.pipelineId
}

async function stagesOf(db: Executor, pipelineId: number): Promise<StageRecord[]> {
  const rows = await db
    .select({
      id: stages.id,
      name: stages.name,
      position: stages.position,
      isTerminal: stages.isTerminal,
      askFieldId: stages.askFieldId,
      portalLabel: stages.portalLabel,
      portalMessage: stages.portalMessage,
      portalRequests: stages.portalRequests,
      leadCount: asNumber(sql<number>`count(${leads.id})`),
    })
    .from(stages)
    .leftJoin(leads, eq(leads.currentStageId, stages.id))
    .where(eq(stages.pipelineId, pipelineId))
    .groupBy(stages.id)
    .orderBy(asc(stages.position), asc(stages.id))
  return rows.map((row) => ({ ...row, portalRequests: readPortalRequests(row.portalRequests) }))
}

export async function listStages(
  ctx: PhiloTenantContext,
  funnelId?: number,
): Promise<Result<StageRecord[], StageError>> {
  const scoped = await scope(ctx.db, funnelId)
  if (!scoped.ok) return funnelId === undefined ? ok([]) : scoped
  return ok(await stagesOf(ctx.db, scoped.value))
}

function stageName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  if (name.length === 0 || name.length > MAX_STAGE_NAME_LENGTH) return undefined
  return name
}

export const MAX_PORTAL_LABEL_LENGTH = 120
export const MAX_PORTAL_MESSAGE_LENGTH = 2000

/** Undefined when absent, null to clear (an empty string clears too), the trimmed text, or 'invalid'. */
function portalText(raw: unknown, max: number): string | null | undefined | 'invalid' {
  if (raw === undefined || raw === null) return raw
  if (typeof raw !== 'string') return 'invalid'
  const text = raw.trim()
  if (text.length > max) return 'invalid'
  return text === '' ? null : text
}

/**
 * `askFieldId` as sent: undefined when absent, null to clear, a field id of
 * `pipelineId`'s funnel, or 'invalid' — ADR-0024: a stage asks for one of its
 * own funnel's fields, never another's.
 */
async function askField(
  db: Executor,
  raw: unknown,
  pipelineId: number,
): Promise<number | null | undefined | 'invalid'> {
  if (raw === undefined || raw === null) return raw
  if (!Number.isSafeInteger(raw) || (raw as number) <= 0) return 'invalid'
  const [field] = await db
    .select({ id: funnelFields.id })
    .from(funnelFields)
    .where(and(eq(funnelFields.id, raw as number), eq(funnelFields.pipelineId, pipelineId)))
    .limit(1)
  return field === undefined ? 'invalid' : field.id
}

/**
 * Appended to the end of the funnel. Names are deliberately not unique: two
 * stages called "Follow up" is the operator's business, and a uniqueness rule
 * would only turn a rename into a fight.
 */
export async function createStage(
  ctx: PhiloTenantContext,
  input: { name?: unknown; isTerminal?: unknown; askFieldId?: unknown },
  funnelId?: number,
): Promise<Result<StageRecord, StageError>> {
  const { db } = ctx
  const name = stageName(input.name)
  if (name === undefined) return err('invalid_name')
  if (input.isTerminal !== undefined && typeof input.isTerminal !== 'boolean') {
    return err('invalid_terminal')
  }
  const isTerminal = input.isTerminal ?? false

  const scoped = await scope(db, funnelId)
  if (!scoped.ok) return scoped
  const pipelineId = scoped.value
  const askFieldId = await askField(db, input.askFieldId, pipelineId)
  if (askFieldId === 'invalid') return err('invalid_ask_field')

  const created = await transaction(ctx, async (tx) => {
    const existing = await tx
      .select({ position: stages.position })
      .from(stages)
      .where(eq(stages.pipelineId, pipelineId))
    if (existing.length >= MAX_STAGES) return undefined
    const position = existing.reduce((next, stage) => Math.max(next, stage.position + 1), 0)
    const [stage] = await tx
      .insert(stages)
      .values({ pipelineId, name, position, isTerminal, askFieldId: askFieldId ?? null })
      .returning({ id: stages.id })
    return stage
  })
  if (created === undefined) return err('too_many_stages')

  const record = (await stagesOf(db, pipelineId)).find((stage) => stage.id === created.id)
  return record === undefined ? err('not_found') : ok(record)
}

export async function updateStage(
  ctx: PhiloTenantContext,
  id: number,
  patch: {
    name?: unknown
    isTerminal?: unknown
    askFieldId?: unknown
    portalLabel?: unknown
    portalMessage?: unknown
    portalRequests?: unknown
  },
): Promise<Result<StageRecord, StageError>> {
  if (patch.name !== undefined && stageName(patch.name) === undefined) return err('invalid_name')
  const portalLabel = portalText(patch.portalLabel, MAX_PORTAL_LABEL_LENGTH)
  if (portalLabel === 'invalid') return err('invalid_portal_label')
  const portalMessage = portalText(patch.portalMessage, MAX_PORTAL_MESSAGE_LENGTH)
  if (portalMessage === 'invalid') return err('invalid_portal_message')
  if (patch.isTerminal !== undefined && typeof patch.isTerminal !== 'boolean') {
    return err('invalid_terminal')
  }
  const name = patch.name === undefined ? undefined : stageName(patch.name)
  const isTerminal = patch.isTerminal as boolean | undefined

  const pipelineId = await funnelOfStage(ctx, id)
  if (pipelineId === undefined) return err('not_found')

  const updated = await transaction(ctx, async (tx) => {
    const askFieldId = await askField(tx, patch.askFieldId, pipelineId)
    if (askFieldId === 'invalid') return 'invalid_ask_field' as const
    let portalRequests: string | null | undefined
    if (patch.portalRequests === null) portalRequests = null
    else if (patch.portalRequests !== undefined) {
      const fieldKeys = new Set((await fieldsOf(tx, pipelineId)).map((field) => field.key))
      const meetingIds = new Set((await tx.select({ id: bookingTypes.id }).from(bookingTypes)).map((row) => row.id))
      const parsed = parsePortalRequests(patch.portalRequests, { fieldKeys, meetingIds })
      if (!parsed.ok) return 'invalid_portal_requests' as const
      portalRequests = isEmptyRequests(parsed.value) ? null : JSON.stringify(parsed.value)
    }
    const [stage] = await tx
      .select({ id: stages.id })
      .from(stages)
      .where(and(eq(stages.id, id), eq(stages.pipelineId, pipelineId)))
      .limit(1)
    if (stage === undefined) return false
    if (
      name === undefined &&
      isTerminal === undefined &&
      askFieldId === undefined &&
      portalLabel === undefined &&
      portalMessage === undefined &&
      portalRequests === undefined
    ) {
      return true
    }
    await tx
      .update(stages)
      .set({
        ...(name === undefined ? {} : { name }),
        ...(isTerminal === undefined ? {} : { isTerminal }),
        ...(askFieldId === undefined ? {} : { askFieldId }),
        ...(portalLabel === undefined ? {} : { portalLabel }),
        ...(portalMessage === undefined ? {} : { portalMessage }),
        ...(portalRequests === undefined ? {} : { portalRequests }),
      })
      .where(eq(stages.id, id))
    return true
  })
  if (updated === 'invalid_ask_field' || updated === 'invalid_portal_requests') return err(updated)
  if (!updated) return err('not_found')

  const record = (await stagesOf(ctx.db, pipelineId)).find((stage) => stage.id === id)
  return record === undefined ? err('not_found') : ok(record)
}

/**
 * Takes the complete funnel in its new order. A partial list is rejected rather
 * than applied to a prefix: `position` is not unique, so a half-applied order
 * would leave two stages claiming the same slot and the board's ordering would
 * come down to which id sorted first.
 */
export async function reorderStages(
  ctx: PhiloTenantContext,
  stageIds: unknown,
  funnelId?: number,
): Promise<Result<StageRecord[], StageError>> {
  if (!Array.isArray(stageIds)) return err('invalid_order')
  const requested: unknown[] = stageIds
  if (!requested.every((id) => Number.isInteger(id) && (id as number) > 0)) return err('invalid_order')
  const order = requested as number[]
  if (new Set(order).size !== order.length) return err('invalid_order')

  const scoped = await scope(ctx.db, funnelId)
  if (!scoped.ok) return scoped
  const pipelineId = scoped.value

  const applied = await transaction(ctx, async (tx) => {
    const existing = await tx.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, pipelineId))
    if (existing.length !== order.length) return false
    const known = new Set(existing.map((stage) => stage.id))
    if (!order.every((id) => known.has(id))) return false

    for (const [position, id] of order.entries()) {
      await tx.update(stages).set({ position }).where(eq(stages.id, id))
    }
    return true
  })
  if (!applied) return err('invalid_order')

  return ok(await stagesOf(ctx.db, pipelineId))
}

/**
 * Delete-if-empty, scoped to the stage's own funnel. The last stage is kept whatever its count: `leads` references
 * it with `ON DELETE RESTRICT` and intake files every submission under the first
 * stage, so an instance with none would answer its own form with a 503.
 */
export async function deleteStage(ctx: PhiloTenantContext, id: number): Promise<Result<StageRecord[], StageError>> {
  const pipelineId = await funnelOfStage(ctx, id)
  if (pipelineId === undefined) return err('not_found')

  const outcome = await transaction(ctx, async (tx) => {
    const [stage] = await tx
      .select({ id: stages.id })
      .from(stages)
      .where(and(eq(stages.id, id), eq(stages.pipelineId, pipelineId)))
      .limit(1)
    if (stage === undefined) return 'not_found' as const

    const remaining = (await tx.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, pipelineId)))
      .length
    if (remaining <= 1) return 'last_stage' as const

    const [occupant] = await tx.select({ id: leads.id }).from(leads).where(eq(leads.currentStageId, id)).limit(1)
    if (occupant !== undefined) return 'stage_not_empty' as const
    // A rule is never removed silently — ADR-0014: delete or repoint it first.
    if ((await rulesNamingStage(tx, id)).length > 0) return 'stage_in_use' as const

    await tx.delete(stages).where(eq(stages.id, id))
    // Its stage email goes with it — ADR-0019: the trigger names the stage by
    // id, so a template left behind would wait for a stage that cannot return.
    await tx
      .delete(emailTemplates)
      .where(and(eq(emailTemplates.pipelineId, pipelineId), eq(emailTemplates.trigger, `stage_changed:${id}`)))
    return 'deleted' as const
  })

  if (outcome !== 'deleted') return err(outcome)
  return ok(await stagesOf(ctx.db, pipelineId))
}
