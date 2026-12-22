import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  checklistErrorMessage,
  createChecklistItem,
  deleteChecklistItem,
  fetchChecklist,
  reorderChecklistItems,
  updateChecklistItem,
  FIELD_KEY_PATTERN,
  MAX_CHECKLIST_TEXT_LENGTH,
  type ChecklistItem,
} from './api.ts'
import { suggestKey } from './FunnelFields.tsx'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * A funnel's screening checklist — ADR-0014. Admin configuration: the
 * operator's own questions for sorting candidates. Philo ships none, and it is
 * a working aid, not a compliance record.
 */
export function FunnelChecklist({ funnelId, onSessionExpired }: { funnelId: number; onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchChecklist(funnelId, signal), [funnelId])
  const items = useResource(load)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<number | undefined>(undefined)
  useSessionGuard(items.error ?? error, onSessionExpired)

  async function run(action: () => Promise<string | undefined>) {
    if (busy) return false
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
      items.reload()
      return true
    } catch (caught) {
      setError(caught)
      return false
    } finally {
      setBusy(false)
    }
  }

  const list = items.data ?? []

  function move(index: number, by: -1 | 1) {
    const order = list.map((item) => item.id)
    const [moved] = order.splice(index, 1)
    order.splice(index + by, 0, moved!)
    void run(async () => {
      await reorderChecklistItems(funnelId, order)
      return undefined
    })
  }

  return (
    <SettingsSection
      title={translate('checklistSettings', 'title')}
      description={translate('checklistSettings', 'intro')}
    >
      {(error ?? items.error) !== undefined && (
        <p className="notice notice-error" role="alert">
          {checklistErrorMessage(error ?? items.error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      {items.data !== undefined && list.length === 0 && <p className="empty">{translate('checklistSettings', 'none')}</p>}
      {list.length > 0 && (
        <ol className="fielddef-list">
          {list.map((item, index) => (
            <li key={item.id} className="panel">
              {editing === item.id ? (
                <QuestionEditor
                  item={item}
                  busy={busy}
                  onCancel={() => setEditing(undefined)}
                  onSave={async (question) => {
                    const saved = await run(async () => {
                      await updateChecklistItem(funnelId, item.id, question)
                      return translate('checklistSettings', 'saved')
                    })
                    if (saved) setEditing(undefined)
                  }}
                />
              ) : (
                <div className="fielddef-row">
                  <div>
                    <p className="fielddef-title">
                      <strong>{item.question}</strong>
                    </p>
                    <p className="hint">
                      {translate('checklistSettings', 'key')} <code>{item.key}</code>
                    </p>
                  </div>
                  <div className="row-actions">
                    <button type="button" disabled={busy || index === 0} aria-label={translate('checklistSettings', 'moveUp', { name: item.question })} onClick={() => move(index, -1)}>
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={busy || index === list.length - 1}
                      aria-label={translate('checklistSettings', 'moveDown', { name: item.question })}
                      onClick={() => move(index, 1)}
                    >
                      ↓
                    </button>
                    <button type="button" disabled={busy} aria-label={translate('checklistSettings', 'editNamed', { name: item.question })} onClick={() => setEditing(item.id)}>
                      {translate('checklistSettings', 'edit')}
                    </button>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      aria-label={translate('checklistSettings', 'deleteNamed', { name: item.question })}
                      onClick={() => {
                        if (!window.confirm(translate('checklistSettings', 'confirmDelete', { name: item.question }))) return
                        void run(async () => {
                          await deleteChecklistItem(funnelId, item.id)
                          return translate('checklistSettings', 'deleted')
                        })
                      }}
                    >
                      {translate('checklistSettings', 'delete')}
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      <NewItemForm
        busy={busy}
        existingKeys={list.map((item) => item.key)}
        onCreate={(item) =>
          run(async () => {
            await createChecklistItem(funnelId, item)
            return translate('checklistSettings', 'added')
          })
        }
      />
    </SettingsSection>
  )
}

function NewItemForm({
  busy,
  existingKeys,
  onCreate,
}: {
  busy: boolean
  existingKeys: string[]
  onCreate: (item: { key: string; question: string }) => Promise<boolean>
}) {
  const [question, setQuestion] = useState('')
  const [key, setKey] = useState('')
  const [keyTouched, setKeyTouched] = useState(false)
  const effectiveKey = keyTouched ? key : suggestKey(question).slice(0, 40).replace(/_+$/, '')
  const keyValid = FIELD_KEY_PATTERN.test(effectiveKey) && !existingKeys.includes(effectiveKey)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || question.trim() === '' || !keyValid) return
    if (await onCreate({ key: effectiveKey, question: question.trim() })) {
      setQuestion('')
      setKey('')
      setKeyTouched(false)
    }
  }

  return (
    <form className="panel fields" aria-label={translate('checklistSettings', 'addTitle')} onSubmit={handleSubmit}>
      <h3>{translate('checklistSettings', 'addItem')}</h3>
      <label className="field">
        <span className="field-label">{translate('checklistSettings', 'question')}</span>
        <input
          value={question}
          maxLength={MAX_CHECKLIST_TEXT_LENGTH}
          placeholder={translate('checklistSettings', 'example')}
          onChange={(event) => setQuestion(event.target.value)}
        />
      </label>
      <label className="field">
        <span className="field-label">{translate('checklistSettings', 'keyFixed')}</span>
        <input
          value={effectiveKey}
          maxLength={64}
          onChange={(event) => {
            setKeyTouched(true)
            setKey(event.target.value)
          }}
        />
      </label>
      {effectiveKey !== '' && !keyValid && (
        <p className="hint" role="status">
          {existingKeys.includes(effectiveKey)
            ? translate('checklistSettings', 'dupKey')
            : translate('checklistSettings', 'badKey')}
        </p>
      )}
      <div className="form-footer">
        <button type="submit" disabled={busy || question.trim() === '' || !keyValid}>
          {translate('checklistSettings', 'add')}
        </button>
      </div>
    </form>
  )
}

function QuestionEditor({
  item,
  busy,
  onSave,
  onCancel,
}: {
  item: ChecklistItem
  busy: boolean
  onSave: (question: string) => Promise<void>
  onCancel: () => void
}) {
  const [question, setQuestion] = useState(item.question)
  return (
    <form
      className="fields"
      aria-label={translate('checklistSettings', 'editNamed', { name: item.question })}
      onSubmit={(event) => {
        event.preventDefault()
        void onSave(question.trim())
      }}
    >
      <p className="hint">
        {translate('checklistSettings', 'key')} <code>{item.key}</code>
      </p>
      <label className="field">
        <span className="field-label">{translate('checklistSettings', 'question')}</span>
        <input value={question} maxLength={MAX_CHECKLIST_TEXT_LENGTH} onChange={(event) => setQuestion(event.target.value)} />
      </label>
      <div className="form-footer">
        <button type="button" onClick={onCancel}>
          {translate('common', 'cancel')}
        </button>
        <button type="submit" disabled={busy || question.trim() === ''}>
          {translate('checklistSettings', 'save')}
        </button>
      </div>
    </form>
  )
}
