import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useState } from 'react'
import {
  apiErrorMessage,
  fetchFields,
  fetchForm,
  saveFormDefinition,
  type FieldDefinition,
  type FormDefinition,
  type FormQuestion,
  type FormRecord,
} from './api.ts'
import { ApiError } from './http.ts'
import { CopyButton } from './IntakeDetails.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * The page Philo serves for a form — ADR-0032: its questions, edited here and
 * saved whole. The server checks the definition; this screen only keeps the
 * shape right and says what the server refused.
 */

type Kind = FormQuestion['kind']

const KIND_LABELS: Record<Kind, TranslationKey<'formBuilder'>> = {
  contact: 'kContact',
  field: 'kField',
  text: 'kText',
  file: 'kFile',
  consent: 'kConsent',
}

const CONTACT_LABELS = {
  name: 'cName',
  email: 'cEmail',
  phone: 'cPhone',
} as const satisfies Record<string, TranslationKey<'formBuilder'>>

/** A form to start from: what intake needs, nothing more. */
export function starterDefinition(funnelName: string): FormDefinition {
  return {
    title: funnelName,
    intro: null,
    submitLabel: translate('formBuilder', 'send'),
    successMessage: translate('formBuilder', 'thanks'),
    redirectUrl: null,
    accent: null,
    questions: [
      {
        id: 'your_name',
        kind: 'contact',
        contact: 'name',
        label: translate('formBuilder', 'yourName'),
        required: false,
        help: null,
        showIf: null,
      },
      { id: 'your_email', kind: 'contact', contact: 'email', label: translate('formBuilder', 'cEmail'), required: true, help: null, showIf: null },
      {
        id: 'your_phone',
        kind: 'contact',
        contact: 'phone',
        label: translate('formBuilder', 'cPhone'),
        required: false,
        help: null,
        showIf: null,
      },
    ],
  }
}

/** A slug from a label, unique among `taken`. */
export function questionId(label: string, taken: string[]): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, 'q_$1')
      .slice(0, 32) || 'question'
  let id = /^[a-z]/.test(base) ? base : `q_${base}`
  for (let n = 2; taken.includes(id); n += 1) id = `${base}_${n}`
  return id
}

function newQuestion(kind: Kind, taken: string[], fields: FieldDefinition[]): FormQuestion {
  const common = { required: false, help: null, showIf: null }
  switch (kind) {
    case 'contact':
      return { ...common, id: questionId('phone', taken), kind, contact: 'phone', label: translate('formBuilder', 'cPhone') }
    case 'field': {
      const field = fields[0]!
      return { ...common, id: questionId(field.key, taken), kind, field: field.key, label: field.label }
    }
    case 'text':
      return { ...common, id: questionId('question', taken), kind, multiline: false, label: translate('formBuilder', 'yourQuestion') }
    case 'file':
      return {
        ...common,
        id: questionId('file', taken),
        kind,
        accept: 'documents',
        maxFiles: 1,
        label: translate('formBuilder', 'attachFile'),
      }
    case 'consent':
      return { ...common, id: questionId('consent', taken), kind, label: translate('formBuilder', 'mayContact') }
  }
}

/** The answers a question can be shown on, for an earlier yes/no or choice question. */
function conditionAnswers(question: FormQuestion, fields: FieldDefinition[]): { value: string; label: string }[] {
  if (question.kind === 'consent') return [{ value: 'yes', label: translate('formBuilder', 'ticked') }]
  if (question.kind !== 'field') return []
  const field = fields.find((candidate) => candidate.key === question.field)
  if (field === undefined) return []
  if (field.type === 'boolean') {
    return [
      { value: 'yes', label: translate('formBuilder', 'yes') },
      { value: 'no', label: translate('formBuilder', 'no') },
    ]
  }
  if (field.type === 'select' || field.type === 'multi_select') return field.options
  return []
}

const PATH_LABELS: Record<string, TranslationKey<'formBuilder'>> = {
  title: 'eTitle',
  questions: 'eQuestions',
  redirectUrl: 'eRedirect',
  accent: 'eAccent',
}

