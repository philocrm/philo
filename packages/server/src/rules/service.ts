import { and, asc, eq, gte, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import type { Executor } from '../db/transaction.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { leads, pipelines, sitePageViews, siteVisits, stageRules, stages } from '../db/schema.ts'
import { checklistOf } from '../checklist/service.ts'
import { fieldsOf } from '../fields/service.ts'
import { moveLeadInTx } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import { answerContext, answerSql, parseAnswers, readAnswers, type AnswerCondition, type AnswerContext } from './answers.ts'

// Stage rules — ADR-0014, amended by ADR-0016. One narrow kind: when a lead in
// one stage meets the rule's conditions (an optional time condition and any
// answer conditions, all of which must hold), move it to another stage of the
// same funnel. Rules are created
// disabled and enabled only against a preview's count, because a rule applies
// to leads already in its stage. The runner is the first writer in Philo that
// acts with no person behind it, so it re-checks everything inside each move
// and publishes its own changes.

export const RULE_CONDITIONS = stageRules.condition.enumValues
export type RuleCondition = (typeof RULE_CONDITIONS)[number]

/** At most this many rules in one funnel. */
export const MAX_RULES = 20
/** `hours` is a whole number in 1..this: a year. */
export const MAX_RULE_HOURS = 8_760
/** Leads a preview lists; `total` counts them all. */
export const RULE_PREVIEW_LIMIT = 200
/** How often the runner sweeps. */
export const RULE_SWEEP_MS = 60_000
/**
 * Moves one sweep makes at most; the rest wait for the next. A rule enabled
 * over a big backlog then drains it a minute at a time, without holding the
 * process (and every webhook that move fires) in one long loop.
 */
export const RULE_SWEEP_LIMIT = 500

const HOUR_MS = 3_600_000

export type RuleError =
  | 'funnel_not_found'
  | 'rule_not_found'
  | 'invalid_stage'
  | 'invalid_condition'
  | 'invalid_hours'
  | 'invalid_answers'
  | 'invalid_visit_path'
  | 'no_conditions'
  | 'invalid_enabled'
  | 'too_many_rules'
  | 'expected_count_required'
  | 'invalid_expected_count'
  | 'preview_changed'
  | 'rule_cycle'

export interface StageRule {
  id: number
  funnelId: number
  fromStageId: number
  /** The time condition; null with `hours` for a rule that tests only answers. */
  condition: RuleCondition | null
  hours: number | null
  /** Answer conditions, all of which must hold — ADR-0016. */
  answers: AnswerCondition[]
  /**
   * A visit condition — ADR-0037: the lead viewed a page on the operator's
   * site whose path starts with this, since entering the stage. `/` is any
   * page; null tests no visit.
   */
  visitPath: string | null
  toStageId: number
  enabled: boolean
  createdAt: string
  actor: string
}

export interface RulePreviewLead {
  id: number
  name: string | null
  stageEnteredAt: string
  lastContactAt: string | null
}

export interface RulePreview {
  /** Every lead the rule would move now. */
  total: number
  /** The first RULE_PREVIEW_LIMIT of them, longest in the stage first. */
  leads: RulePreviewLead[]
}

/** What a rule tests, apart from which rule it is — what a preview of a draft needs. */
interface RuleShape {
  funnelId: number
  fromStageId: number
  condition: RuleCondition | null
  hours: number | null
  answers: AnswerCondition[]
  visitPath: string | null
}

function toRule(row: typeof stageRules.$inferSelect): StageRule {
  return {
    id: row.id,
    funnelId: row.pipelineId,
    fromStageId: row.fromStageId,
    condition: row.condition,
    hours: row.condition === null ? null : row.hours,
    answers: readAnswers(row.answers),
    visitPath: row.visitPath,
    toStageId: row.toStageId,
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    actor: row.actor,
  }
}

type Reader = Executor

async function funnelExists(db: Reader, funnelId: number): Promise<boolean> {
  return (await db.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, funnelId)).limit(1)).length > 0
}

