import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import { apiErrorMessage, fetchGatewaySettings, updateGatewaySettings } from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * The message gateway — ADR-0034, roadmap 13.3: a bridge to any gateway the
 * business runs (an SMS modem, its own bot). Philo posts each outgoing message
 * to the gateway's URL, signed; the gateway posts inbound ones to Philo's.
 */
export function GatewaySettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchGatewaySettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)
  const [url, setUrl] = useState('')
  const [secret, setSecret] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  async function save(next: string | null, rotateSecret = false) {
    setBusy(true)
    setError(undefined)
    try {
      const answer = await updateGatewaySettings(next, rotateSecret ? { rotateSecret } : {})
      settings.set(answer.gateway)
      setSecret(answer.secret)
      setUrl('')
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (url.trim() !== '') void save(url.trim())
  }

  const current = settings.data
  return (
    <SettingsSection title={translate('gateway', 'title')} description={translate('gateway', 'intro')}>
      {current === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <form className="panel settings-cards" aria-label={translate('gateway', 'title')} onSubmit={handleSubmit}>
          <SettingsCard title={translate('gateway', 'gatewayCard')} description={translate('gateway', 'gatewayHint')}>
            {current.connected ? (
              <dl className="gateway-urls">
                <dt>{translate('gateway', 'sendsTo')}</dt>
                <dd>
                  <code>{current.url}</code>
                </dd>
                <dt>{translate('gateway', 'receivesAt')}</dt>
                <dd>
                  <code>{current.inboundUrl}</code>
                </dd>
              </dl>
            ) : (
              <p className="hint">{translate('gateway', 'notConnected')}</p>
            )}
            {secret !== undefined && (
              <p className="notice notice-warn" role="status">
                {translate('gateway', 'secret')} <code>{secret}</code>. {translate('gateway', 'putNow')}
              </p>
            )}
            <label className="field">
              <span className="field-label">
                {current.connected ? translate('gateway', 'move') : translate('gateway', 'address')}
              </span>
              <input
                type="url"
                value={url}
                placeholder="https://gateway.example.com/philo"
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            {error !== undefined && (
              <p className="notice notice-error" role="alert">
                {apiErrorMessage(error)}
              </p>
            )}
            <div className="settings-actions">
              <button type="submit" disabled={busy || url.trim() === ''}>
                {current.connected ? translate('common', 'save') : translate('gateway', 'connect')}
              </button>
              {current.connected && current.url !== null && (
                <>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void save(current.url, true)}
                  >
                    {translate('gateway', 'newSecret')}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => void save(null)}>
                    {translate('gateway', 'disconnect')}
                  </button>
                </>
              )}
            </div>
          </SettingsCard>
        </form>
      )}
    </SettingsSection>
  )
}
