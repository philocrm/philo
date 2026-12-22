import { MAX_ATTACHMENT_BYTES } from '../leads/attachments.ts'
import type { FieldDefinition } from '../fields/service.ts'
import { visibleQuestions, type FormDefinition } from './definition.ts'
import { fileTypeAllowed } from './page.ts'
import { translator, type Translate } from '../i18n/catalog.ts'

/**
 * A post to a form Philo serves, read against its definition — ADR-0032. The
 * answer becomes an ordinary intake payload, so everything after this is the
 * intake path every form takes.
 */

export interface UploadedFile {
  questionId: string
  filename: string
  contentType: string
  data: Uint8Array
}

export interface ReadSubmission {
  /** Intake keys to values: contact columns by their reserved names, others by question id. */
  payload: Record<string, unknown>
  files: UploadedFile[]
  /** Question ids and what is wrong; empty when the answers will do. */
  errors: Record<string, string>
  /** The answers as given, to put back on the page after a refusal. */
  values: Record<string, string[]>
  /** Field key to the question that fills it. */
  fieldQuestions: Map<string, string>
}

type Raw = Record<string, string | File | (string | File)[]>

function list(value: string | File | (string | File)[] | undefined): (string | File)[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

/** A browser sends an empty file part for a file input left empty. */
function isRealFile(value: string | File): value is File {
  return typeof value !== 'string' && (value.size > 0 || value.name !== '')
}

export async function readSubmission(
  definition: FormDefinition,
  fields: Pick<FieldDefinition, 'key' | 'type' | 'options'>[],
  raw: Raw,
  t: Translate = translator(),
): Promise<ReadSubmission> {
  const values: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    const strings = list(value)
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
    if (strings.length > 0) values[key] = strings
  }
  const questionIds = new Set(definition.questions.map((question) => question.id))
  // Everything that is not a question's answer passes through as intake reads
  // it today: attribution, the honeypot, the token.
  const payload: Record<string, unknown> = {}
  for (const [key, given] of Object.entries(values)) {
    if (!questionIds.has(key)) payload[key] = given.length === 1 ? given[0] : given
  }

  const errors: Record<string, string> = {}
  const files: UploadedFile[] = []
  const fieldQuestions = new Map<string, string>()
  for (const question of visibleQuestions(definition, values)) {
    const given = values[question.id] ?? []
    if (question.kind === 'file') {
      const chosen = list(raw[question.id]).filter(isRealFile)
      if (chosen.length === 0) {
        if (question.required) errors[question.id] = t('forms', 'addFile')
        continue
      }
      if (chosen.length > question.maxFiles) {
        errors[question.id] = t('forms', 'maxFiles', { count: question.maxFiles })
        continue
      }
      for (const file of chosen) {
        if (file.size > MAX_ATTACHMENT_BYTES) errors[question.id] = t('forms', 'fileTooLarge')
        else if (!fileTypeAllowed(question.accept, file.type)) errors[question.id] = t('forms', 'fileType')
      }
      if (errors[question.id] !== undefined) continue
      for (const file of chosen) {
        files.push({
          questionId: question.id,
          filename: file.name,
          contentType: file.type,
          data: new Uint8Array(await file.arrayBuffer()),
        })
      }
      continue
    }
    if (given.length === 0) {
      if (question.required)
        errors[question.id] = question.kind === 'consent' ? t('forms', 'tickBox') : t('forms', 'answer')
      continue
    }
    if (question.kind === 'contact') {
      payload[question.contact] = given[0]
      continue
    }
    if (question.kind === 'field') {
      const field = fields.find((candidate) => candidate.key === question.field)
      if (field === undefined) continue
      fieldQuestions.set(field.key, question.id)
      payload[question.id] = field.type === 'multi_select' ? given : given[0]
      continue
    }
    payload[question.id] = question.kind === 'consent' ? 'yes' : given[0]
  }
  return { payload, files, errors, values, fieldQuestions }
}