/** The server's refusal, said about the part it names. */
export function definitionErrorText(error: unknown, questions: FormQuestion[]): string {
  if (!(error instanceof ApiError) || error.code !== 'invalid_definition') return apiErrorMessage(error)
  const key = typeof error.extra['key'] === 'string' ? error.extra['key'] : ''
  if (PATH_LABELS[key] !== undefined) return translate('formBuilder', PATH_LABELS[key])
  const single = /^questions\.([a-z0-9_]+)$/.exec(key)
  if (single !== null) return translate('formBuilder', 'eSingle')
  const at = /^questions\[(\d+)\]\.(\w+)$/.exec(key)
  if (at !== null) {
    const question = questions[Number(at[1])]
    const name =
      question === undefined
        ? translate('formBuilder', 'questionN', { n: Number(at[1]) + 1 })
        : translate('formBuilder', 'quotedLabel', { label: question.label })
    const part = (
      { id: 'pId', field: 'pField', contact: 'pContact', showIf: 'pShowIf' } as Record<string, TranslationKey<'formBuilder'>>
    )[at[2]!]
    return translate('formBuilder', 'problem', { name, part: translate('formBuilder', part ?? 'pInvalid') })
  }
  return translate('formBuilder', 'notSaved')
}

export interface FormBuilderProps {
  formId: number
  funnelId: number
  funnelName: string
  onSessionExpired: () => void
}

