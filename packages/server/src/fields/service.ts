import { and, asc, eq, sql } from 'drizzle-orm'
import { jsonArrayHas, jsonArrayWithout } from '../db/dialect.ts'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { funnelFields, leadEvents, leads, pipelines, stages } from '../db/schema.ts'
import { err, errRules, ok, type Result } from '../result.ts'
import { rulesNamingField } from '../rules/naming.ts'

// Typed fields a funnel defines — ADR-0014. Definitions are funnel
// configuration (admins); values live on the lead in `field_values`, written by
// any user's credential through updateLead, and filled from intake answers.

export const FIELD_TYPES = funnelFields.type.enumValues
export type FieldType = (typeof FIELD_TYPES)[number]

/** At most this many fields in one funnel. */
export const MAX_FIELDS = 100
/** At most this many options on one select. */
export const MAX_SELECT_OPTIONS = 100
/** An option's value and its label, each. */
export const MAX_OPTION_LENGTH = 100
/** A field's label, and a `text` value. */
export const MAX_FIELD_TEXT_LENGTH = 2_000
/** Intake keys one field may be filled from — two forms naming one question differently, and some. */
export const MAX_INTAKE_KEYS = 20
export const MAX_INTAKE_KEY_LENGTH = 100
/** A key is what the API, MCP, filters and `json_extract` use, so it is a slug. */
export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

export type FieldError =
  | 'funnel_not_found'
  | 'field_not_found'
  | 'invalid_key'
  | 'key_taken'
  | 'invalid_label'
  | 'invalid_type'
  | 'invalid_options'
  | 'invalid_intake_keys'
  | 'invalid_ai_excluded'
  | 'field_fixed'
  | 'too_many_fields'
  | 'invalid_order'
  | 'field_in_use'

export interface FieldOption {
  value: string
  label: string
}

export interface FieldDefinition {
  id: number
  funnelId: number
  key: string
  label: string
  type: FieldType
  /** Empty for every type but `select` and `multi_select`. */
  options: FieldOption[]
  /** Intake form keys that fill this field, first match wins. */
  intakeKeys: string[]
  /** Never sent to a model — ADR-0033. */
  aiExcluded: boolean
  position: number
  createdAt: string
}

/** A value as stored: string, number, boolean, or an array of option values. */
export type FieldValue = string | number | boolean | string[]

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function toDefinition(row: typeof funnelFields.$inferSelect): FieldDefinition {
  return {
    id: row.id,
    funnelId: row.pipelineId,
    key: row.key,
    label: row.label,
    type: row.type,
    options: parseJsonArray(row.options).filter(
      (option): option is FieldOption =>
        typeof option === 'object' &&
        option !== null &&
        typeof (option as FieldOption).value === 'string' &&
        typeof (option as FieldOption).label === 'string',
    ),
    intakeKeys: parseJsonArray(row.intakeKeys).filter((key): key is string => typeof key === 'string'),
    aiExcluded: row.aiExcluded,
    position: row.position,
    createdAt: row.createdAt.toISOString(),
  }
}

/** A funnel's fields in their order. Empty for a funnel that defines none, or does not exist. */
export async function fieldsOf(db: Executor, funnelId: number): Promise<FieldDefinition[]> {
  return (await db
    .select()
    .from(funnelFields)
    .where(eq(funnelFields.pipelineId, funnelId))
    .orderBy(asc(funnelFields.position), asc(funnelFields.id)))
    .map(toDefinition)
}

async function funnelExists(db: Executor, funnelId: number): Promise<boolean> {
  return (await db.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, funnelId)).limit(1)).length > 0
}

export async function listFields(ctx: PhiloTenantContext, funnelId: number): Promise<Result<FieldDefinition[], FieldError>> {
  return (await funnelExists(ctx.db, funnelId)) ? ok(await fieldsOf(ctx.db, funnelId)) : err('funnel_not_found')
}

function label(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || trimmed.length > MAX_FIELD_TEXT_LENGTH ? undefined : trimmed
}

/**
 * Options as `{ value, label }`, values unique. A bare string is an option
 * whose value is its label — what a person typing a list of choices means.
 */
