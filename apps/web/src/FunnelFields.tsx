import { useCallback, useState, type FormEvent } from 'react'
import {
  createField,
  deleteField,
  fetchFields,
  fieldErrorMessage,
  fillFieldFromIntake,
  reorderFields,
  updateField,
  FIELD_KEY_PATTERN,
  FIELD_TYPES,
  MAX_FIELD_TEXT_LENGTH,
  MAX_OPTION_LENGTH,
  type FieldDefinition,
  type FieldType,
} from './api.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** How each type reads to a person. */
export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  text: 'Text',
  number: 'Number',
  date: 'Date',
  boolean: 'Yes / no',
  select: 'One choice',
  multi_select: 'Several choices',
}

function hasOptions(type: FieldType): boolean {
  return type === 'select' || type === 'multi_select'
}

/** A label made into a key: what most people would type for one. */
export function suggestKey(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
  return /^[a-z]/.test(slug) ? slug : slug === '' ? '' : `f_${slug}`.slice(0, 64)
}

/** One choice per line; the line is both the stored value and what is shown. */
function parseChoices(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function parseIntakeKeys(raw: string): string[] {
  return raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key !== '')
}

/**
 * A funnel's typed fields — ADR-0014. Admin configuration: what each lead in
 * the funnel can hold beyond its submitted answers, and which form answers
 * fill it. Philo ships none; every field here is the operator's.
 */
