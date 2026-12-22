import { useCallback, useState } from 'react'
import { apiErrorMessage, fetchPortalLink, issuePortalLink, revokePortalLink } from './api.ts'
import { formatDateTime } from './format.ts'
import { translate } from './i18n/index.ts'
import { useResource } from './useResource.ts'

/**
 * The lead's portal link — ADR-0041: copy it, or void it and issue another
 * when the old one was lost or forwarded. Hidden while the portal is off.
 */
export function LeadPortalPanel({ leadId }: { leadId: number }) {
  const state = useResource(useCallback((signal: AbortSignal) => fetchPortalLink(leadId, signal), [leadId]))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [copied, setCopied] = useState(false)

  if (state.data === undefined || !state.data.enabled) return null
  const { link } = state.data

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(undefined)
    setCopied(false)
    try {
      await action()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function handleCopy(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="panel lead-portal">
      <h2>{translate('portal', 'leadTitle')}</h2>
      {link === null ? (
        <p className="hint">{translate('portal', 'noLink')}</p>
      ) : (
        <p className="hint">
          {translate('portal', 'liveUntil', { when: formatDateTime(link.expiresAt) })}{' '}
          {link.lastUsedAt === null
            ? translate('portal', 'notOpened')
            : translate('portal', 'lastOpened', { when: formatDateTime(link.lastUsedAt) })}
        </p>
      )}
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
      <div className="settings-actions">
        {link !== null && (
          <button type="button" className="secondary" onClick={() => void handleCopy(link.url)}>
            {copied ? translate('portal', 'copied') : translate('portal', 'copy')}
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              if (link !== null && !globalThis.confirm(translate('portal', 'replaceConfirm'))) return
              state.set(await issuePortalLink(leadId))
            })
          }
        >
          {link === null ? translate('portal', 'issue') : translate('portal', 'replace')}
        </button>
        {link !== null && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (!globalThis.confirm(translate('portal', 'revokeConfirm'))) return
                await revokePortalLink(leadId)
                state.set({ enabled: true, link: null })
              })
            }
          >
            {translate('portal', 'revoke')}
          </button>
        )}
      </div>
    </div>
  )
}
