import { translate } from './i18n/index.ts'
import { useCallback } from 'react'
import { apiErrorMessage, fetchServerStatus, type ServerStatus as Status } from './api.ts'
import { formatDateTime } from './format.ts'
import { Link } from './router.tsx'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** Job names as people say them. */
const JOB_NAMES: Record<string, string> = {
  backups: translate('status', 'backups'),
  'blob store: move out of the database': translate('status', 'moveFiles'),
  'blob store: orphan sweep': translate('status', 'fileCleanup'),
  'chats: prune': translate('status', 'oldChats'),
  'email: unsent sweep': translate('status', 'unsent'),
  'follow-up digest: sweep': translate('status', 'digest'),
  'message sweep': translate('status', 'queued'),
  'sequences: sweep': translate('status', 'sequences'),
  'smtp receiver: queue purge': translate('status', 'unmatched'),
  'stage rules: sweep': translate('status', 'stageRules'),
  'tracking: prune visits': translate('status', 'oldVisits'),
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
    <SettingsSection title={translate('status', 'title')} description={translate('status', 'intro')}>
      {status.data === undefined ? (
        status.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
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
      <SettingsCard title={translate('status', 'version')}>
        <p>
          Philo {status.version}
          {update.available && update.latest !== null && <> · Version {update.latest} is out.</>}
          {update.checked && !update.available && <> · Up to date.</>}
        </p>
        {update.available && (
          <p className="notice" role="status">
            {translate('status', 'newer')}
          </p>
        )}
        {!update.checked && <p className="hint">{translate('status', 'noCheck')}</p>}
      </SettingsCard>
      <SettingsCard title={translate('status', 'storage')}>
        <dl className="status-list">
          <dt>{translate('status', 'database')}</dt>
          <dd>{status.database === 'postgres' ? 'Postgres' : 'SQLite'}</dd>
          <dt>{translate('status', 'files')}</dt>
          <dd>{status.files === 's3' ? translate('status', 's3') : translate('status', 'onDisk')}</dd>
          <dt>{translate('status', 'migrations')}</dt>
          <dd>{translate('status', 'ofKnown', { applied: migrations.applied, known: migrations.known })}</dd>
        </dl>
      </SettingsCard>
      <SettingsCard title={translate('status', 'backups')}>
        {backups.target === null ? (
          <p className="notice">{translate('status', 'noTarget')}</p>
        ) : backups.last === null ? (
          <p className="notice">{translate('status', 'noBackup')}</p>
        ) : backups.last.ok ? (
          <p>{translate('status', 'lastBackup', { when: formatDateTime(backups.last.at) })}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {translate('status', 'lastFailed', {
              when: formatDateTime(backups.last.at),
              error: backups.last.error ?? translate('status', 'unknownError'),
            })}
          </p>
        )}
        <p>
          <Link to="/settings/backups">{translate('status', 'backupSettings')}</Link>
        </p>
      </SettingsCard>
      <SettingsCard title={translate('status', 'jobs')} description={translate('status', 'jobsHint')}>
        {status.jobs.length === 0 ? (
          <p className="empty">{translate('status', 'noneRan')}</p>
        ) : (
          <ul className="status-jobs" aria-label={translate('status', 'jobs')}>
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