export async function rulesOf(db: Reader, funnelId: number): Promise<StageRule[]> {
  return (await db
    .select()
    .from(stageRules)
    .where(eq(stageRules.pipelineId, funnelId))
    .orderBy(asc(stageRules.id)))
    .map(toRule)
}

export async function listRules(ctx: PhiloTenantContext, funnelId: number): Promise<Result<StageRule[], RuleError>> {
  const { db } = ctx
  return (await funnelExists(db, funnelId)) ? ok(await rulesOf(db, funnelId)) : err('funnel_not_found')
}

async function findRule(db: Reader, funnelId: number, ruleId: number): Promise<StageRule | undefined> {
  const [row] = await db
    .select()
    .from(stageRules)
    .where(and(eq(stageRules.id, ruleId), eq(stageRules.pipelineId, funnelId)))
    .limit(1)
  return row === undefined ? undefined : toRule(row)
}

/** The rules that name a stage, either side — what keeps the stage from being deleted. */
export async function rulesNamingStage(db: Reader, stageId: number): Promise<number[]> {
  return (await db
    .select({ id: stageRules.id })
    .from(stageRules)
    .where(or(eq(stageRules.fromStageId, stageId), eq(stageRules.toStageId, stageId)))
    .orderBy(asc(stageRules.id)))
    .map((row) => row.id)
}

async function stageInFunnel(db: Reader, stageId: unknown, funnelId: number): Promise<number | undefined> {
  if (!Number.isSafeInteger(stageId) || (stageId as number) <= 0) return undefined
  const [row] = await db
    .select({ id: stages.id })
    .from(stages)
    .where(and(eq(stages.id, stageId as number), eq(stages.pipelineId, funnelId)))
    .limit(1)
  return row?.id
}

function isCondition(raw: unknown): raw is RuleCondition {
  return typeof raw === 'string' && (RULE_CONDITIONS as readonly string[]).includes(raw)
}

function isHours(raw: unknown): raw is number {
  return Number.isSafeInteger(raw) && (raw as number) >= 1 && (raw as number) <= MAX_RULE_HOURS
}

/** The rule's funnel's fields and checklist items, as they stand now. */
async function contextOf(db: Reader, funnelId: number): Promise<AnswerContext> {
  return answerContext(await fieldsOf(db, funnelId), await checklistOf(db, funnelId))
}

/**
 * The leads a rule is due for at `now`: in its stage, not spam, past the time
 * condition if it has one, and meeting every answer condition, field or
 * checklist. `no_contact`
 * measures from the later of the last contact and the stage entry, so a lead
 * that just arrived is not "48 hours without contact" in its first minute —
 * ADR-0014. `context` is the rule's funnel's fields and items, as they stand now.
 */
function dueWhere(shape: RuleShape, now: Date, context: AnswerContext): SQL {
  const conditions: SQL[] = [eq(leads.currentStageId, shape.fromStageId), eq(leads.isSpam, false)]
  if (shape.condition !== null && shape.hours !== null) {
    const cutoff = new Date(now.getTime() - shape.hours * HOUR_MS)
    conditions.push(lte(leads.stageEnteredAt, cutoff))
    if (shape.condition === 'no_contact') conditions.push(or(isNull(leads.lastContactAt), lte(leads.lastContactAt, cutoff))!)
  }
  for (const answer of shape.answers) conditions.push(answerSql(answer, context))
  if (shape.visitPath !== null) conditions.push(visitedSql(shape.visitPath))
  return and(...conditions)!
}

/** Longest visit-path prefix a rule takes. */
export const MAX_VISIT_PATH_LENGTH = 200

