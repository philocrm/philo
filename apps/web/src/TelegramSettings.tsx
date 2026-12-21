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
    <SettingsSection
      title="Telegram"
      description="Leads can chat with your business on Telegram. Philo replies from a bot you create; leads start a chat from a link on their lead page."
    >
      {current === undefined ? (
        settings.error === undefined ? (
          <p className="empty">Loading…</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <form className="panel settings-cards" aria-label="Telegram" onSubmit={handleSubmit}>
          <SettingsCard
            title="Bot"
            description="In Telegram, message @BotFather, send /newbot, and paste the token it gives you. The token stays on the server."
          >
            {current.connected ? (
              <p role="status">
                Connected as <strong>@{current.botUsername}</strong>.
              </p>
            ) : (
              <p className="hint">Not connected.</p>
            )}
            <label className="field">
              <span className="field-label">{current.connected ? 'Replace the token' : 'Bot token'}</span>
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
                {busy ? 'Checking…' : 'Connect'}
              </button>
              {current.connected && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void save(null)}>
                  Disconnect
                </button>
              )}
            </div>
          </SettingsCard>
        </form>
      )}
    </SettingsSection>
  )
}
