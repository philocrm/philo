import type { FieldDefinition } from '../fields/service.ts'
import { errKey, ok, type Result } from '../result.ts'

/**
 * A form Philo serves — ADR-0032. Stored as JSON on `intake_forms.definition`
 * and checked here on every write, so the page, the builder, REST and MCP all
 * read one shape.
 */
export interface FormDefinition {
  title: string
  intro: string | null
  submitLabel: string
  successMessage: string
  /** Sent to after a submission instead of the message; http(s) only. */
  redirectUrl: string | null
  /** `#rrggbb`, for the button and focus ring. */
  accent: string | null
  questions: FormQuestion[]
}

export const CONTACT_KINDS = ['name', 'email', 'phone'] as const
export type ContactKind = (typeof CONTACT_KINDS)[number]

export const FILE_ACCEPTS = ['documents', 'images', 'any'] as const
export type FileAccept = (typeof FILE_ACCEPTS)[number]

interface QuestionBase {
  /** Stable, and the answer's intake key for `text`, `file` and `consent`. */
  id: string
  label: string
  help: string | null
  required: boolean
  /** Shown only when an earlier question has one of these answers. */
  showIf: { question: string; answers: string[] } | null
}

export type FormQuestion =
  | (QuestionBase & { kind: 'contact'; contact: ContactKind })
  | (QuestionBase & { kind: 'field'; field: string })
  | (QuestionBase & { kind: 'text'; multiline: boolean })
  | (QuestionBase & { kind: 'file'; accept: FileAccept; maxFiles: number })
  | (QuestionBase & { kind: 'consent' })

export const MAX_QUESTIONS = 50
/** Files one submission may carry, over all its file questions — ADR-0032. */
export const MAX_FORM_FILES = 5
export const MAX_FORM_TITLE_LENGTH = 200
export const MAX_FORM_TEXT_LENGTH = 2_000
export const MAX_QUESTION_LABEL_LENGTH = 500
export const MAX_SUBMIT_LABEL_LENGTH = 60
export const MAX_REDIRECT_URL_LENGTH = 2_000

const QUESTION_ID = /^[a-z][a-z0-9_]{0,39}$/
const ACCENT = /^#[0-9a-f]{6}$/i

/** `#rrggbb` and nothing else, so an accent that passes can be written into CSS as it is. */
export function isAccent(value: unknown): value is string {
  return typeof value === 'string' && ACCENT.test(value)
}

/** Keys intake reads for itself — the contact columns and ADR-0018's attribution. */
const RESERVED_IDS: ReadonlySet<string> = new Set([
  'name',
  'first_name',
  'last_name',
  'email',
  'phone',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'ttclid',
  'li_fat_id',
])

/** The answers a `showIf` can name: a yes/no or choice field's. */
export const BOOLEAN_ANSWERS = ['yes', 'no'] as const

export type DefinitionError = 'invalid_definition'

type Fields = Pick<FieldDefinition, 'key' | 'type' | 'options'>[]

/** A refusal names where: `questions[2].field`, or `title`. */
type Check<T> = Result<T, DefinitionError>

function fail<T>(path: string): Check<T> {
  return errKey('invalid_definition', path)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(
  value: unknown,
  max: number,
  options: { optional?: boolean; fallback?: string } = {},
): string | null | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (options.fallback !== undefined) return options.fallback
    return options.optional === true ? null : undefined
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > max ? undefined : trimmed
}

/** The answers a question can give, for a later `showIf` — or none if it cannot be a condition. */
function answersOf(question: FormQuestion, fields: Fields): readonly string[] | undefined {
  if (question.kind === 'consent') return BOOLEAN_ANSWERS
  if (question.kind !== 'field') return undefined
  const field = fields.find((candidate) => candidate.key === question.field)
  if (field === undefined) return undefined
  if (field.type === 'boolean') return BOOLEAN_ANSWERS
  if (field.type === 'select' || field.type === 'multi_select') return field.options.map((option) => option.value)
  return undefined
}

