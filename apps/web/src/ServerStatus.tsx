import { useCallback } from 'react'
import { apiErrorMessage, fetchServerStatus, type ServerStatus as Status } from './api.ts'
import { formatDateTime } from './format.ts'
import { Link } from './router.tsx'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** Job names as people say them. */
const JOB_NAMES: Record<string, string> = {
  backups: 'Backups',
  'blob store: move out of the database': 'Moving files out of the database',
  'blob store: orphan sweep': 'File cleanup',
  'chats: prune': 'Old website chats',
  'email: unsent sweep': 'Unsent email',
  'follow-up digest: sweep': 'Daily digest',
  'message sweep': 'Queued messages',
  'sequences: sweep': 'Follow-up sequences',
  'smtp receiver: queue purge': 'Unmatched incoming mail',
  'stage rules: sweep': 'Stage rules',
  'tracking: prune visits': 'Old website visits',
}

function jobName(label: string): string {
  return JOB_NAMES[label] ?? label.replaceAll('-', ' ').replace(/^./, (first) => first.toUpperCase())
}

/**
 * How this server is doing — ADR-0039, roadmap 18.2. Read-only: what runs,
 * on what, and whether anything needs the operator.
 */
export function ServerStatus({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchServerStatus(signal), [])
  const status = useResource(load)
  useSessionGuard(status.error, onSessionExpired)

  return (
    <SettingsSection title="Server status" description="What this server runs, and whether anything needs attention.">
      {status.data === undefined ? (
        status.error === undefined ? (
          <p className="empty">Loading…</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(status.error)}
          </p>
        )
      ) : (
        <StatusCards status={status.data} />
      )}
    </SettingsSection>
  )
}

function StatusCards({ status }: { status: Status }) {
  const { update, backups, migrations } = status
  return (
    <div className="panel settings-cards">
      <SettingsCard title="Version">
        <p>
          Philo {status.version}
          {update.available && update.latest !== null && <> · Version {update.latest} is out.</>}
          {update.checked && !update.available && <> · Up to date.</>}
        </p>
        {update.available && (
          <p className="notice" role="status">
            A newer version is out. Take a backup, then update the server as its release notes say.
          </p>
        )}
        {!update.checked && <p className="hint">The update check is off or hasn&apos;t run yet.</p>}
      </SettingsCard>
      <SettingsCard title="Storage">
        <dl className="status-list">
          <dt>Database</dt>
          <dd>{status.database === 'postgres' ? 'Postgres' : 'SQLite'}</dd>
          <dt>Files</dt>
          <dd>{status.files === 's3' ? 'S3 bucket' : 'On disk'}</dd>
          <dt>Database updates applied</dt>
          <dd>
            {migrations.applied} of {migrations.known}
          </dd>
        </dl>
      </SettingsCard>
      <SettingsCard title="Backups">
        {backups.target === null ? (
          <p className="notice">No backup location is set up on this server.</p>
        ) : backups.last === null ? (
          <p className="notice">No backup yet.</p>
        ) : backups.last.ok ? (
          <p>Last backup {formatDateTime(backups.last.at)}.</p>
        ) : (
          <p className="notice notice-error" role="alert">
            The last backup, {formatDateTime(backups.last.at)}, failed: {backups.last.error ?? 'unknown error'}
          </p>
        )}
        <p>
          <Link to="/settings/backups">Backup settings</Link>
        </p>
      </SettingsCard>
      <SettingsCard title="Background jobs" description="When each last ran.">
        {status.jobs.length === 0 ? (
          <p className="empty">None has run yet.</p>
        ) : (
          <ul className="status-jobs" aria-label="Background jobs">
            {status.jobs.map((job) => (
              <li key={job.label}>
                {jobName(job.label)} · {formatDateTime(job.at)}
                {job.failed > 0 && <span className="notice-error"> · failed last time</span>}
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>
    </div>
  )
}
