import { FILE_ACCEPTS, type FileAccept, type FormQuestion } from '../forms/definition.ts'

/*
 * What a stage asks a lead for on the portal — ADR-0041, 19.1b: some of the
 * funnel's fields, and named files. Shown only while still missing.
 */

export interface FileRequest {
  /** Stable within the stage; names the request in `portal_answered` events. */
  id: string
  label: string
  help: string | null
  accept: FileAccept
}

export interface PortalRequests {
  /** Field keys of the stage's own funnel. */
  fields: string[]
  files: FileRequest[]
  /** Meeting types offered as "Book a time" — 19.1c. */
  meetings: number[]
}

export const EMPTY_REQUESTS: PortalRequests = { fields: [], files: [], meetings: [] }
export const MAX_OFFERED_MEETINGS = 10
export const MAX_REQUESTED_FIELDS = 20
export const MAX_REQUESTED_FILES = 10
export const MAX_FILES_PER_REQUEST = 5
const MAX_LABEL_LENGTH = 200
const MAX_HELP_LENGTH = 500
const REQUEST_ID = /^[a-z][a-z0-9_]{0,39}$/

/** The stored text, read leniently: anything unreadable asks for nothing. */
export function readPortalRequests(stored: string | null | undefined): PortalRequests {
  if (stored === null || stored === undefined || stored === '') return EMPTY_REQUESTS
  try {
    const parsed = parsePortalRequests(JSON.parse(stored), undefined)
    return parsed.ok ? parsed.value : EMPTY_REQUESTS
  } catch {
    return EMPTY_REQUESTS
  }
}

function text(raw: unknown, max: number): string | null | undefined {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value.length > max) return undefined
  return value === '' ? null : value
}

/** Nothing asked and nothing offered. */
export function isEmptyRequests(requests: PortalRequests): boolean {
  return requests.fields.length === 0 && requests.files.length === 0 && requests.meetings.length === 0
}

/**
 * Validates what an admin sends. With `known`, every requested field must be
 * one of the stage funnel's keys and every meeting an existing meeting type;
 * without, what is stored is kept as it is.
 */
export function parsePortalRequests(
  raw: unknown,
  known: { fieldKeys: ReadonlySet<string>; meetingIds: ReadonlySet<number> } | undefined,
): { ok: true; value: PortalRequests } | { ok: false } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false }
  const input = raw as Record<string, unknown>
  const rawFields = input['fields'] ?? []
  const rawFiles = input['files'] ?? []
  if (!Array.isArray(rawFields) || !Array.isArray(rawFiles)) return { ok: false }
  if (rawFields.length > MAX_REQUESTED_FIELDS || rawFiles.length > MAX_REQUESTED_FILES) return { ok: false }

  const fields: string[] = []
  for (const key of rawFields) {
    if (typeof key !== 'string' || fields.includes(key)) return { ok: false }
    if (known !== undefined && !known.fieldKeys.has(key)) return { ok: false }
    fields.push(key)
  }

  const files: FileRequest[] = []
  for (const entry of rawFiles) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { ok: false }
    const file = entry as Record<string, unknown>
    const id = file['id']
    if (typeof id !== 'string' || !REQUEST_ID.test(id) || files.some((other) => other.id === id)) return { ok: false }
    const label = text(file['label'], MAX_LABEL_LENGTH)
    const help = text(file['help'], MAX_HELP_LENGTH)
    if (label === undefined || label === null || help === undefined) return { ok: false }
    const accept = file['accept'] ?? 'documents'
    if (typeof accept !== 'string' || !(FILE_ACCEPTS as readonly string[]).includes(accept)) return { ok: false }
    files.push({ id, label, help, accept: accept as FileAccept })
  }
  const rawMeetings = input['meetings'] ?? []
  if (!Array.isArray(rawMeetings) || rawMeetings.length > MAX_OFFERED_MEETINGS) return { ok: false }
  const meetings: number[] = []
  for (const id of rawMeetings) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || meetings.includes(id)) return { ok: false }
    if (known !== undefined && !known.meetingIds.has(id)) return { ok: false }
    meetings.push(id)
  }
  return { ok: true, value: { fields, files, meetings } }
}

/** The question id a requested field is answered under. */
export function fieldQuestionId(key: string): string {
  return `field__${key}`
}

/**
 * The still-missing requests as form questions, so the portal reuses the form
 * page's controls and checks (ADR-0032). Nothing is required: a lead may send
 * one answer now and the rest later.
 */
export function requestQuestions(
  requests: PortalRequests,
  labels: ReadonlyMap<string, string>,
  missingFields: ReadonlySet<string>,
  answeredFiles: ReadonlySet<string>,
): FormQuestion[] {
  const questions: FormQuestion[] = []
  for (const key of requests.fields) {
    const label = labels.get(key)
    if (label === undefined || !missingFields.has(key)) continue
    questions.push({
      id: fieldQuestionId(key),
      kind: 'field',
      field: key,
      label,
      help: null,
      required: false,
      showIf: null,
    })
  }
  for (const file of requests.files) {
    if (answeredFiles.has(file.id)) continue
    questions.push({
      id: `file__${file.id}`,
      kind: 'file',
      label: file.label,
      help: file.help,
      required: false,
      showIf: null,
      accept: file.accept,
      maxFiles: MAX_FILES_PER_REQUEST,
    })
  }
  return questions
}
