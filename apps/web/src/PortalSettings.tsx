import { useCallback, useState, type FormEvent } from 'react'
import { ApiError } from '@philo/sdk'
import { apiErrorMessage, fetchPortalSettings, updatePortalSettings, type PortalSettings as Settings } from './api.ts'
import { translate } from './i18n/index.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * The lead portal — ADR-0041. A page each lead reaches from a link in
 * Philo's own messages, showing where they stand. Off until an admin turns it on.
 */
export function PortalSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchPortalSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  return (
    <SettingsSection title={translate('portal', 'title')} description={translate('portal', 'intro')}>
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <PortalForm initial={settings.data} onSaved={settings.set} />
      )}
    </SettingsSection>
  )
}

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'invalid_link_days') return translate('portal', 'badDays')
  return apiErrorMessage(error)
}

function PortalForm({ initial, onSaved }: { initial: Settings; onSaved: (settings: Settings) => void }) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [days, setDays] = useState(String(initial.linkDays))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const saved = await updatePortalSettings({ enabled, linkDays: Number(days) })
      onSaved(saved)
      setStatus(saved.enabled ? translate('portal', 'savedOn') : translate('portal', 'savedOff'))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="panel settings-cards"
      aria-label={translate('portal', 'title')}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <SettingsCard title={translate('portal', 'links')} description={translate('portal', 'linksHint')}>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{translate('portal', 'turnOn')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('portal', 'linkDays')}</span>
          <input type="number" min={1} max={365} value={days} onChange={(event) => setDays(event.target.value)} />
        </label>
        <p className="hint">
          {translate('portal', 'tagA')} <code>{'{{portal_link}}'}</code> {translate('portal', 'tagB')}
        </p>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {errorText(error)}
          </p>
        )}
        {status !== undefined && (
          <p className="notice" role="status">
            {status}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy}>
            {translate('common', 'save')}
          </button>
        </div>
      </SettingsCard>
    </form>
  )
}
