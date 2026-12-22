import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useState } from 'react'
import { apiErrorMessage, fetchAuditLog, type AuditEntry } from './api.ts'
import { formatDateTime } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

const VERBS: Record<string, TranslationKey<'audit'>> = {
  POST: 'vPost',
  PUT: 'vPut',
  PATCH: 'vPatch',
  DELETE: 'vDelete',
  GET: 'vGet',
}

/** `PATCH /settings/backups` reads "Changed settings › backups". */
export function describeAction(action: string): string {
  if (action === 'GET /leads/export') return translate('audit', 'exported')
  const [method = '', route = ''] = action.split(' ')
  const place = route
    .split('/')
    .filter((part) => part !== '' && !part.startsWith(':'))
    .map((part) => part.replaceAll('-', ' '))
    .join(' › ')
  const verb = VERBS[method]
  return `${verb === undefined ? method : translate('audit', verb)} ${place}`.trim()
}

/**
 * Who changed the setup — ADR-0039, roadmap 18.4. Read-only; field names
 * only, since a setting's value can be a secret.
 */
export function AuditLog({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchAuditLog({}, signal), [])
  const first = useResource(load)
  useSessionGuard(first.error, onSessionExpired)
  const [older, setOlder] = useState<AuditEntry[]>([])
  const [more, setMore] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)

  const entries = [...(first.data ?? []), ...older]
  const loadOlder = async () => {
    const last = entries.at(-1)
    if (last === undefined) return
    try {
      const page = await fetchAuditLog({ before: last.id })
      setOlder((shown) => [...shown, ...page])
      if (page.length === 0) setMore(false)
    } catch (caught: unknown) {
      setError(apiErrorMessage(caught))
    }
  }

  return (
    <SettingsSection title={translate('audit', 'title')} description={translate('audit', 'intro')}>
      {first.data === undefined ? (
        first.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(first.error)}
          </p>
        )
      ) : entries.length === 0 ? (
        <p className="empty">{translate('audit', 'none')}</p>
      ) : (
        <div className="panel">
          <ul className="audit-log" aria-label={translate('audit', 'title')}>
            {entries.map((entry) => (
              <li key={entry.id}>
                <strong>{describeAction(entry.action)}</strong>
                {entry.target !== null && <> ({entry.target})</>}
                {entry.fields.length > 0 && <span className="hint"> · {entry.fields.join(', ')}</span>}
                <div className="hint">
                  {entry.userName} · {formatDateTime(entry.at)}
                  {entry.actor.startsWith('user:')
                    ? ''
                    : ` · ${translate('audit', entry.actor.startsWith('api_key:') ? 'viaKey' : 'viaApp')}`}
                </div>
              </li>
            ))}
          </ul>
          {error !== undefined && (
            <p className="notice notice-error" role="alert">
              {error}
            </p>
          )}
          {more && entries.length >= 100 && (
            <button type="button" className="secondary" onClick={() => void loadOlder()}>
              {translate('audit', 'older')}
            </button>
          )}
        </div>
      )}
    </SettingsSection>
  )
}