function options(raw: unknown, type: FieldType): FieldOption[] | undefined {
  const isSelect = type === 'select' || type === 'multi_select'
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return undefined
  if (!isSelect) return raw.length === 0 ? [] : undefined
  if (raw.length > MAX_SELECT_OPTIONS) return undefined
  const seen = new Set<string>()
  const result: FieldOption[] = []
  for (const entry of raw as unknown[]) {
    const pair =
      typeof entry === 'string'
        ? { value: entry, label: entry }
        : typeof entry === 'object' && entry !== null
          ? (entry as { value?: unknown; label?: unknown })
          : undefined
    if (pair === undefined || typeof pair.value !== 'string') return undefined
    const value = pair.value.trim()
    const optionLabel = typeof pair.label === 'string' ? pair.label.trim() : value
    if (value.length === 0 || value.length > MAX_OPTION_LENGTH) return undefined
    if (optionLabel.length === 0 || optionLabel.length > MAX_OPTION_LENGTH) return undefined
    if (seen.has(value)) return undefined
    seen.add(value)
    result.push({ value, label: optionLabel })
  }
  return result
}

function intakeKeys(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > MAX_INTAKE_KEYS) return undefined
  const result: string[] = []
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'string') return undefined
    const key = entry.trim()
    if (key.length === 0 || key.length > MAX_INTAKE_KEY_LENGTH) return undefined
    if (!result.includes(key)) result.push(key)
  }
  return result
}

function isFieldType(raw: unknown): raw is FieldType {
  return typeof raw === 'string' && (FIELD_TYPES as readonly string[]).includes(raw)
}

async function findField(db: Executor, funnelId: number, fieldId: number): Promise<FieldDefinition | undefined> {
  const [row] = await db
    .select()
    .from(funnelFields)
    .where(and(eq(funnelFields.id, fieldId), eq(funnelFields.pipelineId, funnelId)))
    .limit(1)
  return row === undefined ? undefined : toDefinition(row)
}

/** Appended at the end. Philo ships and seeds no definitions; every one is the operator's. */
export async function createField(
  ctx: PhiloTenantContext,
  funnelId: number,
  input: { key?: unknown; label?: unknown; type?: unknown; options?: unknown; intakeKeys?: unknown; aiExcluded?: unknown },
): Promise<Result<FieldDefinition, FieldError>> {
  if (typeof input.key !== 'string' || !FIELD_KEY_PATTERN.test(input.key)) return err('invalid_key')
  const key = input.key
  const fieldLabel = label(input.label)
  if (fieldLabel === undefined) return err('invalid_label')
  if (!isFieldType(input.type)) return err('invalid_type')
  const type = input.type
  const fieldOptions = options(input.options, type)
  if (fieldOptions === undefined) return err('invalid_options')
  const keys = intakeKeys(input.intakeKeys)
  if (keys === undefined) return err('invalid_intake_keys')
  if (input.aiExcluded !== undefined && typeof input.aiExcluded !== 'boolean') return err('invalid_ai_excluded')
  const aiExcluded = input.aiExcluded === true
  if (!(await funnelExists(ctx.db, funnelId))) return err('funnel_not_found')

  const outcome = await transaction(ctx, async (tx) => {
    const existing = await tx
      .select({ key: funnelFields.key, position: funnelFields.position })
      .from(funnelFields)
      .where(eq(funnelFields.pipelineId, funnelId))
    if (existing.length >= MAX_FIELDS) return 'too_many_fields' as const
    if (existing.some((field) => field.key === key)) return 'key_taken' as const
    const position = existing.reduce((next, field) => Math.max(next, field.position + 1), 0)
    const [row] = await tx
      .insert(funnelFields)
      .values({
        pipelineId: funnelId,
        key,
        label: fieldLabel,
        type,
        options: JSON.stringify(fieldOptions),
        intakeKeys: JSON.stringify(keys),
        aiExcluded,
        position,
      })
      .returning({ id: funnelFields.id })
    return row!.id
  })
  if (typeof outcome === 'string') return err(outcome)
  return ok((await findField(ctx.db, funnelId, outcome))!)
}

/**
 * Label, options and intake keys. `key` and `type` are fixed: a type that
 * changed under existing values would leave them silently wrong. Naming either
 * with its current value is allowed, so a client may send the whole record.
 * Removing an option keeps the values that used it; they read as not matching.
 */