function parseQuestion(raw: unknown, index: number, earlier: FormQuestion[], fields: Fields): Check<FormQuestion> {
  const at = `questions[${index}]`
  if (!isObject(raw)) return fail(at)
  const id = raw['id']
  if (typeof id !== 'string' || !QUESTION_ID.test(id) || RESERVED_IDS.has(id)) return fail(`${at}.id`)
  if (earlier.some((question) => question.id === id)) return fail(`${at}.id`)
  const label = text(raw['label'], MAX_QUESTION_LABEL_LENGTH)
  if (label === undefined || label === null) return fail(`${at}.label`)
  const help = text(raw['help'], MAX_FORM_TEXT_LENGTH, { optional: true })
  if (help === undefined) return fail(`${at}.help`)
  const required = raw['required'] ?? false
  if (typeof required !== 'boolean') return fail(`${at}.required`)

  let showIf: QuestionBase['showIf'] = null
  if (raw['showIf'] !== undefined && raw['showIf'] !== null) {
    const condition = raw['showIf']
    if (!isObject(condition)) return fail(`${at}.showIf`)
    const target = earlier.find((question) => question.id === condition['question'])
    const possible = target === undefined ? undefined : answersOf(target, fields)
    const answers = condition['answers']
    if (possible === undefined || !Array.isArray(answers) || answers.length === 0) return fail(`${at}.showIf`)
    if (!answers.every((answer) => typeof answer === 'string' && possible.includes(answer))) return fail(`${at}.showIf`)
    showIf = { question: target!.id, answers: [...new Set(answers as string[])] }
  }

  const base = { id, label, help, required, showIf }
  switch (raw['kind']) {
    case 'contact': {
      const contact = raw['contact']
      if (!CONTACT_KINDS.includes(contact as ContactKind)) return fail(`${at}.contact`)
      if (earlier.some((question) => question.kind === 'contact' && question.contact === contact)) {
        return fail(`${at}.contact`)
      }
      return ok({ ...base, kind: 'contact', contact: contact as ContactKind })
    }
    case 'field': {
      const field = raw['field']
      if (typeof field !== 'string' || !fields.some((candidate) => candidate.key === field)) return fail(`${at}.field`)
      if (earlier.some((question) => question.kind === 'field' && question.field === field)) return fail(`${at}.field`)
      return ok({ ...base, kind: 'field', field })
    }
    case 'text': {
      const multiline = raw['multiline'] ?? false
      if (typeof multiline !== 'boolean') return fail(`${at}.multiline`)
      return ok({ ...base, kind: 'text', multiline })
    }
    case 'file': {
      const accept = raw['accept'] ?? 'documents'
      if (!FILE_ACCEPTS.includes(accept as FileAccept)) return fail(`${at}.accept`)
      const maxFiles = raw['maxFiles'] ?? 1
      if (typeof maxFiles !== 'number' || !Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_FORM_FILES) {
        return fail(`${at}.maxFiles`)
      }
      return ok({ ...base, kind: 'file', accept: accept as FileAccept, maxFiles })
    }
    case 'consent':
      return ok({ ...base, kind: 'consent' })
    default:
      return fail(`${at}.kind`)
  }
}

/**
 * Checks a definition against the funnel's typed fields. The form must be able
 * to file a lead: it asks for an email or a phone, and if it asks for only one
 * of them, that one is required (intake refuses a lead with neither).
 */
export function parseDefinition(raw: unknown, fields: Fields): Check<FormDefinition> {
  if (!isObject(raw)) return fail('definition')
  const title = text(raw['title'], MAX_FORM_TITLE_LENGTH)
  if (title === undefined || title === null) return fail('title')
  const intro = text(raw['intro'], MAX_FORM_TEXT_LENGTH, { optional: true })
  if (intro === undefined) return fail('intro')
  const submitLabel = text(raw['submitLabel'], MAX_SUBMIT_LABEL_LENGTH, { fallback: 'Send' })
  if (submitLabel === undefined || submitLabel === null) return fail('submitLabel')
  const successMessage = text(raw['successMessage'], MAX_FORM_TEXT_LENGTH, {
    fallback: 'Thank you. We will be in touch.',
  })
  if (successMessage === undefined || successMessage === null) return fail('successMessage')
  const redirectUrl = text(raw['redirectUrl'], MAX_REDIRECT_URL_LENGTH, { optional: true })
  if (redirectUrl === undefined || (redirectUrl !== null && !isWebUrl(redirectUrl))) return fail('redirectUrl')
  const accent = text(raw['accent'], 7, { optional: true })
  if (accent === undefined || (accent !== null && !isAccent(accent))) return fail('accent')

  const rawQuestions = raw['questions']
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > MAX_QUESTIONS) {
    return fail('questions')
  }
  const questions: FormQuestion[] = []
  for (const [index, entry] of rawQuestions.entries()) {
    const parsed = parseQuestion(entry, index, questions, fields)
    if (!parsed.ok) return parsed
    questions.push(parsed.value)
  }

  const reach = questions.filter(
    (question) => question.kind === 'contact' && (question.contact === 'email' || question.contact === 'phone'),
  )
  if (reach.length === 0) return fail('questions')
  if (reach.length === 1 && (!reach[0]!.required || reach[0]!.showIf !== null)) return fail(`questions.${reach[0]!.id}`)
  const files = questions.reduce((sum, question) => sum + (question.kind === 'file' ? question.maxFiles : 0), 0)
  if (files > MAX_FORM_FILES) return fail('questions')

  return ok({
    title,
    intro,
    submitLabel,
    successMessage,
    redirectUrl,
    accent: accent === null ? null : accent.toLowerCase(),
    questions,
  })
}

function isWebUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Which questions show for these answers. A question whose condition names a
 * hidden question is hidden too, so a chain collapses with its first link.
 */
export function visibleQuestions(definition: FormDefinition, answers: Record<string, string[]>): FormQuestion[] {
  const shown = new Set<string>()
  const visible: FormQuestion[] = []
  for (const question of definition.questions) {
    const condition = question.showIf
    if (condition !== null) {
      if (!shown.has(condition.question)) continue
      const given = answers[condition.question] ?? []
      if (!given.some((answer) => condition.answers.includes(answer))) continue
    }
    shown.add(question.id)
    visible.push(question)
  }
  return visible
}
