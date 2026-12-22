import { translate, type TranslationKey } from './i18n/index.ts'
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
export const FIELD_TYPE_LABELS: Record<FieldType, TranslationKey<'fieldsSettings'>> = {
  text: 'tText',
  number: 'tNumber',
  date: 'tDate',
  boolean: 'tBoolean',
  select: 'tSelect',
  multi_select: 'tMulti',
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
      title={translate('fieldsSettings', 'title')}
      description={translate('fieldsSettings', 'intro')}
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

      {fields.data !== undefined && list.length === 0 && <p className="empty">{translate('fieldsSettings', 'none')}</p>}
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
                      return translate('common', 'namedSaved', { name: patch.label ?? field.label })
                    })
                    if (saved) setEditing(undefined)
                  }}
                />
              ) : (
                <div className="fielddef-row">
                  <div>
                    <p className="fielddef-title">
                      <strong>{field.label}</strong> <span className="tag">{translate('fieldsSettings', FIELD_TYPE_LABELS[field.type])}</span>
                    </p>
                    <p className="hint">
                      {translate('fieldsSettings', 'key')} <code>{field.key}</code>
                      {hasOptions(field.type) && ` · ${field.options.map((option) => option.label).join(', ') || translate('fieldsSettings', 'noChoices')}`}
                      {field.intakeKeys.length > 0 && ` · ${translate('fieldsSettings', 'filledFrom', { keys: field.intakeKeys.join(', ') })}`}
                      {field.aiExcluded && ` · ${translate('fieldsSettings', 'notSentAi')}`}
                    </p>
                  </div>
                  <div className="row-actions">
                    <button type="button" disabled={busy || index === 0} aria-label={translate('fieldsSettings', 'moveUp', { name: field.label })} onClick={() => move(index, -1)}>
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={busy || index === list.length - 1}
                      aria-label={translate('fieldsSettings', 'moveDown', { name: field.label })}
                      onClick={() => move(index, 1)}
                    >
                      ↓
                    </button>
                    <button type="button" disabled={busy} onClick={() => setEditing(field.id)}>
                      {translate('fieldsSettings', 'edit')}
                    </button>
                    {field.intakeKeys.length > 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const result = await fillFieldFromIntake(funnelId, field.id)
                            const values = { name: field.label, count: result.filled, issues: result.issues }
                            return result.issues > 0
                              ? translate('fieldsSettings', 'filledIssues', values)
                              : translate('fieldsSettings', 'filled', values)
                          })
                        }
                      >
                        {translate('fieldsSettings', 'fillFrom')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(translate('fieldsSettings', 'confirmDelete', { name: field.label }))) return
                        void run(async () => {
                          await deleteField(funnelId, field.id)
                          return translate('fieldsSettings', 'deleted', { name: field.label })
                        })
                      }}
                    >
                      {translate('fieldsSettings', 'delete')}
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
            return translate('common', 'namedAdded', { name: field.label })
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
    <form className="panel fields" aria-label={translate('fieldsSettings', 'addTitle')} onSubmit={handleSubmit}>
      <h3>{translate('fieldsSettings', 'addTitle')}</h3>
      <label className="field">
        <span className="field-label">{translate('fieldsSettings', 'label')}</span>
        <input value={label} maxLength={MAX_FIELD_TEXT_LENGTH} onChange={(event) => setLabel(event.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">{translate('fieldsSettings', 'keyFixed')}</span>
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
        <span className="field-label">{translate('fieldsSettings', 'typeFixed')}</span>
        <select value={type} onChange={(event) => setType(event.target.value as FieldType)}>
          {FIELD_TYPES.map((option) => (
            <option key={option} value={option}>
              {translate('fieldsSettings', FIELD_TYPE_LABELS[option])}
            </option>
          ))}
        </select>
      </label>
      {hasOptions(type) && (
        <label className="field">
          <span className="field-label">{translate('fieldsSettings', 'choicesLines')}</span>
          <textarea rows={4} value={choices} onChange={(event) => setChoices(event.target.value)} />
        </label>
      )}
      <label className="field">
        <span className="field-label">{translate('fieldsSettings', 'fillKeys')}</span>
        <input value={intakeKeys} placeholder="years_experience" onChange={(event) => setIntakeKeys(event.target.value)} />
      </label>
      {effectiveKey !== '' && !keyValid && (
        <p className="hint" role="status">
          {existingKeys.includes(effectiveKey)
            ? translate('fieldsSettings', 'dupKey')
            : translate('fieldsSettings', 'badKey')}
        </p>
      )}
      <div className="form-footer">
        <button type="submit" disabled={busy || label.trim() === '' || !keyValid}>
          {translate('fieldsSettings', 'add')}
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
    <form className="fields" aria-label={translate('fieldsSettings', 'editNamed', { name: field.label })} onSubmit={handleSubmit}>
      <p className="hint">
        {translate('fieldsSettings', 'key')} <code>{field.key}</code> ·{' '}
        {translate('fieldsSettings', FIELD_TYPE_LABELS[field.type])}
      </p>
      <label className="field">
        <span className="field-label">{translate('fieldsSettings', 'label')}</span>
        <input value={label} maxLength={MAX_FIELD_TEXT_LENGTH} onChange={(event) => setLabel(event.target.value)} />
      </label>
      {hasOptions(field.type) && (
        <>
          {existing.length > 0 && (
            <fieldset className="field">
              <legend className="field-label">{translate('fieldsSettings', 'choices')}</legend>
              {existing.map((option, index) => (
                <div key={option.value} className="row-actions">
                  <input
                    aria-label={translate('fieldsSettings', 'choiceN', { n: index + 1 })}
                    value={option.label}
                    maxLength={MAX_OPTION_LENGTH}
                    onChange={(event) =>
                      setExisting(existing.map((o) => (o.value === option.value ? { ...o, label: event.target.value } : o)))
                    }
                  />
                  <button
                    type="button"
                    className="link-button"
                    aria-label={translate('fieldsSettings', 'removeChoice', { name: option.label })}
                    onClick={() => setExisting(existing.filter((o) => o.value !== option.value))}
                  >
                    {translate('common', 'remove')}
                  </button>
                </div>
              ))}
              <span className="hint">{translate('fieldsSettings', 'renameHint')}</span>
            </fieldset>
          )}
          <label className="field">
            <span className="field-label">{translate('fieldsSettings', 'newChoices')}</span>
            <textarea rows={3} value={added} onChange={(event) => setAdded(event.target.value)} />
          </label>
        </>
      )}
      <label className="field">
        <span className="field-label">{translate('fieldsSettings', 'fillKeys')}</span>
        <input value={intakeKeys} onChange={(event) => setIntakeKeys(event.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={aiExcluded} onChange={(event) => setAiExcluded(event.target.checked)} /> {translate('fieldsSettings', 'notAi')}
      </label>
      <div className="form-footer">
        <button type="button" onClick={onCancel}>
          {translate('common', 'cancel')}
        </button>
        <button type="submit" disabled={busy || label.trim() === ''}>
          {translate('fieldsSettings', 'save')}
        </button>
      </div>
    </form>
  )
}
