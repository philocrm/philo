import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  backupErrorMessage,
  fetchBackupSettings,
  runBackupNow,
  updateBackupSettings,
  type BackupSettings as Settings,
} from './api.ts'
import { formatBytes, formatDateTime } from './format.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** How often the page looks again while a backup runs. */
const FOLLOW_MS = 2_000

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

/**
 * Backups — ADR-0039. The server's operator decides where they go; an admin
 * decides when and how many. Each one is the whole instance in one file,
 * restored with `philo import` into a fresh instance.
 */
export function BackupSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchBackupSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  return (
    <SettingsSection
      title="Backups"
      description="A backup is everything on this server in one file: leads, messages, files, settings and sign-in keys. Taken while Philo keeps running."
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
        <BackupForm initial={settings.data} onChanged={settings.set} />
      )}
    </SettingsSection>
  )
}

function BackupForm({ initial, onChanged }: { initial: Settings; onChanged: (settings: Settings) => void }) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [hour, setHour] = useState(initial.hour)
  const [keep, setKeep] = useState(String(initial.keep))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  // While a backup runs, look again until it is done.
  useEffect(() => {
    if (!initial.running) return
    const timer = setTimeout(() => {
      fetchBackupSettings()
        .then(onChanged)
        .catch(() => {})
    }, FOLLOW_MS)
    return () => clearTimeout(timer)
  }, [initial, onChanged])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const saved = await updateBackupSettings({ enabled, hour, keep: Number(keep) })
      onChanged(saved)
      setStatus(
        saved.enabled
          ? `Saved. A backup runs every day at ${hourLabel(saved.hour)}.`
          : 'Saved. Scheduled backups are off.',
      )
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function backUpNow() {
    setError(undefined)
    setStatus(undefined)
    try {
      onChanged(await runBackupNow())
    } catch (caught) {
      setError(caught)
    }
  }

  const { last } = initial
  return (
    <form className="panel settings-cards" aria-label="Backups" onSubmit={(event) => void handleSubmit(event)}>
      <SettingsCard title="Where backups go" description="Set by whoever runs this server, not here.">
        {initial.target === null ? (
          <p className="notice">
            This server has nowhere to put backups. Whoever runs it sets PHILO_BACKUP_DIR or PHILO_BACKUP_TARGET.
          </p>
        ) : (
          <p>
            <code>{initial.target}</code>
          </p>
        )}
        <p className="hint">
          Keep a copy away from this server too. To restore, start a fresh Philo and run{' '}
          <code>philo import &lt;file&gt;</code>; <code>philo verify &lt;file&gt;</code> checks a copy first.
        </p>
      </SettingsCard>
      <SettingsCard title="Schedule" description="Times are in the business's time zone.">
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>Back up every day</span>
        </label>
        <label className="field">
          <span className="field-label">At</span>
          <select value={hour} onChange={(event) => setHour(Number(event.target.value))}>
            {HOURS.map((one) => (
              <option key={one} value={one}>
                {hourLabel(one)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Backups to keep</span>
          <input type="number" min={1} max={90} value={keep} onChange={(event) => setKeep(event.target.value)} />
        </label>
        <p className="hint">
          A deleted lead stays in older backups until they are removed, so the number you keep is how long that takes.
        </p>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {backupErrorMessage(error)}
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
          <button
            type="button"
            className="secondary"
            disabled={initial.running || initial.target === null}
            onClick={() => void backUpNow()}
          >
            {initial.running ? 'Backing up…' : 'Back up now'}
          </button>
        </div>
      </SettingsCard>
      <SettingsCard title="Backups held">
        {last !== null && (
          <p className={last.ok ? 'notice' : 'notice notice-error'} role="status">
            {last.ok
              ? `Last backup ${formatDateTime(last.at)}: ${formatBytes(last.size ?? 0)}, checked.`
              : `The last backup, ${formatDateTime(last.at)}, failed: ${last.error ?? 'unknown error'}`}
          </p>
        )}
        {initial.listError !== null && (
          <p className="notice notice-error" role="alert">
            Couldn&apos;t list the backups: {initial.listError}
          </p>
        )}
        {initial.held.length === 0 ? (
          <p className="empty">No backups yet.</p>
        ) : (
          <ul className="backup-list" aria-label="Backups held">
            {initial.held.map((entry) => (
              <li key={entry.name}>
                <code>{entry.name}</code> · {formatBytes(entry.size)} · {formatDateTime(entry.at)}
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>
    </form>
  )
}
