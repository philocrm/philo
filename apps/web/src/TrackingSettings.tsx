import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  fetchTrackingSettings,
  trackingErrorMessage,
  updateTrackingSettings,
  type TrackingSettings as Settings,
} from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * Website activity — ADR-0037. One script on the business's site records page
 * views and joins them to a lead once the visitor sends a form or opens a
 * tracked email link. Off until an admin lists the sites.
 */
export function TrackingSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchTrackingSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  return (
    <SettingsSection title={translate('tracking', 'title')} description={translate('tracking', 'intro')}>
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <TrackingForm initial={settings.data} onSaved={settings.set} />
      )}
    </SettingsSection>
  )
}

function TrackingForm({ initial, onSaved }: { initial: Settings; onSaved: (settings: Settings) => void }) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [origins, setOrigins] = useState(initial.origins.join('\n'))
  const [days, setDays] = useState(String(initial.retentionDays))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const saved = await updateTrackingSettings({
        enabled,
        origins: origins
          .split(/\s+/)
          .map((line) => line.trim())
          .filter((line) => line !== ''),
        retentionDays: Number(days),
      })
      onSaved(saved)
      setOrigins(saved.origins.join('\n'))
      setStatus(saved.enabled ? translate('tracking', 'savedOn') : translate('tracking', 'savedOff'))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function copyTag() {
    try {
      await navigator.clipboard.writeText(initial.scriptTag)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <form
      className="panel settings-cards"
      aria-label={translate('tracking', 'title')}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <SettingsCard title={translate('tracking', 'script')} description={translate('tracking', 'scriptHint')}>
        <pre className="tracking-tag">
          <code>{initial.scriptTag}</code>
        </pre>
        <div className="settings-actions">
          <button type="button" className="secondary" onClick={() => void copyTag()}>
            {copied ? translate('tracking', 'copied') : translate('tracking', 'copy')}
          </button>
        </div>
        <p className="hint">
          {translate('tracking', 'consentA')} <code>data-consent=&quot;wait&quot;</code>{' '}
          {translate('tracking', 'consentB')} <code>philo(&apos;consent&apos;)</code>{' '}
          {translate('tracking', 'consentC')} <code>{'{{track_link "https://…"}}'}</code>{' '}
          {translate('tracking', 'consentD')}
        </p>
      </SettingsCard>
      <SettingsCard title={translate('tracking', 'tracking')} description={translate('tracking', 'sitesHint')}>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{translate('tracking', 'record')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('tracking', 'sites')}</span>
          <textarea
            rows={3}
            value={origins}
            placeholder="https://www.example.com"
            onChange={(event) => setOrigins(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('tracking', 'keepDays')}</span>
          <input type="number" min={1} max={365} value={days} onChange={(event) => setDays(event.target.value)} />
        </label>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {trackingErrorMessage(error)}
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
