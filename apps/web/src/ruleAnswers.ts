import type { AnswerCondition, ChecklistItem, FieldAnswerOp, FieldDefinition, FieldType } from './api.ts'
import { currentLanguage, translate, type TranslationKey } from './i18n/index.ts'

// How the rule editor names a rule's answer conditions — ADR-0016. The server
// checks every condition; this only decides which choices to offer and how a
// condition reads back as words.

/** The operators each field type takes, in the order the editor offers them. */
const OPS_BY_TYPE: Record<FieldType, readonly FieldAnswerOp[]> = {
  text: ['eq', 'set', 'empty'],
  number: ['lt', 'lte', 'eq', 'gte', 'gt', 'set', 'empty'],
  date: ['before', 'onOrBefore', 'eq', 'onOrAfter', 'after', 'set', 'empty'],
  boolean: ['eq', 'set', 'empty'],
  select: ['in', 'set', 'empty'],
  multi_select: ['includes', 'set', 'empty'],
}

export function opsFor(type: FieldType): readonly FieldAnswerOp[] {
  return OPS_BY_TYPE[type]
}

/** The operator as the editor's menu and the rule sentence say it. */
export function opLabel(op: FieldAnswerOp, type: FieldType): string {
  switch (op) {
    case 'set':
      return translate('rules', 'opSet')
    case 'empty':
      return translate('rules', 'opEmpty')
    case 'eq':
      return type === 'date' ? translate('rules', 'opOn') : translate('rules', 'opIs')
    case 'gt':
      return translate('rules', 'opGt')
    case 'gte':
      return translate('rules', 'opGte')
    case 'lt':
      return translate('rules', 'opLt')
    case 'lte':
      return translate('rules', 'opLte')
    case 'before':
      return translate('rules', 'opBefore')
    case 'onOrBefore':
      return translate('rules', 'opOnOrBefore')
    case 'after':
      return translate('rules', 'opAfter')
    case 'onOrAfter':
      return translate('rules', 'opOnOrAfter')
    case 'in':
      return translate('rules', 'opIn')
    case 'includes':
      return translate('rules', 'opIncludes')
  }
}

export const CHECKLIST_STATUS_LABELS = {
  pass: 'passed',
  flag: 'flagged',
  pending: 'notFinished',
} as const satisfies Record<string, TranslationKey<'rules'>>
export const ITEM_RESULT_LABELS = {
  pass: 'passed',
  flag: 'flagged',
  unknown: 'notAnswered',
} as const satisfies Record<string, TranslationKey<'rules'>>

function optionLabel(field: FieldDefinition, value: string): string {
  return field.options.find((option) => option.value === value)?.label ?? value
}

function orList(values: readonly string[]): string {
  if (values.length <= 1) return values[0] ?? ''
  return translate('rules', 'orList', { list: values.slice(0, -1).join(', '), last: values.at(-1) ?? '' })
}

/** One condition in words: "Years of experience is under 2", "the checklist is flagged". */
export function describeAnswer(answer: AnswerCondition, fields: readonly FieldDefinition[], items: readonly ChecklistItem[]): string {
  if ('checklist' in answer) {
    return translate('rules', 'checklistIs', { status: translate('rules', CHECKLIST_STATUS_LABELS[answer.checklist]) })
  }
  if ('check' in answer) {
    const item = items.find((candidate) => candidate.key === answer.check)
    return translate('rules', 'itemIs', {
      question: item?.question ?? answer.check,
      result: translate('rules', ITEM_RESULT_LABELS[answer.result]),
    })
  }
  const field = fields.find((candidate) => candidate.key === answer.field)
  if (field === undefined) return translate('rules', 'condition', { field: answer.field, op: answer.op })
  const op = opLabel(answer.op, field.type)
  const value = answer.value
  if (value === undefined) return translate('rules', 'condition', { field: field.label, op })
  return translate('rules', 'conditionValue', { field: field.label, op, value: valueText(field, value) })
}

function valueText(field: FieldDefinition, value: string | number | boolean | string[]): string {
  if (Array.isArray(value)) return orList(value.map((item) => optionLabel(field, item)))
  if (typeof value === 'boolean') return value ? translate('rules', 'yes') : translate('rules', 'no')
  if (typeof value === 'number') return value.toLocaleString(currentLanguage())
  return field.type === 'text' ? translate('rules', 'quoted', { value }) : value
}

/** Several conditions joined: "a, b and c". */
export function describeAnswers(answers: readonly AnswerCondition[], fields: readonly FieldDefinition[], items: readonly ChecklistItem[]): string {
  const parts = answers.map((answer) => describeAnswer(answer, fields, items))
  if (parts.length <= 1) return parts[0] ?? ''
  return translate('rules', 'andList', { list: parts.slice(0, -1).join(', '), last: parts.at(-1) ?? '' })
}
