import { translate } from './i18n/index.ts'
import { useState, type FormEvent } from 'react'
import { MAX_FIELD_TEXT_LENGTH, type FieldDefinition, type FieldSuggestion, type FieldValue } from './api.ts'
import { aiRequestMessage } from './LeadBrief.tsx'
import { formatFieldValue, humanizeKey } from './format.ts'

/** What an input holds while it is edited: text for most types, a list of option values for several choices. */
export type Draft = string | string[]

/** A stored value as the definition stands now, or undefined when it does not fit (a removed option, say). */
export function fitting(field: FieldDefinition, value: unknown): FieldValue | undefined {
  const known = (raw: unknown) => typeof raw === 'string' && field.options.some((option) => option.value === raw)
  switch (field.type) {
    case 'text':
    case 'date':
      return typeof value === 'string' ? value : undefined
    case 'number':
      return typeof value === 'number' ? value : undefined
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    case 'select':
      return known(value) ? (value as string) : undefined
    case 'multi_select':
      return Array.isArray(value) && value.every(known) ? (value as string[]) : undefined
  }
}

export function toDraft(field: FieldDefinition, value: FieldValue | undefined): Draft {
  if (value === undefined) return field.type === 'multi_select' ? [] : ''
  if (field.type === 'boolean') return value === true ? 'yes' : 'no'
  if (Array.isArray(value)) return value
  return String(value)
}

/** The draft as the API takes it: null clears, undefined means it cannot be sent as it stands. */
export function fromDraft(field: FieldDefinition, draft: Draft): FieldValue | null | undefined {
  if (Array.isArray(draft)) return draft.length === 0 ? null : draft
  if (draft.trim() === '') return null
  switch (field.type) {
    case 'number': {
      // Typed as text: a number input reports half-typed text ("1e", "-") as
      // empty, which would read as clearing the value.
      const trimmed = draft.trim()
      if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return undefined
      const number = Number(trimmed)
      return Number.isFinite(number) ? number : undefined
    }
    case 'boolean':
      return draft === 'yes'
    default:
      return draft
  }
}

