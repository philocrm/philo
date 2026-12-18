import { sql, type SQL } from 'drizzle-orm'
import {
  CHECKLIST_RESULTS,
  CHECKLIST_STATUS_SQL,
  itemResultCondition,
  type ChecklistItem,
  type ChecklistResult,
  type ChecklistStatus,
} from '../checklist/service.ts'
import {
  isIsoDate,
  jsonArrayAtHasAnyString,
  jsonBooleanIs,
  jsonIsBlank,
  jsonNumber,
  jsonString,
  NEVER,
} from '../db/dialect.ts'
import { leads } from '../db/schema.ts'
import { checkValue, MAX_SELECT_OPTIONS, type FieldDefinition, type FieldType } from '../fields/service.ts'

// Answer conditions on stage rules — ADR-0016. A rule may test the lead's
// typed field values and checklist results as well as (or instead of) time. Every condition must
// hold. Conditions are checked against the rule's funnel when the rule is
// written; when it runs, a stored value that does not fit its field never
// satisfies a comparison, because the move happens with no person looking.

/** At most this many answer conditions on one rule. */
export const MAX_RULE_ANSWERS = 10

export const FIELD_ANSWER_OPS = [
  'set',
  'empty',
  'eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'onOrBefore',
  'after',
  'onOrAfter',
  'in',
  'includes',
] as const
export type FieldAnswerOp = (typeof FIELD_ANSWER_OPS)[number]

/** One condition on a typed field. `value` is absent for `set` and `empty`. */
export interface FieldAnswer {
  field: string
  op: FieldAnswerOp
  value?: string | number | boolean | string[]
}

/** The overall checklist result. `none` describes the funnel, not the lead, so it is not offered. */
export const CHECKLIST_ANSWER_STATUSES = ['pass', 'flag', 'pending'] as const satisfies readonly ChecklistStatus[]
export interface ChecklistAnswer {
  checklist: (typeof CHECKLIST_ANSWER_STATUSES)[number]
}

/** One checklist item's result; `unknown` also matches an item with no result yet. */
export interface CheckAnswer {
  check: string
  result: ChecklistResult
}

export type AnswerCondition = FieldAnswer | ChecklistAnswer | CheckAnswer

/** What a rule's conditions are checked against: its funnel's fields and checklist items. */
export interface AnswerContext {
  fields: ReadonlyMap<string, FieldDefinition>
  items: ReadonlySet<string>
}

export function answerContext(fields: readonly FieldDefinition[], items: readonly ChecklistItem[]): AnswerContext {
  return { fields: new Map(fields.map((field) => [field.key, field])), items: new Set(items.map((item) => item.key)) }
}

export function isFieldAnswer(condition: AnswerCondition): condition is FieldAnswer {
  return 'field' in condition
}

/** The operators each field type takes, beside `set` and `empty`, which every type takes. */
const OPS_BY_TYPE: Record<FieldType, readonly FieldAnswerOp[]> = {
  text: ['eq'],
  number: ['eq', 'gt', 'gte', 'lt', 'lte'],
  date: ['eq', 'before', 'onOrBefore', 'after', 'onOrAfter'],
  boolean: ['eq'],
  select: ['in'],
  multi_select: ['includes'],
}

