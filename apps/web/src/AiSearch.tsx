import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import { compileAiSearch, fetchAiEnabled } from './api.ts'
import { aiRequestMessage } from './LeadBrief.tsx'
import { resolveSearch, type SearchContext } from './leadSearch.ts'
import { useResource } from './useResource.ts'

export interface AiSearchProps {
  context: SearchContext
  /** The funnel in view, so the model is given its stages and fields. */
  funnelId: number | undefined
  onUse: (query: string) => void
}

/**
 * Search in plain words — ADR-0033, roadmap 12.4. The model writes a search
 * in the box's own syntax; it is shown as chips, checked by the same parser,
 * and runs only when the person uses it.
 */
export function AiSearch({ context, funnelId, onUse }: AiSearchProps) {
  const loadEnabled = useCallback((signal: AbortSignal) => fetchAiEnabled(signal), [])
  const enabled = useResource(loadEnabled)
  const [request, setRequest] = useState('')
  const [proposal, setProposal] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  if (enabled.data !== true || context.isSpam) return null
  const resolved = proposal === undefined || proposal === '' ? undefined : resolveSearch(proposal, context)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || request.trim() === '') return
    setBusy(true)
    setError(undefined)
    setProposal(undefined)
    try {
      setProposal(await compileAiSearch(request, funnelId))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="ai-search">
      <summary>{translate('aiSearch', 'title')}</summary>
      <form aria-label={translate('aiSearch', 'title')} onSubmit={handleSubmit}>
        <input
          aria-label={translate('aiSearch', 'describe')}
          value={request}
          maxLength={300}
          placeholder={translate('aiSearch', 'example')}
          onChange={(event) => setRequest(event.target.value)}
        />
        <button type="submit" className="secondary" disabled={busy || request.trim() === ''}>
          {busy ? translate('aiSearch', 'writing') : translate('aiSearch', 'write')}
        </button>
      </form>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {aiRequestMessage(error)}
        </p>
      )}
      {proposal === '' && (
        <p className="hint" role="status">
          {translate('aiSearch', 'failed')}
        </p>
      )}
      {resolved !== undefined && proposal !== undefined && (
        <div className="ai-search-proposal" role="group" aria-label={translate('aiSearch', 'suggested')}>
          <code>{proposal}</code>
          <ul className="lead-search-chips">
            {resolved.chips.map((chip) => (
              <li key={`${chip.start}-${chip.end}`} className={chip.error === undefined ? 'chip' : 'chip chip-error'}>
                {chip.error ?? chip.label}
              </li>
            ))}
          </ul>
          {resolved.errors.length > 0 && <p className="hint">{translate('aiSearch', 'redParts')}</p>}
          <div className="row-actions">
            <button
              type="button"
              disabled={resolved.errors.length > 0}
              onClick={() => {
                onUse(proposal)
                setProposal(undefined)
                setRequest('')
              }}
            >
              {translate('aiSearch', 'use')}
            </button>
            <button type="button" className="link-button" onClick={() => setProposal(undefined)}>
              {translate('common', 'dismiss')}
            </button>
          </div>
        </div>
      )}
    </details>
  )
}