export function sameValue(a: FieldValue | null | undefined, b: FieldValue | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

export interface LeadFieldsPanelProps {
  /** The lead's funnel's definitions, in order; undefined while they load. */
  fields: FieldDefinition[] | undefined
  values: Record<string, unknown>
  issues: string[]
  busy: boolean
  onSave: (patch: Record<string, FieldValue | null>) => Promise<boolean>
  /** Offers "Suggest from messages" when set — ADR-0033, roadmap 12.3. */
  suggest?: (() => Promise<FieldSuggestion[]>) | undefined
}

/**
 * A lead's typed fields — ADR-0014. One input per definition; Save sends only
 * what changed. A value the funnel no longer defines, or one that no longer
 * fits its field, is shown as it was stored and can be cleared.
 */
export function LeadFieldsPanel({ fields, values, issues, busy, onSave, suggest }: LeadFieldsPanelProps) {
  // Only the inputs someone touched, so a live refresh of the lead does not
  // overwrite what is being typed in another.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [invalid, setInvalid] = useState<string | undefined>(undefined)
  const [suggestions, setSuggestions] = useState<FieldSuggestion[] | undefined>(undefined)
  const [suggesting, setSuggesting] = useState(false)
  const [suggestError, setSuggestError] = useState<unknown>(undefined)

  if (fields === undefined) return null
  const defined = new Map(fields.map((field) => [field.key, field]))
  const extras = Object.entries(values).filter(([key, value]) => {
    const field = defined.get(key)
    return field === undefined ? true : fitting(field, value) === undefined
  })
  if (fields.length === 0 && extras.length === 0) return null

  function draftOf(field: FieldDefinition): Draft {
    return drafts[field.key] ?? toDraft(field, fitting(field, values[field.key]))
  }

  function setDraft(key: string, draft: Draft) {
    setInvalid(undefined)
    setDrafts((current) => ({ ...current, [key]: draft }))
  }

  const patch: Record<string, FieldValue | null> = {}
  let unsendable: FieldDefinition | undefined
  for (const field of fields) {
    const draft = drafts[field.key]
    if (draft === undefined) continue
    const next = fromDraft(field, draft)
    if (next === undefined) {
      unsendable ??= field
      continue
    }
    if (!sameValue(next, fitting(field, values[field.key]))) patch[field.key] = next
  }
  const changed = Object.keys(patch).length > 0

  async function askForSuggestions() {
    if (suggest === undefined) return
    setSuggesting(true)
    setSuggestError(undefined)
    try {
      setSuggestions(await suggest())
    } catch (caught) {
      setSuggestError(caught)
    } finally {
      setSuggesting(false)
    }
  }

  /** Puts the value in its input; the person still saves. */
  function applySuggestion(suggestion: FieldSuggestion) {
    const field = defined.get(suggestion.field)
    if (field !== undefined) setDraft(field.key, toDraft(field, suggestion.value))
    setSuggestions((current) => current?.filter((entry) => entry !== suggestion))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (unsendable !== undefined) {
      setInvalid(translate('common', 'needsNumber', { label: unsendable.label }))
      return
    }
    if (!changed) return
    if (await onSave(patch)) setDrafts({})
  }

  return (
    <div className="panel">
      <h2>{translate('fields', 'title')}</h2>
      {suggest !== undefined && fields.length > 0 && (
        <div className="field-suggestions">
          <button type="button" className="secondary" disabled={suggesting || busy} onClick={() => void askForSuggestions()}>
            {suggesting ? translate('fields', 'reading') : translate('fields', 'suggest')}
          </button>
          {suggestError !== undefined && (
            <p className="notice notice-error" role="alert">
              {aiRequestMessage(suggestError)}
            </p>
          )}
          {suggestions !== undefined && suggestions.length === 0 && (
            <p className="hint" role="status">
              {translate('fields', 'nothing')}
            </p>
          )}
          {suggestions !== undefined && suggestions.length > 0 && (
            <ul className="suggestion-list" aria-label={translate('fields', 'aiSuggestions')}>
              {suggestions.map((suggestion) => (
                <li key={suggestion.field}>
                  <span>
                    <strong>{suggestion.label}</strong>: {formatFieldValue(suggestion.value)}{' '}
                    <span className="hint">{translate('fields', 'fromQuote', { quote: suggestion.quote })}</span>
                  </span>
                  <span className="row-actions">
                    <button type="button" onClick={() => applySuggestion(suggestion)}>
                      {translate('fields', 'use')}
                    </button>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setSuggestions((current) => current?.filter((entry) => entry !== suggestion))}
                    >
                      {translate('fields', 'dismiss')}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {fields.length > 0 && (
        <form className="fields fields-2" aria-label={translate('fields', 'title')} onSubmit={handleSubmit}>
          {fields.map((field) => (
            <FieldInput
              key={field.id}
              field={field}
              draft={draftOf(field)}
              stored={values[field.key]}
              issue={issues.includes(field.key)}
              onChange={(draft) => setDraft(field.key, draft)}
            />
          ))}
          {invalid !== undefined && (
            <p className="hint" role="alert">
              {invalid}
            </p>
          )}
          <div className="form-footer">
            <button type="submit" disabled={busy || (!changed && unsendable === undefined)}>
              {translate('fields', 'save')}
            </button>
          </div>
        </form>
      )}
      {extras.length > 0 && (
        <>
          <h3>{translate('fields', 'other')}</h3>
          <p className="hint">{translate('fields', 'otherHint')}</p>
          <dl className="pairs">
            {extras.map(([key, value]) => (
              <div key={key} className="pair">
                <dt>{defined.get(key)?.label ?? humanizeKey(key)}</dt>
                <dd className="pair-value">
                  <span>{formatFieldValue(value)}</span>
                  <button
                    type="button"
                    className="link-button"
                    disabled={busy}
                    aria-label={translate('fields', 'clearNamed', {
                      name: defined.get(key)?.label ?? humanizeKey(key),
                    })}
                    onClick={() => void onSave({ [key]: null })}
                  >
                    {translate('fields', 'clear')}
                  </button>
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  )
}

export interface FieldInputProps {
  field: FieldDefinition
  draft: Draft
  stored: unknown
  issue: boolean
  onChange: (draft: Draft) => void
}

export function FieldInput({ field, draft, stored, issue, onChange }: FieldInputProps) {
  const note = issue ? (
    <span className="hint field-issue">{translate('fields', 'noFit')}</span>
  ) : undefined

  if (field.type === 'multi_select') {
    const chosen = Array.isArray(draft) ? draft : []
    return (
      <fieldset className="field">
        <legend className="field-label">{field.label}</legend>
        {field.options.map((option) => (
          <label key={option.value} className="check">
            <input
              type="checkbox"
              checked={chosen.includes(option.value)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? field.options.map((o) => o.value).filter((value) => value === option.value || chosen.includes(value))
                    : chosen.filter((value) => value !== option.value),
                )
              }
            />
            {option.label}
          </label>
        ))}
        {note}
      </fieldset>
    )
  }

  const text = typeof draft === 'string' ? draft : ''
  let input
  if (field.type === 'select' || field.type === 'boolean') {
    const options = field.type === 'boolean' ? [
      { value: 'yes', label: translate('common', 'yes') },
      { value: 'no', label: translate('common', 'no') },
    ] : field.options
    input = (
      <select value={text} onChange={(event) => onChange(event.target.value)}>
        <option value="">—</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    )
  } else {
    input = (
      <input
        type={field.type === 'date' ? 'date' : 'text'}
        inputMode={field.type === 'number' ? 'decimal' : undefined}
        maxLength={field.type === 'text' ? MAX_FIELD_TEXT_LENGTH : undefined}
        value={text}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }
  return (
    <label className="field">
      <span className="field-label">{field.label}</span>
      {input}
      {stored !== undefined && fitting(field, stored) === undefined && (
        <span className="hint">{translate('fields', 'holdsStale', { value: formatFieldValue(stored) })}</span>
      )}
      {note}
    </label>
  )
}
