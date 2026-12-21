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

const KIND_LABELS: Record<Kind, string> = {
  contact: 'Contact detail',
  field: 'Funnel field',
  text: 'Free question',
  file: 'File upload',
  consent: 'Consent checkbox',
}

const CONTACT_LABELS = { name: 'Name', email: 'Email', phone: 'Phone' } as const

/** A form to start from: what intake needs, nothing more. */
export function starterDefinition(funnelName: string): FormDefinition {
  return {
    title: funnelName,
    intro: null,
    submitLabel: 'Send',
    successMessage: 'Thank you. We will be in touch.',
    redirectUrl: null,
    accent: null,
    questions: [
      {
        id: 'your_name',
        kind: 'contact',
        contact: 'name',
        label: 'Your name',
        required: false,
        help: null,
        showIf: null,
      },
      { id: 'your_email', kind: 'contact', contact: 'email', label: 'Email', required: true, help: null, showIf: null },
      {
        id: 'your_phone',
        kind: 'contact',
        contact: 'phone',
        label: 'Phone',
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
      return { ...common, id: questionId('phone', taken), kind, contact: 'phone', label: 'Phone' }
    case 'field': {
      const field = fields[0]!
      return { ...common, id: questionId(field.key, taken), kind, field: field.key, label: field.label }
    }
    case 'text':
      return { ...common, id: questionId('question', taken), kind, multiline: false, label: 'Your question' }
    case 'file':
      return {
        ...common,
        id: questionId('file', taken),
        kind,
        accept: 'documents',
        maxFiles: 1,
        label: 'Attach a file',
      }
    case 'consent':
      return { ...common, id: questionId('consent', taken), kind, label: 'You may contact me about this.' }
  }
}

/** The answers a question can be shown on, for an earlier yes/no or choice question. */
function conditionAnswers(question: FormQuestion, fields: FieldDefinition[]): { value: string; label: string }[] {
  if (question.kind === 'consent') return [{ value: 'yes', label: 'Ticked' }]
  if (question.kind !== 'field') return []
  const field = fields.find((candidate) => candidate.key === question.field)
  if (field === undefined) return []
  if (field.type === 'boolean') {
    return [
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'No' },
    ]
  }
  if (field.type === 'select' || field.type === 'multi_select') return field.options
  return []
}

const PATH_LABELS: Record<string, string> = {
  title: 'The form needs a title.',
  questions: 'The form must ask for an email or a phone, and at most 5 files in all.',
  redirectUrl: 'The thank-you address must start with https:// or http://.',
  accent: 'The colour must be written like #0f766e.',
}

/** The server's refusal, said about the part it names. */
export function definitionErrorText(error: unknown, questions: FormQuestion[]): string {
  if (!(error instanceof ApiError) || error.code !== 'invalid_definition') return apiErrorMessage(error)
  const key = typeof error.extra['key'] === 'string' ? error.extra['key'] : ''
  if (PATH_LABELS[key] !== undefined) return PATH_LABELS[key]
  const single = /^questions\.([a-z0-9_]+)$/.exec(key)
  if (single !== null)
    return 'When the form asks for only an email or only a phone, that question must be required and always shown.'
  const at = /^questions\[(\d+)\]\.(\w+)$/.exec(key)
  if (at !== null) {
    const question = questions[Number(at[1])]
    const name = question === undefined ? `Question ${Number(at[1]) + 1}` : `"${question.label}"`
    const part = {
      id: 'needs a different id',
      field: 'names a field this funnel no longer has',
      contact: 'repeats a contact detail already asked',
      showIf: 'has a condition that no longer fits',
    }[at[2]!]
    return `${name} ${part ?? 'is not valid'}.`
  }
  return 'The form could not be saved.'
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
    return <p className="empty">{form.error === undefined ? 'Loading…' : apiErrorMessage(form.error)}</p>
  }

  if (editing === undefined) {
    return (
      <div className="form-builder">
        <p className="hint">
          No website? Philo can serve this form as a page of its own, to link to or embed with one line.
        </p>
        <button type="button" className="primary" onClick={() => setDraft(starterDefinition(funnelName))}>
          Build a form page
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
            <span className="field-label">Page address</span>
            <div className="copy-row">
              <a className="intake-url" href={record.pageUrl} target="_blank" rel="noreferrer">
                {record.pageUrl}
              </a>
              <CopyButton text={record.pageUrl} label="Copy the page address" />
            </div>
          </div>
          {embed !== undefined && (
            <div className="field">
              <span className="field-label">Embed on a website</span>
              <div className="copy-row">
                <code className="intake-url">{embed}</code>
                <CopyButton text={embed} label="Copy the embed code" />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="panel fields">
        <h3>Page</h3>
        <label className="field">
          <span className="field-label">Title</span>
          <input value={editing.title} maxLength={200} onChange={(event) => update({ title: event.target.value })} />
        </label>
        <label className="field">
          <span className="field-label">Introduction (optional)</span>
          <textarea
            rows={2}
            value={editing.intro ?? ''}
            maxLength={2000}
            onChange={(event) => update({ intro: event.target.value === '' ? null : event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Button</span>
          <input
            value={editing.submitLabel ?? ''}
            maxLength={60}
            onChange={(event) => update({ submitLabel: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">After sending, show</span>
          <textarea
            rows={2}
            value={editing.successMessage ?? ''}
            maxLength={2000}
            onChange={(event) => update({ successMessage: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Or send the visitor to (optional)</span>
          <input
            type="url"
            placeholder="https://www.example.com/thanks"
            value={editing.redirectUrl ?? ''}
            onChange={(event) => update({ redirectUrl: event.target.value === '' ? null : event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Colour</span>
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
                aria-label={`Move "${question.label}" up`}
              >
                Up
              </button>
              <button
                type="button"
                disabled={index === editing.questions.length - 1}
                onClick={() => move(index, 1)}
                aria-label={`Move "${question.label}" down`}
              >
                Down
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => remove(index)}
                aria-label={`Remove "${question.label}"`}
              >
                Remove
              </button>
            </div>
          </li>
        ))}
      </ol>

      <div className="form-footer">
        <label className="field inline">
          <span className="field-label">Add a question</span>
          <select
            value=""
            onChange={(event) => {
              if (event.target.value !== '') add(event.target.value as Kind)
            }}
          >
            <option value="">Choose a kind…</option>
            {(Object.keys(KIND_LABELS) as Kind[])
              .filter((kind) => kind !== 'field' || fieldList.length > 0)
              .map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_LABELS[kind]}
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
          Saved. The page shows the change now.
        </p>
      )}
      <div className="form-footer">
        <button
          type="button"
          className="primary"
          disabled={busy || editing.title.trim() === ''}
          onClick={() => void save(editing)}
        >
          {record.definition === null ? 'Publish page' : 'Save page'}
        </button>
        {draft !== undefined && (
          <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>
            Discard changes
          </button>
        )}
        {record.definition !== null && (
          <button type="button" className="danger" disabled={busy} onClick={() => void save(null)}>
            Stop serving the page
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
      <h3>{KIND_LABELS[question.kind]}</h3>
      <label className="field">
        <span className="field-label">{question.kind === 'consent' ? 'Wording' : 'Question'}</span>
        <input
          value={question.label}
          maxLength={500}
          onChange={(event) => onChange({ ...question, label: event.target.value })}
        />
      </label>
      {question.kind === 'contact' && (
        <label className="field">
          <span className="field-label">Fills</span>
          <select
            value={question.contact}
            onChange={(event) => onChange({ ...question, contact: event.target.value as 'name' | 'email' | 'phone' })}
          >
            {(Object.keys(CONTACT_LABELS) as (keyof typeof CONTACT_LABELS)[]).map((contact) => (
              <option key={contact} value={contact}>
                {CONTACT_LABELS[contact]}
              </option>
            ))}
          </select>
        </label>
      )}
      {question.kind === 'field' && (
        <label className="field">
          <span className="field-label">Fills the field</span>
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
          Several lines
        </label>
      )}
      {question.kind === 'file' && (
        <>
          <label className="field">
            <span className="field-label">Accepts</span>
            <select
              value={question.accept ?? 'documents'}
              onChange={(event) =>
                onChange({ ...question, accept: event.target.value as 'documents' | 'images' | 'any' })
              }
            >
              <option value="documents">Documents and scans</option>
              <option value="images">Images</option>
              <option value="any">Any file</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">At most this many files</span>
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
        <span className="field-label">Help text (optional)</span>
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
        Required
      </label>
      {conditions.length > 0 && (
        <div className="field">
          <label className="field">
            <span className="field-label">Show only when</span>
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
              <option value="">Always shown</option>
              {conditions.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </label>
          {condition !== null && conditionTarget !== undefined && (
            <fieldset className="choices">
              <legend className="field-label">is answered</legend>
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