export async function updateField(
  ctx: PhiloTenantContext,
  funnelId: number,
  fieldId: number,
  patch: { key?: unknown; label?: unknown; type?: unknown; options?: unknown; intakeKeys?: unknown; aiExcluded?: unknown },
): Promise<Result<FieldDefinition, FieldError>> {
  const { db } = ctx
  const current = await findField(db, funnelId, fieldId)
  if (current === undefined) return err('field_not_found')
  if (patch.key !== undefined && patch.key !== current.key) return err('field_fixed')
  if (patch.type !== undefined && patch.type !== current.type) return err('field_fixed')
  const nextLabel = patch.label === undefined ? undefined : label(patch.label)
  if (patch.label !== undefined && nextLabel === undefined) return err('invalid_label')
  const nextOptions = patch.options === undefined ? undefined : options(patch.options, current.type)
  if (patch.options !== undefined && nextOptions === undefined) return err('invalid_options')
  const optionRules = nextOptions === undefined ? [] : await removedOptionsInUse(db, current, nextOptions)
  if (optionRules.length > 0) return errRules('field_in_use', optionRules)
  const nextKeys = patch.intakeKeys === undefined ? undefined : intakeKeys(patch.intakeKeys)
  if (patch.intakeKeys !== undefined && nextKeys === undefined) return err('invalid_intake_keys')
  if (patch.aiExcluded !== undefined && typeof patch.aiExcluded !== 'boolean') return err('invalid_ai_excluded')
  const nextExcluded = patch.aiExcluded as boolean | undefined

  if (nextLabel !== undefined || nextOptions !== undefined || nextKeys !== undefined || nextExcluded !== undefined) {
    await db
      .update(funnelFields)
      .set({
        ...(nextLabel === undefined ? {} : { label: nextLabel }),
        ...(nextOptions === undefined ? {} : { options: JSON.stringify(nextOptions) }),
        ...(nextKeys === undefined ? {} : { intakeKeys: JSON.stringify(nextKeys) }),
        ...(nextExcluded === undefined ? {} : { aiExcluded: nextExcluded }),
      })
      .where(eq(funnelFields.id, fieldId))
  }
  return ok((await findField(db, funnelId, fieldId))!)
}

/**
 * The rules naming an option value that `next` would remove from the field —
 * ADR-0016: a rule's option list never silently loses a value.
 */
export async function removedOptionsInUse(
  db: Executor,
  field: FieldDefinition,
  next: readonly FieldOption[],
): Promise<number[]> {
  const removed = field.options.map((option) => option.value).filter((value) => !next.some((option) => option.value === value))
  return removed.length === 0 ? [] : rulesNamingField(db, field.funnelId, field.key, removed)
}

/** The leads of a funnel, by their current stage. */
function inFunnel(funnelId: number) {
  return sql`${leads.currentStageId} IN (SELECT ${stages.id} FROM ${stages} WHERE ${stages.pipelineId} = ${funnelId})`
}

/**
 * Deletes the definition and nothing the operator entered: values under its
 * key stay on the leads and read as extras that can be cleared. The key leaves
 * those leads' `field_issues`, in the same transaction, since there is no
 * longer a field for an issue to be about.
 */
export async function deleteField(
  ctx: PhiloTenantContext,
  funnelId: number,
  fieldId: number,
): Promise<Result<FieldDefinition[], FieldError>> {
  const { db } = ctx
  const current = await findField(db, funnelId, fieldId)
  if (current === undefined) return err('field_not_found')
  // A rule is never left testing a field that is gone — ADR-0016.
  const naming = await rulesNamingField(db, funnelId, current.key)
  if (naming.length > 0) return errRules('field_in_use', naming)
  await transaction(ctx, async (tx) => {
    await tx.delete(funnelFields).where(eq(funnelFields.id, fieldId))
    await tx
      .update(leads)
      .set({ fieldIssues: jsonArrayWithout(leads.fieldIssues, current.key) })
      .where(and(inFunnel(funnelId), jsonArrayHas(leads.fieldIssues, current.key)))
  })
  return ok(await fieldsOf(db, funnelId))
}

/** The whole funnel's fields in their new order, as reorderStages takes stages. */
export async function reorderFields(
  ctx: PhiloTenantContext,
  funnelId: number,
  fieldIds: unknown,
): Promise<Result<FieldDefinition[], FieldError>> {
  const { db } = ctx
  if (!Array.isArray(fieldIds)) return err('invalid_order')
  const order: unknown[] = fieldIds
  if (!order.every((id) => Number.isSafeInteger(id) && (id as number) > 0)) return err('invalid_order')
  if (new Set(order).size !== order.length) return err('invalid_order')
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')

  const applied = await transaction(ctx, async (tx) => {
    const existing = await tx.select({ id: funnelFields.id }).from(funnelFields).where(eq(funnelFields.pipelineId, funnelId))
    if (existing.length !== order.length) return false
    const known = new Set(existing.map((field) => field.id))
    if (!order.every((id) => known.has(id as number))) return false
    for (const [position, id] of order.entries()) {
      await tx.update(funnelFields).set({ position }).where(eq(funnelFields.id, id as number))
    }
    return true
  })
  return applied ? ok(await fieldsOf(db, funnelId)) : err('invalid_order')
}

