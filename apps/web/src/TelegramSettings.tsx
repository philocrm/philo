import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  fetchTelegramSettings,
  updateTelegramSettings,
  type TelegramSettings as Settings,
} from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * The business's Telegram bot — ADR-0034, roadmap 13.2. A token from
 * @BotFather; Philo checks it with Telegram, then reads chats by polling, so
 * the server needs no public address.
 */
export function TelegramSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchTelegramSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  async function save(next: string | null) {
    setBusy(true)
    setError(undefined)
    try {
      settings.set(await updateTelegramSettings(next))
      setToken('')
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (token.trim() !== '') void save(token.trim())
  }

  const current: Settings | undefined = settings.data
  return (
    <SettingsSection title={translate('telegram', 'title')} description={translate('telegram', 'intro')}>
      {current === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <form className="panel settings-cards" aria-label={translate('telegram', 'title')} onSubmit={handleSubmit}>
          <SettingsCard title={translate('telegram', 'bot')} description={translate('telegram', 'botHint')}>
            {current.connected ? (
              <p role="status">
                {translate('telegram', 'connectedAs')} <strong>@{current.botUsername}</strong>.
              </p>
            ) : (
              <p className="hint">{translate('telegram', 'notConnected')}</p>
            )}
            <label className="field">
              <span className="field-label">
                {current.connected ? translate('telegram', 'replace') : translate('telegram', 'token')}
              </span>
              <input
                type="password"
                autoComplete="off"
                value={token}
                placeholder="123456789:AA…"
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
            {error !== undefined && (
              <p className="notice notice-error" role="alert">
                {apiErrorMessage(error)}
              </p>
            )}
            <div className="settings-actions">
              <button type="submit" disabled={busy || token.trim() === ''}>
                {busy ? translate('telegram', 'checking') : translate('telegram', 'connect')}
              </button>
              {current.connected && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void save(null)}>
                  {translate('telegram', 'disconnect')}
                </button>
              )}
            </div>
          </SettingsCard>
        </form>
      )}
    </SettingsSection>
  )
}