export function FunnelFields({ funnelId, onSessionExpired }: { funnelId: number; onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchFields(funnelId, signal), [funnelId])
  const fields = useResource(load)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<number | undefined>(undefined)
  useSessionGuard(fields.error ?? error, onSessionExpired)

  async function run(action: () => Promise<string | undefined>) {
    if (busy) return false
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
      fields.reload()
      return true
    } catch (caught) {
      setError(caught)
      return false
    } finally {
      setBusy(false)
    }
  }

  const list = fields.data ?? []

  function move(index: number, by: -1 | 1) {
    const order = list.map((field) => field.id)
    const [moved] = order.splice(index, 1)
    order.splice(index + by, 0, moved!)
    void run(async () => {
      await reorderFields(funnelId, order)
      return undefined
    })
  }

  return (
    <SettingsSection
      title="Fields"
      description="What a lead in this funnel can hold beyond its submitted answers, each with a type. A field can be filled from a website form answer; the answer itself is always kept as sent."
    >
      {(error ?? fields.error) !== undefined && (
        <p className="notice notice-error" role="alert">
          {fieldErrorMessage(error ?? fields.error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      {fields.data !== undefined && list.length === 0 && <p className="empty">This funnel has no fields yet.</p>}
      {list.length > 0 && (
        <ol className="fielddef-list">
          {list.map((field, index) => (
            <li key={field.id} className="panel">
              {editing === field.id ? (
                <FieldEditor
                  field={field}
                  busy={busy}
                  onCancel={() => setEditing(undefined)}
                  onSave={async (patch) => {
                    const saved = await run(async () => {
                      await updateField(funnelId, field.id, patch)
                      return `${patch.label ?? field.label} saved.`
                    })
                    if (saved) setEditing(undefined)
                  }}
                />
              ) : (
                <div className="fielddef-row">
                  <div>
                    <p className="fielddef-title">
                      <strong>{field.label}</strong> <span className="tag">{FIELD_TYPE_LABELS[field.type]}</span>
                    </p>
                    <p className="hint">
                      Key <code>{field.key}</code>
                      {hasOptions(field.type) && ` · ${field.options.map((option) => option.label).join(', ') || 'no choices'}`}
                      {field.intakeKeys.length > 0 && ` · filled from ${field.intakeKeys.join(', ')}`}
                      {field.aiExcluded && ' · not sent to AI'}
                    </p>
                  </div>
                  <div className="row-actions">
                    <button type="button" disabled={busy || index === 0} aria-label={`Move ${field.label} up`} onClick={() => move(index, -1)}>
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={busy || index === list.length - 1}
                      aria-label={`Move ${field.label} down`}
                      onClick={() => move(index, 1)}
                    >
                      ↓
                    </button>
                    <button type="button" disabled={busy} onClick={() => setEditing(field.id)}>
                      Edit
                    </button>
                    {field.intakeKeys.length > 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const result = await fillFieldFromIntake(funnelId, field.id)
                            return `Filled ${field.label} on ${result.filled} ${result.filled === 1 ? 'lead' : 'leads'}${
                              result.issues > 0 ? `; ${result.issues} had an answer that did not fit` : ''
                            }.`
                          })
                        }
                      >
                        Fill from form answers
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`Delete the ${field.label} field? Values already on leads are kept.`)) return
                        void run(async () => {
                          await deleteField(funnelId, field.id)
                          return `${field.label} deleted. Values already on leads are kept.`
                        })
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      <NewFieldForm
        busy={busy}
        existingKeys={list.map((field) => field.key)}
        onCreate={(field) =>
          run(async () => {
            await createField(funnelId, field)
            return `${field.label} added.`
          })
        }
      />
    </SettingsSection>
  )
}

function NewFieldForm({
  busy,
  existingKeys,
  onCreate,
}: {
  busy: boolean
  existingKeys: string[]
  onCreate: (field: { key: string; label: string; type: FieldType; options: string[]; intakeKeys: string[] }) => Promise<boolean>
}) {
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  const [keyTouched, setKeyTouched] = useState(false)
  const [type, setType] = useState<FieldType>('text')
  const [choices, setChoices] = useState('')
  const [intakeKeys, setIntakeKeys] = useState('')
  const effectiveKey = keyTouched ? key : suggestKey(label)
  const keyValid = FIELD_KEY_PATTERN.test(effectiveKey) && !existingKeys.includes(effectiveKey)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || label.trim() === '' || !keyValid) return
    const created = await onCreate({
      key: effectiveKey,
      label: label.trim(),
      type,
      options: hasOptions(type) ? parseChoices(choices) : [],
      intakeKeys: parseIntakeKeys(intakeKeys),
    })
    if (created) {
      setLabel('')
      setKey('')
      setKeyTouched(false)
      setChoices('')
      setIntakeKeys('')
    }
  }

  return (
    <form className="panel fields" aria-label="Add a field" onSubmit={handleSubmit}>
      <h3>Add a field</h3>
      <label className="field">
        <span className="field-label">Label</span>
        <input value={label} maxLength={MAX_FIELD_TEXT_LENGTH} onChange={(event) => setLabel(event.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">Key (cannot change later)</span>
        <input
          value={effectiveKey}
          maxLength={64}
          onChange={(event) => {
            setKeyTouched(true)
            setKey(event.target.value)
          }}
        />
      </label>
      <label className="field">
        <span className="field-label">Type (cannot change later)</span>
        <select value={type} onChange={(event) => setType(event.target.value as FieldType)}>
          {FIELD_TYPES.map((option) => (
            <option key={option} value={option}>
              {FIELD_TYPE_LABELS[option]}
            </option>
          ))}
        </select>
      </label>
      {hasOptions(type) && (
        <label className="field">
          <span className="field-label">Choices, one per line</span>
          <textarea rows={4} value={choices} onChange={(event) => setChoices(event.target.value)} />
        </label>
      )}
      <label className="field">
        <span className="field-label">Fill from form keys (comma-separated, optional)</span>
        <input value={intakeKeys} placeholder="years_experience" onChange={(event) => setIntakeKeys(event.target.value)} />
      </label>
      {effectiveKey !== '' && !keyValid && (
        <p className="hint" role="status">
          {existingKeys.includes(effectiveKey)
            ? 'This funnel already has a field with that key.'
            : 'A key starts with a lowercase letter and uses only lowercase letters, digits and underscores.'}
        </p>
      )}
      <div className="form-footer">
        <button type="submit" disabled={busy || label.trim() === '' || !keyValid}>
          Add field
        </button>
      </div>
    </form>
  )
}

function FieldEditor({
  field,
  busy,
  onSave,
  onCancel,
}: {
  field: FieldDefinition
  busy: boolean
  onSave: (patch: {
    label: string
    options?: { value: string; label: string }[]
    intakeKeys: string[]
    aiExcluded: boolean
  }) => Promise<void>
  onCancel: () => void
}) {
  const [label, setLabel] = useState(field.label)
  // An existing choice keeps its stored value whatever its label becomes, so
  // fixing a typo in a label leaves every lead's value fitting.
  const [existing, setExisting] = useState(field.options)
  const [added, setAdded] = useState('')
  const [intakeKeys, setIntakeKeys] = useState(field.intakeKeys.join(', '))
  const [aiExcluded, setAiExcluded] = useState(field.aiExcluded)

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const options = hasOptions(field.type)
      ? [
          ...existing.map((option) => ({ value: option.value, label: option.label.trim() || option.value })),
          ...parseChoices(added)
            .filter((line) => !existing.some((option) => option.value === line))
            .map((line) => ({ value: line, label: line })),
        ]
      : undefined
    void onSave({
      label: label.trim(),
      ...(options === undefined ? {} : { options }),
      intakeKeys: parseIntakeKeys(intakeKeys),
      aiExcluded,
    })
  }

  return (
    <form className="fields" aria-label={`Edit ${field.label}`} onSubmit={handleSubmit}>
      <p className="hint">
        Key <code>{field.key}</code> · {FIELD_TYPE_LABELS[field.type]}
      </p>
      <label className="field">
        <span className="field-label">Label</span>
        <input value={label} maxLength={MAX_FIELD_TEXT_LENGTH} onChange={(event) => setLabel(event.target.value)} />
      </label>
      {hasOptions(field.type) && (
        <>
          {existing.length > 0 && (
            <fieldset className="field">
              <legend className="field-label">Choices</legend>
              {existing.map((option, index) => (
                <div key={option.value} className="row-actions">
                  <input
                    aria-label={`Choice ${index + 1}`}
                    value={option.label}
                    maxLength={MAX_OPTION_LENGTH}
                    onChange={(event) =>
                      setExisting(existing.map((o) => (o.value === option.value ? { ...o, label: event.target.value } : o)))
                    }
                  />
                  <button
                    type="button"
                    className="link-button"
                    aria-label={`Remove choice ${option.label}`}
                    onClick={() => setExisting(existing.filter((o) => o.value !== option.value))}
                  >
                    Remove
                  </button>
                </div>
              ))}
              <span className="hint">Renaming a choice keeps it on the leads that have it. Removing one leaves those values to clear by hand.</span>
            </fieldset>
          )}
          <label className="field">
            <span className="field-label">New choices, one per line</span>
            <textarea rows={3} value={added} onChange={(event) => setAdded(event.target.value)} />
          </label>
        </>
      )}
      <label className="field">
        <span className="field-label">Fill from form keys (comma-separated, optional)</span>
        <input value={intakeKeys} onChange={(event) => setIntakeKeys(event.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={aiExcluded} onChange={(event) => setAiExcluded(event.target.checked)} /> Not sent to
        AI
      </label>
      <div className="form-footer">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" disabled={busy || label.trim() === ''}>
          Save field
        </button>
      </div>
    </form>
  )
}