/** Which operators a field of this type takes, `set` and `empty` included. */
export function opsFor(type: FieldType): FieldAnswerOp[] {
  return ['set', 'empty', ...OPS_BY_TYPE[type]]
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

/** A non-empty list of distinct current option values, as `in` and `includes` take. */
function optionList(field: FieldDefinition, raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const values: unknown[] = raw
  if (values.length === 0 || values.length > MAX_SELECT_OPTIONS) return undefined
  if (!values.every((value) => typeof value === 'string' && field.options.some((option) => option.value === value))) return undefined
  const unique = [...new Set(values as string[])]
  return unique.length === values.length ? unique : undefined
}

/** Exactly these keys, no others. */
function hasKeys(raw: Record<string, unknown>, ...wanted: string[]): boolean {
  const keys = Object.keys(raw)
  return keys.length === wanted.length && wanted.every((key) => keys.includes(key))
}

/** One condition, checked against the funnel, in its stored form; undefined when it does not fit. */
function parseOne(raw: unknown, context: AnswerContext): AnswerCondition | undefined {
  if (!isRecord(raw)) return undefined
  if ('checklist' in raw) {
    const status = raw['checklist']
    const fits = hasKeys(raw, 'checklist') && (CHECKLIST_ANSWER_STATUSES as readonly unknown[]).includes(status)
    return fits ? { checklist: status as ChecklistAnswer['checklist'] } : undefined
  }
  if ('check' in raw) {
    const { check, result } = raw
    const fits =
      hasKeys(raw, 'check', 'result') &&
      typeof check === 'string' &&
      context.items.has(check) &&
      (CHECKLIST_RESULTS as readonly unknown[]).includes(result)
    return fits ? { check: check as string, result: result as ChecklistResult } : undefined
  }
  const fields = context.fields
  const keys = Object.keys(raw)
  if (!keys.every((key) => key === 'field' || key === 'op' || key === 'value')) return undefined
  const field = typeof raw['field'] === 'string' ? fields.get(raw['field']) : undefined
  if (field === undefined) return undefined
  const op = raw['op']
  if (typeof op !== 'string' || !opsFor(field.type).includes(op as FieldAnswerOp)) return undefined
  if (op === 'set' || op === 'empty') {
    return raw['value'] === undefined ? { field: field.key, op } : undefined
  }
  if (op === 'in' || op === 'includes') {
    const values = optionList(field, raw['value'])
    return values === undefined ? undefined : { field: field.key, op, value: values }
  }
  // A comparison takes one value the field itself would accept. A blank text
  // is "clear" to checkValue, so it is no value to compare with either.
  const value = checkValue(field, raw['value'])
  if (value === undefined || value === null || Array.isArray(value)) return undefined
  return { field: field.key, op: op as FieldAnswerOp, value }
}

/**
 * A rule's answer conditions as sent, checked against its funnel's fields and
 * checklist items. Undefined when the list, or any condition in it, does not fit.
 */
export function parseAnswers(raw: unknown, context: AnswerContext): AnswerCondition[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const list: unknown[] = raw
  if (list.length > MAX_RULE_ANSWERS) return undefined
  const parsed: AnswerCondition[] = []
  for (const item of list) {
    const condition = parseOne(item, context)
    if (condition === undefined) return undefined
    parsed.push(condition)
  }
  return parsed
}

/** Answers as stored. The service wrote them, so this only drops what is not an object. */
export function readAnswers(raw: string): AnswerCondition[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is AnswerCondition =>
            isRecord(item) && (typeof item['field'] === 'string' || typeof item['checklist'] === 'string' || typeof item['check'] === 'string'),
        )
      : []
  } catch {
    return []
  }
}

/** The option values an `in` or `includes` condition names. */
function optionsNamed(condition: FieldAnswer): string[] {
  return Array.isArray(condition.value) ? condition.value : []
}

const COMPARE: Partial<Record<FieldAnswerOp, SQL>> = {
  eq: sql.raw('='),
  gt: sql.raw('>'),
  gte: sql.raw('>='),
  lt: sql.raw('<'),
  lte: sql.raw('<='),
  before: sql.raw('<'),
  onOrBefore: sql.raw('<='),
  after: sql.raw('>'),
  onOrAfter: sql.raw('>='),
}

/**
 * The SQL for one condition: over `leads.field_values` for a field, and with
 * the checklist filters' own SQL for a checklist condition, so a rule and the
 * `checklist=` / `check.<item>=` filters agree. Paths are slugs
 * (FIELD_KEY_PATTERN) but still bound, never spliced. A field or item the
 * funnel no longer defines matches nothing; the services refuse to delete one
 * a rule names, so that is only a safety net.
 */
export function answerSql(condition: AnswerCondition, context: AnswerContext): SQL {
  if ('checklist' in condition) return sql`${CHECKLIST_STATUS_SQL} = ${condition.checklist}`
  if ('check' in condition) return context.items.has(condition.check) ? itemResultCondition(condition.check, condition.result) : NEVER
  const field = context.fields.get(condition.field)
  if (field === undefined) return NEVER
  const at = `$.${field.key}`
  const text = jsonString(leads.fieldValues, at)
  // No value: the key is missing or null, or holds a blank string or an empty list.
  const empty = jsonIsBlank(leads.fieldValues, at)
  switch (condition.op) {
    case 'empty':
      return empty
    case 'set':
      return sql`NOT ${empty}`
    case 'in':
    case 'includes': {
      const named = optionsNamed(condition)
      if (condition.op === 'includes') return jsonArrayAtHasAnyString(leads.fieldValues, at, named)
      const values = sql.join(
        named.map((value) => sql`${value}`),
        sql`, `,
      )
      return sql`${text} IN (${values})`
    }
    default: {
      const op = COMPARE[condition.op]!
      const value = condition.value
      switch (field.type) {
        case 'number':
          return typeof value === 'number' ? sql`${jsonNumber(leads.fieldValues, at)} ${op} ${value}` : NEVER
        case 'date':
          return typeof value === 'string' ? sql`(${isIsoDate(text)} AND ${text} ${op} ${value})` : NEVER
        case 'boolean':
          return typeof value === 'boolean' ? jsonBooleanIs(leads.fieldValues, at, value) : NEVER
        case 'text':
          return typeof value === 'string' ? sql`${text} = ${value}` : NEVER
        default:
          return NEVER
      }
    }
  }
}