/** A path prefix: starts with `/`, no query, fragment or spaces. */
function isVisitPath(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length <= MAX_VISIT_PATH_LENGTH && /^\/[^?#\s]*$/.test(raw)
}

/**
 * The lead viewed a page under `prefix` since entering its stage — ADR-0037.
 * A prefix match by `substr`, which both backends have and which needs no
 * escaping, unlike LIKE.
 */
function visitedSql(prefix: string): SQL {
  const pathMatches =
    prefix === '/' ? sql`1 = 1` : sql`substr(${sitePageViews.path}, 1, ${prefix.length}) = ${prefix}`
  return sql`exists (select 1 from ${sitePageViews} inner join ${siteVisits} on ${siteVisits.id} = ${sitePageViews.visitId} where ${and(
    eq(siteVisits.leadId, leads.id),
    gte(sitePageViews.at, leads.stageEnteredAt),
    pathMatches,
  )})`
}

/**
 * When the rule's time condition was first met for a lead, in ms. A rule with
 * no time condition was due from the moment the lead entered the stage —
 * ADR-0016 — which is what the earliest-due tie-break compares.
 */
function deadline(shape: RuleShape, lead: { stageEnteredAt: Date; lastContactAt: Date | null }): number {
  if (shape.condition === null || shape.hours === null) return lead.stageEnteredAt.getTime()
  const from =
    shape.condition === 'no_contact' && lead.lastContactAt !== null
      ? Math.max(lead.stageEnteredAt.getTime(), lead.lastContactAt.getTime())
      : lead.stageEnteredAt.getTime()
  return from + shape.hours * HOUR_MS
}

async function previewShape(db: Reader, shape: RuleShape, now: Date): Promise<RulePreview> {
  const rows = await db
    .select({ id: leads.id, name: leads.name, stageEnteredAt: leads.stageEnteredAt, lastContactAt: leads.lastContactAt })
    .from(leads)
    .where(dueWhere(shape, now, await contextOf(db, shape.funnelId)))
    .orderBy(asc(leads.stageEnteredAt), asc(leads.id))
  return {
    total: rows.length,
    leads: rows.slice(0, RULE_PREVIEW_LIMIT).map((row) => ({
      id: row.id,
      name: row.name,
      stageEnteredAt: row.stageEnteredAt.toISOString(),
      lastContactAt: row.lastContactAt?.toISOString() ?? null,
    })),
  }
}

interface RuleInput {
  fromStageId?: unknown
  toStageId?: unknown
  condition?: unknown
  hours?: unknown
  answers?: unknown
  visitPath?: unknown
}

type FullShape = RuleShape & { toStageId: number }

/**
 * A rule merged with a patch and checked: both stages in the rule's funnel and
 * different; either no time condition, or a known condition with whole hours
 * in range; answer conditions that fit the funnel's fields; and at least one
 * condition of either kind.
 */
async function shapeOf(db: Reader, funnelId: number, base: Partial<StageRule>, input: RuleInput): Promise<Result<FullShape, RuleError>> {
  // Left out keeps the stored value. `condition: null` drops the time
  // condition, and `hours` with it (ADR-0016); any other null is refused.
  const pick = <K extends keyof RuleInput & keyof StageRule>(key: K): unknown => (input[key] === undefined ? base[key] : input[key])
  const condition = pick('condition') ?? null
  let hours: number | null = null
  if (condition === null) {
    if (input.hours !== undefined && input.hours !== null) return err('invalid_hours')
  } else {
    if (!isCondition(condition)) return err('invalid_condition')
    const picked = pick('hours')
    if (!isHours(picked)) return err('invalid_hours')
    hours = picked
  }
  let answers: AnswerCondition[] = base.answers ?? []
  if (input.answers !== undefined) {
    const parsed = parseAnswers(input.answers, await contextOf(db, funnelId))
    if (parsed === undefined) return err('invalid_answers')
    answers = parsed
  }
  const visitPath = pick('visitPath') ?? null
  if (visitPath !== null && !isVisitPath(visitPath)) return err('invalid_visit_path')
  if (condition === null && answers.length === 0 && visitPath === null) return err('no_conditions')
  const fromStageId = await stageInFunnel(db, pick('fromStageId'), funnelId)
  const toStageId = await stageInFunnel(db, pick('toStageId'), funnelId)
  if (fromStageId === undefined || toStageId === undefined || fromStageId === toStageId) return err('invalid_stage')
  return ok({ funnelId, fromStageId, toStageId, condition, hours, answers, visitPath })
}

/** The columns a shape is stored in. */
function columnsOf(shape: FullShape) {
  return {
    fromStageId: shape.fromStageId,
    toStageId: shape.toStageId,
    condition: shape.condition,
    hours: shape.hours,
    answers: JSON.stringify(shape.answers),
    visitPath: shape.visitPath,
  }
}

/**
 * The enabled no-wait rules a rule with this shape would close a cycle with,
 * itself included, or undefined when there is none. A rule with no time
 * condition moves a lead at the next sweep, so two such rules pointing back at
 * each other would bounce it every minute — ADR-0016. Only stages are looked
 * at, not whether the answers could both hold.
 */
async function cycleThrough(db: Reader, funnelId: number, ruleId: number, shape: FullShape): Promise<number[] | undefined> {
  // A visit condition waits too: only a page viewed after entering the stage counts.
  if (shape.condition !== null || shape.visitPath !== null) return undefined
  const edges = (await rulesOf(db, funnelId)).filter(
    (rule) => rule.enabled && rule.condition === null && rule.visitPath === null && rule.id !== ruleId,
  )
  // Breadth-first from where this rule sends a lead, looking for its own `from`.
  const via = new Map<number, StageRule | null>([[shape.toStageId, null]])
  const queue = [shape.toStageId]
  while (queue.length > 0) {
    const stage = queue.shift()!
    if (stage === shape.fromStageId) {
      const path: number[] = []
      for (let step = via.get(stage); step; step = via.get(step.fromStageId)) path.unshift(step.id)
      return [ruleId, ...path].toSorted((a, b) => a - b)
    }
    for (const rule of edges) {
      if (rule.fromStageId === stage && !via.has(rule.toStageId)) {
        via.set(rule.toStageId, rule)
        queue.push(rule.toStageId)
      }
    }
  }
  return undefined
}

/** Always disabled: ADR-0014 accepts no `enabled` on create. */
export async function createRule(ctx: PhiloTenantContext, funnelId: number, input: RuleInput & { enabled?: unknown }, actor: string): Promise<Result<StageRule, RuleError>> {
  const { db } = ctx
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')
  if (input.enabled !== undefined) return err('invalid_enabled')
  const shape = await shapeOf(db, funnelId, {}, input)
  if (!shape.ok) return shape
  const outcome = await transaction(ctx, async (tx) => {
    if ((await rulesOf(tx, funnelId)).length >= MAX_RULES) return 'too_many_rules' as const
    const [row] = await tx
      .insert(stageRules)
      .values({ pipelineId: funnelId, ...columnsOf(shape.value), enabled: false, actor })
      .returning({ id: stageRules.id })
    return row!.id
  })
  if (typeof outcome === 'string') return err(outcome)
  return ok((await findRule(db, funnelId, outcome))!)
}

/**
 * The dry run: who a rule — or a draft of one, with `draft` overriding the
 * stored rule — would move now. Changes nothing.
 */
export async function previewRule(ctx: PhiloTenantContext, funnelId: number, ruleId: number, draft: RuleInput = {}, now = new Date()): Promise<Result<RulePreview, RuleError>> {
  const { db } = ctx
  const rule = await findRule(db, funnelId, ruleId)
  if (rule === undefined) return err('rule_not_found')
  const shape = await shapeOf(db, funnelId, rule, draft)
  if (!shape.ok) return shape
  return ok(await previewShape(db, shape.value, now))
}

export type PreviewChanged = { error: 'preview_changed'; count: number }
export type RuleCycle = { error: 'rule_cycle'; rules: number[] }

/** Refused when more leads would move now than the caller was shown; fewer is fine. */
function checkExpected(expected: unknown, count: number): RuleError | PreviewChanged | undefined {
  if (expected === undefined) return 'expected_count_required'
  if (!Number.isSafeInteger(expected) || (expected as number) < 0) return 'invalid_expected_count'
  return count > (expected as number) ? { error: 'preview_changed', count } : undefined
}

export type RuleResult =
  | Result<StageRule, RuleError>
  | { ok: false; error: 'preview_changed'; count: number }
  | { ok: false; error: 'rule_cycle'; rules: number[] }

function refused(problem: RuleError | PreviewChanged | RuleCycle): RuleResult {
  if (typeof problem === 'string') return err(problem)
  return problem.error === 'preview_changed'
    ? { ok: false, error: 'preview_changed', count: problem.count }
    : { ok: false, error: 'rule_cycle', rules: problem.rules }
}

/** Turns a rule on, against the count its preview showed. */
export async function enableRule(ctx: PhiloTenantContext, funnelId: number, ruleId: number, expectedCount: unknown, now = new Date()): Promise<RuleResult> {
  return transaction(ctx, async (tx) => {
    const rule = await findRule(tx, funnelId, ruleId)
    if (rule === undefined) return err('rule_not_found')
    if (rule.enabled) return ok(rule)
    const problem = checkExpected(expectedCount, (await previewShape(tx, rule, now)).total)
    if (problem !== undefined) return refused(problem)
    const cycle = await cycleThrough(tx, funnelId, ruleId, rule)
    if (cycle !== undefined) return refused({ error: 'rule_cycle', rules: cycle })
    await tx.update(stageRules).set({ enabled: true }).where(eq(stageRules.id, ruleId))
    return ok((await findRule(tx, funnelId, ruleId))!)
  })
}

/**
 * Stages, time condition and answers; `enabled: false` turns it off. Enabling goes
 * through enableRule. Changing what a live rule tests takes `expectedCount`,
 * as enabling does, since the edit could put a new set of leads in its path.
 */
export async function updateRule(
  ctx: PhiloTenantContext,
  funnelId: number,
  ruleId: number,
  patch: RuleInput & { enabled?: unknown; expectedCount?: unknown },
  now = new Date(),
): Promise<RuleResult> {
  if (patch.enabled !== undefined && patch.enabled !== false) return err('invalid_enabled')
  return transaction(ctx, async (tx) => {
    const rule = await findRule(tx, funnelId, ruleId)
    if (rule === undefined) return err('rule_not_found')
    const shape = await shapeOf(tx, funnelId, rule, patch)
    if (!shape.ok) return shape
    const enabled = patch.enabled === false ? false : rule.enabled
    const tested =
      shape.value.fromStageId !== rule.fromStageId ||
      shape.value.condition !== rule.condition ||
      shape.value.hours !== rule.hours ||
      shape.value.toStageId !== rule.toStageId ||
      shape.value.visitPath !== rule.visitPath ||
      JSON.stringify(shape.value.answers) !== JSON.stringify(rule.answers)
    if (enabled && tested) {
      const problem = checkExpected(patch.expectedCount, (await previewShape(tx, shape.value, now)).total)
      if (problem !== undefined) return refused(problem)
      const cycle = await cycleThrough(tx, funnelId, ruleId, shape.value)
      if (cycle !== undefined) return refused({ error: 'rule_cycle', rules: cycle })
    }
    await tx.update(stageRules).set({ ...columnsOf(shape.value), enabled }).where(eq(stageRules.id, ruleId))
    return ok((await findRule(tx, funnelId, ruleId))!)
  })
}

export async function deleteRule(ctx: PhiloTenantContext, funnelId: number, ruleId: number): Promise<Result<StageRule[], RuleError>> {
  const { db } = ctx
  if ((await findRule(db, funnelId, ruleId)) === undefined) return err('rule_not_found')
  await db.delete(stageRules).where(eq(stageRules.id, ruleId))
  return ok(await rulesOf(db, funnelId))
}

// ---------------------------------------------------------------------------
// The runner

export interface SweepResult {
  moved: { leadId: number; ruleId: number }[]
}

/**
 * One sweep: every enabled rule, every lead it is due for. When several rules
 * are due on one lead, the one whose deadline passed first moves it, the lower
 * id breaking a tie — ADR-0014. Each move is its own transaction that re-reads
 * the rule and the lead and moves only if both still say so, so a person who
 * moved the lead or logged a contact a moment earlier wins. Spam is never
 * touched. Each committed move is published as a person's would be, with the
 * rule as the actor.
 */
export async function sweepRules(
  ctx: PhiloTenantContext,
  now = new Date(),
  limit = RULE_SWEEP_LIMIT,
): Promise<SweepResult> {
  const { db } = ctx
  const enabled = (await db.select().from(stageRules).where(eq(stageRules.enabled, true)).orderBy(asc(stageRules.id))).map(toRule)
  const best = new Map<number, { rule: StageRule; due: number }>()
  for (const rule of enabled) {
    const due = await db
      .select({ id: leads.id, stageEnteredAt: leads.stageEnteredAt, lastContactAt: leads.lastContactAt })
      .from(leads)
      .where(dueWhere(rule, now, await contextOf(db, rule.funnelId)))
    for (const lead of due) {
      const at = deadline(rule, lead)
      const current = best.get(lead.id)
      if (current === undefined || at < current.due || (at === current.due && rule.id < current.rule.id)) {
        best.set(lead.id, { rule, due: at })
      }
    }
  }

  // Longest overdue first, so a capped sweep drains a backlog in order.
  const queue = [...best].toSorted(([a, x], [b, y]) => x.due - y.due || a - b).slice(0, limit)
  const moved: SweepResult['moved'] = []
  for (const [leadId, { rule }] of queue) {
    const actor = `rule:${rule.id}` as const
    const outcome = await transaction(ctx, async (tx) => {
      // Re-read the rule as it is now — enabled, and with its current stages,
      // time condition and answers — and the lead under that rule as it now
      // stands: still in the stage, still not spam, still past the deadline,
      // still answering as the rule asks.
      const [row] = await tx
        .select()
        .from(stageRules)
        .where(and(eq(stageRules.id, rule.id), eq(stageRules.enabled, true)))
        .limit(1)
      if (row === undefined) return undefined
      const live = toRule(row)
      const [still] = await tx
        .select({ stageId: leads.currentStageId, stageName: stages.name, funnelId: stages.pipelineId })
        .from(leads)
        .innerJoin(stages, eq(stages.id, leads.currentStageId))
        .where(and(eq(leads.id, leadId), dueWhere(live, now, await contextOf(tx, live.funnelId))))
        .limit(1)
      if (still === undefined) return undefined
      const result = await moveLeadInTx(tx, leadId, live.toStageId, actor, { rule: live.id })
      return result === 'moved' ? still : undefined
    })
    if (outcome === undefined) continue
    moved.push({ leadId, ruleId: rule.id })
    await ctx.feed.publishLead(db, 'lead.stage_changed', leadId, actor, {
      id: outcome.stageId,
      name: outcome.stageName,
      funnelId: outcome.funnelId,
    })
  }
  return { moved }
}

/**
 * Sweeps at boot and every RULE_SWEEP_MS, `unref`'d so it never holds the
 * process open. A rule missed while the instance was down fires at the next
 * sweep; the event records when it actually ran. A failing sweep is logged and
 * the next one tries again.
 */
export function startRuleRunner(tenants: Tenants, intervalMs = RULE_SWEEP_MS): () => void {
  return startTenantJob(tenants, 'stage rules: sweep', (ctx) => sweepRules(ctx), intervalMs)
}