// ---------------------------------------------------------------------------
// Values

/** A real calendar day as `YYYY-MM-DD`, or undefined. `Date` would roll 30 February into March. */
function calendarDate(raw: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (match === null) return undefined
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? raw
    : undefined
}

/**
 * A value a person or agent wrote, checked strictly against its definition:
 * the JSON type the field stores, and nothing coerced. `undefined` when it
 * does not fit. A blank text or an empty multi-select means "clear", so it
 * comes back as `null`.
 */
export function checkValue(field: FieldDefinition, raw: unknown): FieldValue | null | undefined {
  switch (field.type) {
    case 'text':
      if (typeof raw !== 'string' || raw.length > MAX_FIELD_TEXT_LENGTH) return undefined
      return raw.trim() === '' ? null : raw
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
    case 'boolean':
      return typeof raw === 'boolean' ? raw : undefined
    case 'date':
      return typeof raw === 'string' ? calendarDate(raw) : undefined
    case 'select':
      return typeof raw === 'string' && field.options.some((option) => option.value === raw) ? raw : undefined
    case 'multi_select': {
      if (!Array.isArray(raw)) return undefined
      const values: unknown[] = raw
      if (!values.every((value) => typeof value === 'string' && field.options.some((option) => option.value === value))) {
        return undefined
      }
      const unique = [...new Set(values as string[])]
      return unique.length === 0 ? null : unique
    }
  }
}

/** Whether a stored value satisfies its definition as the definition stands now. */
export function valueFits(field: FieldDefinition, value: unknown): boolean {
  const checked = checkValue(field, value)
  return checked !== undefined && checked !== null
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'on'])
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'off'])

/** The option a value or label names, ignoring case and surrounding space: its stored value, or undefined. */
export function matchOption(field: FieldDefinition, raw: string): string | undefined {
  const wanted = raw.trim().toLowerCase()
  return field.options.find((option) => option.value.toLowerCase() === wanted || option.label.toLowerCase() === wanted)?.value
}

/** An intake answer that is not there: absent, null, blank, or an empty list. Not an issue, just no answer. */
function isBlank(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true
  if (typeof raw === 'string') return raw.trim() === ''
  if (Array.isArray(raw)) return raw.every(isBlank)
  return false
}

/**
 * An intake answer coerced to the field's type, as ADR-0014 lists: a decimal
 * string for a number, the usual yes/no words for a boolean, an ISO date (what
 * `<input type="date">` sends), an option's value or label, any case. A
 * multi-select takes repeated keys, an array, or a comma-separated string, all
 * of whose parts must match. Text is taken as sent, capped at the limit.
 * Undefined when it does not fit.
 */
/** At most `max` UTF-16 units, never ending on half of a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

export function coerceIntakeValue(field: FieldDefinition, raw: unknown): FieldValue | undefined {
  // A JSON body's number is already one; String() would write a large one as 1e+21.
  if (field.type === 'number' && typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  const scalar = typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : raw
  switch (field.type) {
    case 'text': {
      if (Array.isArray(scalar) && scalar.every((part) => typeof part === 'string' || typeof part === 'number')) {
        return clip(scalar.join(', '), MAX_FIELD_TEXT_LENGTH)
      }
      return typeof scalar === 'string' ? clip(scalar, MAX_FIELD_TEXT_LENGTH) : undefined
    }
    case 'number': {
      if (typeof scalar !== 'string') return undefined
      const trimmed = scalar.trim()
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) return undefined
      const value = Number(trimmed)
      return Number.isFinite(value) ? value : undefined
    }
    case 'boolean': {
      if (typeof scalar !== 'string') return undefined
      const word = scalar.trim().toLowerCase()
      if (TRUE_WORDS.has(word)) return true
      if (FALSE_WORDS.has(word)) return false
      return undefined
    }
    case 'date':
      return typeof scalar === 'string' ? calendarDate(scalar.trim()) : undefined
    case 'select':
      return typeof scalar === 'string' ? matchOption(field, scalar) : undefined
    case 'multi_select': {
      // A whole answer that is one choice wins, so a choice with a comma in it
      // ("Nights, weekends") is not split apart.
      const whole = typeof scalar === 'string' ? matchOption(field, scalar) : undefined
      if (whole !== undefined) return [whole]
      const parts = Array.isArray(scalar)
        ? (scalar as unknown[]).map((part) => (typeof part === 'number' ? String(part) : part))
        : typeof scalar === 'string'
          ? scalar.split(',')
          : undefined
      if (parts === undefined) return undefined
      const values: string[] = []
      for (const part of parts) {
        if (typeof part !== 'string') return undefined
        if (part.trim() === '') continue
        const value = matchOption(field, part)
        if (value === undefined) return undefined
        if (!values.includes(value)) values.push(value)
      }
      return values.length === 0 ? undefined : values
    }
  }
}

export type IntakeFill = { kind: 'value'; value: FieldValue } | { kind: 'issue' } | { kind: 'none' }

/**
 * What a lead's intake answers say for one field: the first of its intake keys
 * that has an answer, coerced. `fields` is read, never changed — mapping copies.
 */
