import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  apiKeyErrorMessage,
  createApiKey,
  fetchApiKeys,
  revokeApiKey,
  MAX_API_KEY_NAME_LENGTH,
  type ApiKeyRecord,
} from './api.ts'
import { formatDateTime } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export interface ApiKeysProps {
  onSessionExpired: () => void
}

export function ApiKeys({ onSessionExpired }: ApiKeysProps) {
  const load = useCallback((signal: AbortSignal) => fetchApiKeys(signal), [])
  const keys = useResource(load)
  useSessionGuard(keys.error, onSessionExpired)

  const [name, setName] = useState('')
  /** The secret, from the one response that carries it. Never refetched. */
  const [secret, setSecret] = useState<string | undefined>(undefined)
  /** Which key the Revoke button is waiting for a second click on. */
  const [confirming, setConfirming] = useState<number | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  useSessionGuard(error, onSessionExpired)

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  /**
   * Applies a mutation to the list without a round trip — but only when there is
   * a loaded list to apply it to. With none, `next` is not the list minus or
   * plus one row, it is the one row this screen happens to know about, and
   * showing that as the table would read as "these are your keys". The two ways
   * to get there: the load failed (setting it would also clear the error, so the
   * fabricated list arrives looking authoritative), or the load is still in
   * flight (and would land afterwards holding a list taken before this change).
   * `reload` covers both — it aborts any in-flight load and asks again.
   */
  function applyToList(next: ApiKeyRecord[]) {
    if (keys.data === undefined) keys.reload()
    else keys.set(next)
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (name.trim() === '') return
    void run(async () => {
      const created = await createApiKey(name.trim())
      setSecret(created.secret)
      setName('')
      applyToList([created.key, ...(keys.data ?? [])])
    })
  }

  function handleRevoke(key: ApiKeyRecord) {
    if (confirming !== key.id) {
      setConfirming(key.id)
      return
    }
    setConfirming(undefined)
    void run(async () => {
      await revokeApiKey(key.id)
      applyToList((keys.data ?? []).filter((row) => row.id !== key.id))
      // A revoked key's secret must not stay on screen implying it still works.
      setSecret(undefined)
    })
  }

  return (
    <SettingsSection
      title={translate('settings', 'api-keys')}
      description={
        <>
          {translate('apiKeys', 'introA')} <code>Authorization: Bearer philo_…</code>.{' '}
          {translate('apiKeys', 'introB')}
        </>
      }
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiKeyErrorMessage(error)}
        </p>
      )}

      {secret !== undefined && <NewSecret secret={secret} onDismiss={() => setSecret(undefined)} />}

      <form className="panel key-form" onSubmit={handleCreate}>
        <label className="field">
          <span className="field-label">{translate('apiKeys', 'purpose')}</span>
          <input
            value={name}
            maxLength={MAX_API_KEY_NAME_LENGTH}
            autoComplete="off"
            placeholder={translate('apiKeys', 'example')}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="settings-actions">
          <button type="submit" disabled={busy || name.trim() === ''}>
            {busy ? translate('apiKeys', 'working') : translate('apiKeys', 'create')}
          </button>
          <span className="hint">{translate('apiKeys', 'shownOnce')}</span>
        </div>
      </form>

      {keys.data === undefined ? (
        keys.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiKeyErrorMessage(keys.error)}
          </p>
        )
      ) : keys.data.length === 0 ? (
        <p className="empty">{translate('apiKeys', 'none')}</p>
      ) : (
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">{translate('apiKeys', 'name')}</th>
                <th scope="col">{translate('apiKeys', 'key')}</th>
                <th scope="col">{translate('apiKeys', 'created')}</th>
                <th scope="col">{translate('apiKeys', 'lastUsed')}</th>
                <th scope="col">{translate('apiKeys', 'action')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.data.map((key) => (
                <tr key={key.id}>
                  <td>{key.name}</td>
                  <td>
                    <code>{key.keyPrefix}…</code>
                  </td>
                  <td>{formatDateTime(key.createdAt)}</td>
                  <td>{key.lastUsedAt === null ? translate('apiKeys', 'never') : formatDateTime(key.lastUsedAt)}</td>
                  <td>
                    <button
                      type="button"
                      aria-label={
                        confirming === key.id ? translate('apiKeys', 'confirmNamed', { name: key.name }) : translate('apiKeys', 'revokeNamed', { name: key.name })
                      }
                      disabled={busy}
                      onClick={() => handleRevoke(key)}
                    >
                      {confirming === key.id ? translate('apiKeys', 'confirmRevoke') : translate('apiKeys', 'revoke')}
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

/**
 * The secret, the only time it exists anywhere but the caller's hands. Readonly
 * rather than plain text so it can be selected and copied on a phone, and
 * dismissable so it does not sit on a shared screen for the rest of the session.
 */
function NewSecret({ secret, onDismiss }: { secret: string; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false)

  function copy() {
    // Absent on http origins other than localhost, which is a deployment
    // DESIGN.md allows — so the box above stays the way that always works.
    void navigator.clipboard?.writeText(secret).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  }

  return (
    <div className="notice notice-ok new-key" role="status">
      <p>{translate('apiKeys', 'copyNow')}</p>
      <label className="field">
        <span className="field-label">{translate('apiKeys', 'newKey')}</span>
        <input
          className="new-key-secret"
          readOnly
          value={secret}
          onFocus={(event) => event.target.select()}
        />
      </label>
      <div className="settings-actions">
        <button type="button" onClick={copy}>
          {copied ? translate('apiKeys', 'copied') : translate('apiKeys', 'copy')}
        </button>
        <button type="button" onClick={onDismiss}>
          {translate('apiKeys', 'done')}
        </button>
      </div>
    </div>
  )
}
