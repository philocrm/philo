import { describe, expect, it } from 'vitest'
import { parseDefinition, visibleQuestions, type FormDefinition } from '../src/forms/definition.ts'

// Form definitions — ADR-0032.

const FIELDS = [
  { key: 'cdl', type: 'boolean' as const, options: [] },
  {
    key: 'license_class',
    type: 'select' as const,
    options: [
      { value: 'a', label: 'Class A' },
      { value: 'b', label: 'Class B' },
    ],
  },
  { key: 'years', type: 'number' as const, options: [] },
]

function form(questions: unknown[], extra: Record<string, unknown> = {}) {
  return { title: 'Apply to drive', questions, ...extra }
}

const EMAIL = { id: 'your_email', kind: 'contact', contact: 'email', label: 'Email', required: true }

describe('parseDefinition', () => {
  it('fills defaults and keeps the questions in order', () => {
    const result = parseDefinition(
      form([
        { id: 'your_name', kind: 'contact', contact: 'name', label: 'Name' },
        EMAIL,
        { id: 'has_cdl', kind: 'field', field: 'cdl', label: 'Do you hold a CDL?', required: true },
        {
          id: 'class',
          kind: 'field',
          field: 'license_class',
          label: 'Class',
          showIf: { question: 'has_cdl', answers: ['yes'] },
        },
        { id: 'resume', kind: 'file', label: 'Résumé', accept: 'documents', maxFiles: 2 },
        { id: 'about', kind: 'text', label: 'Anything else?', multiline: true },
        { id: 'agree', kind: 'consent', label: 'You may contact me about this job.' },
      ]),
      FIELDS,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.submitLabel).toBe('Send')
    expect(result.value.questions.map((question) => question.id)).toEqual([
      'your_name',
      'your_email',
      'has_cdl',
      'class',
      'resume',
      'about',
      'agree',
    ])
    expect(result.value.questions[3]!.showIf).toEqual({ question: 'has_cdl', answers: ['yes'] })
  })

  it.each([
    ['no title', { questions: [EMAIL] }, 'title'],
    ['no questions', form([]), 'questions'],
    ['no email or phone', form([{ id: 'n', kind: 'contact', contact: 'name', label: 'Name' }]), 'questions'],
    ['the only contact optional', form([{ ...EMAIL, required: false }]), 'questions.your_email'],
    ['a reserved id', form([EMAIL, { id: 'utm_source', kind: 'text', label: 'Where' }]), 'questions[1].id'],
    ['a duplicate id', form([EMAIL, { id: 'your_email', kind: 'text', label: 'Again' }]), 'questions[1].id'],
    ['an unknown field', form([EMAIL, { id: 'x', kind: 'field', field: 'nope', label: 'X' }]), 'questions[1].field'],
    [
      'a condition on a later question',
      form([EMAIL, { id: 'class', kind: 'text', label: 'C', showIf: { question: 'has_cdl', answers: ['yes'] } }]),
      'questions[1].showIf',
    ],
    [
      'a condition on a number field',
      form([
        EMAIL,
        { id: 'y', kind: 'field', field: 'years', label: 'Years' },
        { id: 'z', kind: 'text', label: 'Z', showIf: { question: 'y', answers: ['3'] } },
      ]),
      'questions[2].showIf',
    ],
    [
      'an answer the field does not offer',
      form([
        EMAIL,
        { id: 'c', kind: 'field', field: 'license_class', label: 'Class' },
        { id: 'z', kind: 'text', label: 'Z', showIf: { question: 'c', answers: ['d'] } },
      ]),
      'questions[2].showIf',
    ],
    [
      'too many files',
      form([
        EMAIL,
        { id: 'a', kind: 'file', label: 'A', maxFiles: 3 },
        { id: 'b', kind: 'file', label: 'B', maxFiles: 3 },
      ]),
      'questions',
    ],
    ['a script redirect', form([EMAIL], { redirectUrl: 'javascript:alert(1)' }), 'redirectUrl'],
    ['a named colour', form([EMAIL], { accent: 'red' }), 'accent'],
  ])('refuses %s', (_name, raw, path) => {
    const result = parseDefinition(raw, FIELDS)
    expect(result).toMatchObject({ ok: false, error: 'invalid_definition', key: path })
  })
})

describe('visibleQuestions', () => {
  const definition = parseDefinition(
    form([
      EMAIL,
      { id: 'has_cdl', kind: 'field', field: 'cdl', label: 'CDL?' },
      {
        id: 'class',
        kind: 'field',
        field: 'license_class',
        label: 'Class',
        showIf: { question: 'has_cdl', answers: ['yes'] },
      },
      { id: 'endorse', kind: 'text', label: 'Endorsements', showIf: { question: 'class', answers: ['a'] } },
    ]),
    FIELDS,
  )
  const value = (definition as { value: FormDefinition }).value
  const ids = (answers: Record<string, string[]>) => visibleQuestions(value, answers).map((question) => question.id)

  it('shows a question when its condition holds, and hides a chain with its first link', () => {
    expect(ids({})).toEqual(['your_email', 'has_cdl'])
    expect(ids({ has_cdl: ['yes'], class: ['a'] })).toEqual(['your_email', 'has_cdl', 'class', 'endorse'])
    expect(ids({ has_cdl: ['no'], class: ['a'] })).toEqual(['your_email', 'has_cdl'])
  })
})