export function fillFromIntake(field: FieldDefinition, answers: Record<string, unknown>): IntakeFill {
  for (const key of field.intakeKeys) {
    if (!Object.hasOwn(answers, key)) continue
    const raw = answers[key]
    if (isBlank(raw)) continue
    const value = coerceIntakeValue(field, raw)
    return value === undefined ? { kind: 'issue' } : { kind: 'value', value }
  }
  return { kind: 'none' }
}

/** Values and issues for a new lead, from its answers and its funnel's fields. */
export function intakeFieldValues(
  fields: readonly FieldDefinition[],
  answers: Record<string, unknown>,
): { values: Record<string, FieldValue>; issues: string[] } {
  const values = new Map<string, FieldValue>()
  const issues: string[] = []
  for (const field of fields) {
    const fill = fillFromIntake(field, answers)
    if (fill.kind === 'value') values.set(field.key, fill.value)
    else if (fill.kind === 'issue') issues.push(field.key)
  }
  return { values: Object.fromEntries(values) as Record<string, FieldValue>, issues }
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function parseFieldIssues(raw: string): string[] {
  return parseJsonArray(raw).filter((key): key is string => typeof key === 'string')
}

export interface FillResult {
  /** Leads that got a value. */
  filled: number
  /** Leads whose answer did not fit, now flagged in `fieldIssues`. */
  issues: number
  /** The ids of the leads that changed, for the change feed. */
  changedLeadIds: number[]
}

/**
 * "Fill from intake answers" — ADR-0014's promised backfill, made explicit:
 * the same coercion intake runs, over every lead in the funnel, for one field,
 * filling only leads with no value for it. Each lead it fills gets one
 * `fields_changed` event; one whose answer does not fit is flagged instead.
 */
export async function fillFieldFromIntake(
  ctx: PhiloTenantContext,
  funnelId: number,
  fieldId: number,
  actor: string,
): Promise<Result<FillResult, FieldError>> {
  const field = await findField(ctx.db, funnelId, fieldId)
  if (field === undefined) return err('field_not_found')

  return ok(
    await transaction(ctx, async (tx) => {
      const rows = await tx
        .select({ id: leads.id, fields: leads.fields, fieldValues: leads.fieldValues, fieldIssues: leads.fieldIssues })
        .from(leads)
        .where(inFunnel(funnelId))
      const result: FillResult = { filled: 0, issues: 0, changedLeadIds: [] }
      for (const row of rows) {
        const values = parseObject(row.fieldValues)
        if (Object.hasOwn(values, field.key) && values[field.key] !== null) continue
        const fill = fillFromIntake(field, parseObject(row.fields))
        if (fill.kind === 'none') continue
        const issues = parseFieldIssues(row.fieldIssues)
        if (fill.kind === 'issue') {
          if (issues.includes(field.key)) continue
          await tx
            .update(leads)
            .set({ fieldIssues: JSON.stringify([...issues, field.key]) })
            .where(eq(leads.id, row.id))
          result.issues += 1
          result.changedLeadIds.push(row.id)
          continue
        }
        const merged = new Map(Object.entries(values))
        merged.set(field.key, fill.value)
        await tx
          .update(leads)
          .set({
            fieldValues: JSON.stringify(Object.fromEntries(merged)),
            fieldIssues: JSON.stringify(issues.filter((key) => key !== field.key)),
          })
          .where(eq(leads.id, row.id))
        await tx
          .insert(leadEvents)
          .values({ leadId: row.id, type: 'fields_changed', payload: JSON.stringify({ keys: [field.key] }), actor })
        result.filled += 1
        result.changedLeadIds.push(row.id)
      }
      return result
    }),
  )
}
