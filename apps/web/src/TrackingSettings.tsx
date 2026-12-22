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
    <SettingsSection
      title="Website tracking"
      description="See which pages a lead viewed on your website, before and after they got in touch. Visits stay on this server. Browsers that ask not to be tracked are not."
    >
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">Loading…</p>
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
      setStatus(saved.enabled ? 'Saved. Page views from these sites are recorded.' : 'Saved. Tracking is off.')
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
    <form className="panel settings-cards" aria-label="Website tracking" onSubmit={(event) => void handleSubmit(event)}>
      <SettingsCard
        title="Script"
        description="Paste this on every page of your site, before </body>. It also fills ad and source details into forms that post to Philo, even with tracking off."
      >
        <pre className="tracking-tag">
          <code>{initial.scriptTag}</code>
        </pre>
        <div className="settings-actions">
          <button type="button" className="secondary" onClick={() => void copyTag()}>
            {copied ? 'Copied' : 'Copy the script tag'}
          </button>
        </div>
        <p className="hint">
          If your site asks visitors for consent first, add data-consent=&quot;wait&quot; to the tag and call
          philo(&apos;consent&apos;) once they agree. In a stage email or follow-up step, {'{{track_link "https://…"}}'}{' '}
          makes a link that joins the visit to the lead.
        </p>
      </SettingsCard>
      <SettingsCard title="Tracking" description="Philo records page views only from the sites listed here.">
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>Record page views</span>
        </label>
        <label className="field">
          <span className="field-label">Your sites, one per line</span>
          <textarea
            rows={3}
            value={origins}
            placeholder="https://www.example.com"
            onChange={(event) => setOrigins(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Keep visits by people who never became leads for (days)</span>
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
            Save
          </button>
        </div>
      </SettingsCard>
    </form>
  )
}