export function FormBuilder({ formId, funnelId, funnelName, onSessionExpired }: FormBuilderProps) {
  const form = useResource(useCallback((signal: AbortSignal) => fetchForm(formId, signal), [formId]))
  const fields = useResource(useCallback((signal: AbortSignal) => fetchFields(funnelId, signal), [funnelId]))
  const [draft, setDraft] = useState<FormDefinition | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [saved, setSaved] = useState(false)
  useSessionGuard(form.error ?? fields.error ?? error, onSessionExpired)

  const record = form.data
  const fieldList = fields.data ?? []
  const editing = draft ?? record?.definition ?? undefined

  async function save(next: FormDefinition | null) {
    setBusy(true)
    setError(undefined)
    setSaved(false)
    try {
      const answer: FormRecord = await saveFormDefinition(formId, next)
      form.set(answer)
      setDraft(undefined)
      setSaved(true)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  if (record === undefined) {
    return <p className="empty">{form.error === undefined ? translate('common', 'loading') : apiErrorMessage(form.error)}</p>
  }

  if (editing === undefined) {
    return (
      <div className="form-builder">
        <p className="hint">
          {translate('formBuilder', 'noSite')}
        </p>
        <button type="button" className="primary" onClick={() => setDraft(starterDefinition(funnelName))}>
          {translate('formBuilder', 'build')}
        </button>
      </div>
    )
  }

  const update = (patch: Partial<FormDefinition>) => {
    setSaved(false)
    setDraft({ ...editing, ...patch })
  }
  const updateQuestion = (index: number, next: FormQuestion) =>
    update({ questions: editing.questions.map((question, at) => (at === index ? next : question)) })
  const move = (index: number, by: -1 | 1) => {
    const questions = [...editing.questions]
    const [question] = questions.splice(index, 1)
    questions.splice(index + by, 0, question!)
    update({ questions })
  }
  const remove = (index: number) => {
    const gone = editing.questions[index]!.id
    update({
      questions: editing.questions
        .filter((_, at) => at !== index)
        .map((question) => (question.showIf?.question === gone ? { ...question, showIf: null } : question)),
    })
  }
  const add = (kind: Kind) =>
    update({
      questions: [
        ...editing.questions,
        newQuestion(
          kind,
          editing.questions.map((question) => question.id),
          fieldList,
        ),
      ],
    })

  const embed = record.pageUrl === null ? undefined : `<script src="${record.pageUrl}/embed.js" async></script>`

  return (
    <div className="form-builder">
      {record.pageUrl !== null && (
        <div className="panel">
          <div className="field">
            <span className="field-label">{translate('formBuilder', 'pageAddress')}</span>
            <div className="copy-row">
              <a className="intake-url" href={record.pageUrl} target="_blank" rel="noreferrer">
                {record.pageUrl}
              </a>
              <CopyButton text={record.pageUrl} label={translate('formBuilder', 'copyAddress')} />
            </div>
          </div>
          {embed !== undefined && (
            <div className="field">
              <span className="field-label">{translate('formBuilder', 'embed')}</span>
              <div className="copy-row">
                <code className="intake-url">{embed}</code>
                <CopyButton text={embed} label={translate('formBuilder', 'copyEmbed')} />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="panel fields">
        <h3>{translate('formBuilder', 'page')}</h3>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'title')}</span>
          <input value={editing.title} maxLength={200} onChange={(event) => update({ title: event.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'intro')}</span>
          <textarea
            rows={2}
            value={editing.intro ?? ''}
            maxLength={2000}
            onChange={(event) => update({ intro: event.target.value === '' ? null : event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'button')}</span>
          <input
            value={editing.submitLabel ?? ''}
            maxLength={60}
            onChange={(event) => update({ submitLabel: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'afterSend')}</span>
          <textarea
            rows={2}
            value={editing.successMessage ?? ''}
            maxLength={2000}
            onChange={(event) => update({ successMessage: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'redirect')}</span>
          <input
            type="url"
            placeholder="https://www.example.com/thanks"
            value={editing.redirectUrl ?? ''}
            onChange={(event) => update({ redirectUrl: event.target.value === '' ? null : event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'colour')}</span>
          <input
            type="color"
            value={editing.accent ?? '#2f5bd3'}
            onChange={(event) => update({ accent: event.target.value })}
          />
        </label>
      </div>

      <ol className="question-list">
        {editing.questions.map((question, index) => (
          <li key={question.id} className="panel fields">
            <QuestionEditor
              question={question}
              earlier={editing.questions.slice(0, index)}
              fields={fieldList}
              onChange={(next) => updateQuestion(index, next)}
            />
            <div className="form-footer">
              <button
                type="button"
                disabled={index === 0}
                onClick={() => move(index, -1)}
                aria-label={translate('formBuilder', 'moveUp', { name: question.label })}
              >
                {translate('formBuilder', 'up')}
              </button>
              <button
                type="button"
                disabled={index === editing.questions.length - 1}
                onClick={() => move(index, 1)}
                aria-label={translate('formBuilder', 'moveDown', { name: question.label })}
              >
                {translate('formBuilder', 'down')}
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => remove(index)}
                aria-label={translate('formBuilder', 'removeNamed', { name: question.label })}
              >
                {translate('common', 'remove')}
              </button>
            </div>
          </li>
        ))}
      </ol>

      <div className="form-footer">
        <label className="field inline">
          <span className="field-label">{translate('formBuilder', 'addQuestion')}</span>
          <select
            value=""
            onChange={(event) => {
              if (event.target.value !== '') add(event.target.value as Kind)
            }}
          >
            <option value="">{translate('formBuilder', 'chooseKind')}</option>
            {(Object.keys(KIND_LABELS) as Kind[])
              .filter((kind) => kind !== 'field' || fieldList.length > 0)
              .map((kind) => (
                <option key={kind} value={kind}>
                  {translate('formBuilder', KIND_LABELS[kind])}
                </option>
              ))}
          </select>
        </label>
      </div>

      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {definitionErrorText(error, editing.questions)}
        </p>
      )}
      {saved && (
        <p className="notice notice-ok" role="status">
          {translate('formBuilder', 'saved')}
        </p>
      )}
      <div className="form-footer">
        <button
          type="button"
          className="primary"
          disabled={busy || editing.title.trim() === ''}
          onClick={() => void save(editing)}
        >
          {record.definition === null ? translate('formBuilder', 'publish') : translate('formBuilder', 'savePage')}
        </button>
        {draft !== undefined && (
          <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>
            {translate('formBuilder', 'discard')}
          </button>
        )}
        {record.definition !== null && (
          <button type="button" className="danger" disabled={busy} onClick={() => void save(null)}>
            {translate('formBuilder', 'stop')}
          </button>
        )}
      </div>
    </div>
  )
}

interface QuestionEditorProps {
  question: FormQuestion
  earlier: FormQuestion[]
  fields: FieldDefinition[]
  onChange: (next: FormQuestion) => void
}

function QuestionEditor({ question, earlier, fields, onChange }: QuestionEditorProps) {
  const conditions = earlier.filter((candidate) => conditionAnswers(candidate, fields).length > 0)
  const condition = question.showIf ?? null
  const conditionTarget =
    condition === null ? undefined : earlier.find((candidate) => candidate.id === condition.question)
  return (
    <>
      <h3>{translate('formBuilder', KIND_LABELS[question.kind])}</h3>
      <label className="field">
        <span className="field-label">{question.kind === 'consent' ? translate('formBuilder', 'wording') : translate('formBuilder', 'question')}</span>
        <input
          value={question.label}
          maxLength={500}
          onChange={(event) => onChange({ ...question, label: event.target.value })}
        />
      </label>
      {question.kind === 'contact' && (
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'fills')}</span>
          <select
            value={question.contact}
            onChange={(event) => onChange({ ...question, contact: event.target.value as 'name' | 'email' | 'phone' })}
          >
            {(Object.keys(CONTACT_LABELS) as (keyof typeof CONTACT_LABELS)[]).map((contact) => (
              <option key={contact} value={contact}>
                {translate('formBuilder', CONTACT_LABELS[contact])}
              </option>
            ))}
          </select>
        </label>
      )}
      {question.kind === 'field' && (
        <label className="field">
          <span className="field-label">{translate('formBuilder', 'fillsField')}</span>
          <select value={question.field} onChange={(event) => onChange({ ...question, field: event.target.value })}>
            {fields.map((field) => (
              <option key={field.key} value={field.key}>
                {field.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {question.kind === 'text' && (
        <label className="check">
          <input
            type="checkbox"
            checked={question.multiline === true}
            onChange={(event) => onChange({ ...question, multiline: event.target.checked })}
          />{' '}
          {translate('formBuilder', 'multiline')}
        </label>
      )}
      {question.kind === 'file' && (
        <>
          <label className="field">
            <span className="field-label">{translate('formBuilder', 'accepts')}</span>
            <select
              value={question.accept ?? 'documents'}
              onChange={(event) =>
                onChange({ ...question, accept: event.target.value as 'documents' | 'images' | 'any' })
              }
            >
              <option value="documents">{translate('formBuilder', 'documents')}</option>
              <option value="images">{translate('formBuilder', 'images')}</option>
              <option value="any">{translate('formBuilder', 'anyFile')}</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">{translate('formBuilder', 'maxFiles')}</span>
            <input
              type="number"
              min={1}
              max={5}
              value={question.maxFiles ?? 1}
              onChange={(event) => onChange({ ...question, maxFiles: Number(event.target.value) })}
            />
          </label>
        </>
      )}
      <label className="field">
        <span className="field-label">{translate('formBuilder', 'help')}</span>
        <input
          value={question.help ?? ''}
          maxLength={2000}
          onChange={(event) => onChange({ ...question, help: event.target.value === '' ? null : event.target.value })}
        />
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={question.required === true}
          onChange={(event) => onChange({ ...question, required: event.target.checked })}
        />{' '}
        {translate('formBuilder', 'required')}
      </label>
      {conditions.length > 0 && (
        <div className="field">
          <label className="field">
            <span className="field-label">{translate('formBuilder', 'showWhen')}</span>
            <select
              value={condition?.question ?? ''}
              onChange={(event) => {
                const target = conditions.find((candidate) => candidate.id === event.target.value)
                onChange({
                  ...question,
                  showIf:
                    target === undefined
                      ? null
                      : { question: target.id, answers: [conditionAnswers(target, fields)[0]!.value] },
                })
              }}
            >
              <option value="">{translate('formBuilder', 'always')}</option>
              {conditions.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </label>
          {condition !== null && conditionTarget !== undefined && (
            <fieldset className="choices">
              <legend className="field-label">{translate('formBuilder', 'answered')}</legend>
              {conditionAnswers(conditionTarget, fields).map((answer) => (
                <label key={answer.value} className="check">
                  <input
                    type="checkbox"
                    checked={condition.answers.includes(answer.value)}
                    onChange={(event) => {
                      const answers = event.target.checked
                        ? [...condition.answers, answer.value]
                        : condition.answers.filter((given) => given !== answer.value)
                      if (answers.length > 0) onChange({ ...question, showIf: { ...condition, answers } })
                    }}
                  />{' '}
                  {answer.label}
                </label>
              ))}
            </fieldset>
          )}
        </div>
      )}
    </>
  )
}
