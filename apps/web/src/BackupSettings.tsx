import { translate } from './i18n/index.ts'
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
    <SettingsSection title={translate('backups', 'title')} description={translate('backups', 'intro')}>
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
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
          ? translate('backups', 'savedOn', { hour: hourLabel(saved.hour) })
          : translate('backups', 'savedOff'),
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
    <form
      className="panel settings-cards"
      aria-label={translate('backups', 'title')}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <SettingsCard title={translate('backups', 'where')} description={translate('backups', 'targetHint')}>
        {initial.target === null ? (
          <p className="notice">{translate('backups', 'noTarget')}</p>
        ) : (
          <p>
            <code>{initial.target}</code>
          </p>
        )}
        <p className="hint">
          {translate('backups', 'restoreBefore')} <code>philo import &lt;file&gt;</code>;{' '}
          <code>philo verify &lt;file&gt;</code> {translate('backups', 'restoreAfter')}
        </p>
      </SettingsCard>
      <SettingsCard title={translate('backups', 'schedule')} description={translate('backups', 'tz')}>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{translate('backups', 'daily')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('backups', 'at')}</span>
          <select value={hour} onChange={(event) => setHour(Number(event.target.value))}>
            {HOURS.map((one) => (
              <option key={one} value={one}>
                {hourLabel(one)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">{translate('backups', 'keep')}</span>
          <input type="number" min={1} max={90} value={keep} onChange={(event) => setKeep(event.target.value)} />
        </label>
        <p className="hint">{translate('backups', 'keepHint')}</p>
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
            {translate('common', 'save')}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={initial.running || initial.target === null}
            onClick={() => void backUpNow()}
          >
            {initial.running ? translate('backups', 'running') : translate('backups', 'now')}
          </button>
        </div>
      </SettingsCard>
      <SettingsCard title={translate('backups', 'held')}>
        {last !== null && (
          <p className={last.ok ? 'notice' : 'notice notice-error'} role="status">
            {last.ok
              ? translate('backups', 'last', { date: formatDateTime(last.at), size: formatBytes(last.size ?? 0) })
              : translate('backups', 'failed', {
                  date: formatDateTime(last.at),
                  error: last.error ?? translate('backups', 'unknownError'),
                })}
          </p>
        )}
        {initial.listError !== null && (
          <p className="notice notice-error" role="alert">
            {translate('backups', 'listFailed', { error: initial.listError })}
          </p>
        )}
        {initial.held.length === 0 ? (
          <p className="empty">{translate('backups', 'none')}</p>
        ) : (
          <ul className="backup-list" aria-label={translate('backups', 'held')}>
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
