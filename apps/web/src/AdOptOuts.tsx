import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import { addSuppression, deleteSuppression, fetchSuppressions, suppressionErrorMessage, type ConversionSuppression } from './api.ts'
import { formatDateTime } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export interface AdOptOutsProps {
  onSessionExpired: () => void
}

/**
 * The opt-out list — ADR-0023: people who asked not to be shared with ad
 * platforms. Stored as hashes, so the list can say what kind of entry each is
 * and who added it, never whose it is.
 */
export function AdOptOuts({ onSessionExpired }: AdOptOutsProps) {
  const load = useCallback((signal: AbortSignal) => fetchSuppressions(signal), [])
  const list = useResource(load)
  const [value, setValue] = useState('')
  const [confirming, setConfirming] = useState<number | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  useSessionGuard(list.error ?? error, onSessionExpired)

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      await action()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const entry = value.trim()
    if (entry === '') return
    void run(async () => {
      await addSuppression(entry.includes('@') ? { email: entry } : { phone: entry })
      setValue('')
      setStatus(translate('optOuts', 'added'))
      list.reload()
    })
  }

  function handleDelete(entry: ConversionSuppression) {
    if (confirming !== entry.id) {
      setConfirming(entry.id)
      return
    }
    setConfirming(undefined)
    void run(async () => {
      list.set(await deleteSuppression(entry.id))
    })
  }

  return (
    <SettingsSection
      title={translate('optOuts', 'title')}
      description={translate('optOuts', 'intro')}
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {suppressionErrorMessage(error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      <form className="panel" aria-label={translate('optOuts', 'addTitle')} onSubmit={handleAdd}>
        <div className="field-row field-row-end">
          <label className="field field-grow">
            <span className="field-label">{translate('optOuts', 'emailOrPhone')}</span>
            <input
              value={value}
              autoComplete="off"
              placeholder={translate('optOuts', 'example')}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
          <button type="submit" disabled={busy || value.trim() === ''}>
            {busy ? translate('optOuts', 'working') : translate('optOuts', 'add')}
          </button>
        </div>
      </form>

      {list.data === undefined ? (
        list.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {suppressionErrorMessage(list.error)}
          </p>
        )
      ) : list.data.length === 0 ? (
        <p className="empty">{translate('optOuts', 'none')}</p>
      ) : (
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">{translate('optOuts', 'kind')}</th>
                <th scope="col">{translate('optOuts', 'hash')}</th>
                <th scope="col">{translate('optOuts', 'addedCol')}</th>
                <th scope="col">{translate('optOuts', 'action')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.kind === 'email' ? translate('optOuts', 'email') : translate('optOuts', 'phone')}</td>
                  <td>
                    <code title={entry.hash}>{entry.hash.slice(0, 12)}…</code>
                  </td>
                  <td>
                    {formatDateTime(entry.createdAt)}
                    <p className="hint">{translate('optOuts', 'by', { who: entry.actor })}</p>
                  </td>
                  <td className="row-actions">
                    <button
                      type="button"
                      aria-label={confirming === entry.id ? translate('optOuts', 'confirmNamed', { id: entry.id }) : translate('optOuts', 'removeNamed', { id: entry.id })}
                      disabled={busy}
                      onClick={() => handleDelete(entry)}
                    >
                      {confirming === entry.id ? translate('optOuts', 'confirmRemove') : translate('common', 'remove')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingsSection>
  )
}
