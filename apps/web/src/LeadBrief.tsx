import { useCallback, useState } from 'react'
import { ApiError } from '@philo/sdk'
import { apiErrorMessage, fetchAiEnabled, fetchLeadBrief, writeLeadBrief, type LeadBrief } from './api.ts'
import { formatDay } from './format.ts'
import { useResource } from './useResource.ts'

const BRIEF_MESSAGES: Record<string, string> = {
  ai_off: 'AI is turned off. An admin can turn it on under Settings → AI.',
  busy: 'Your last AI request is still running.',
  limit_reached: "Today's AI limit is reached. It resets at midnight.",
  model_failed: 'The model did not answer.',
  no_email: 'This lead has no email address to write to.',
  no_suggestion: 'The AI could not answer that from your notes. Write this one yourself.',
  not_configured: 'Email is not set up yet. An admin can set it up under Settings → Email.',
}

/** What an AI request's refusal means, in words — ADR-0033. */
export function aiRequestMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = BRIEF_MESSAGES[error.code]
    if (message !== undefined) return error.detail === undefined ? message : `${message} ${error.detail}`
  }
  return apiErrorMessage(error)
}

/**
 * A model's short brief of the lead — ADR-0033, roadmap 12.1. Shown only once
 * an admin has turned AI on, written only when someone asks, and never written
 * onto the lead.
 */
export function LeadBriefPanel({ leadId }: { leadId: number }) {
  const loadEnabled = useCallback((signal: AbortSignal) => fetchAiEnabled(signal), [])
  const enabled = useResource(loadEnabled)
  if (enabled.data !== true) return null
  return <BriefBody leadId={leadId} />
}

function BriefBody({ leadId }: { leadId: number }) {
  const load = useCallback((signal: AbortSignal) => fetchLeadBrief(leadId, signal), [leadId])
  const stored = useResource(load)
  const [fresh, setFresh] = useState<LeadBrief | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const brief = fresh ?? stored.data ?? null

  async function write() {
    setBusy(true)
    setError(undefined)
    try {
      setFresh(await writeLeadBrief(leadId))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel lead-brief" aria-label="AI brief">
      <div className="lead-brief-head">
        <h3>AI brief</h3>
        <button
          type="button"
          className="secondary"
          disabled={busy || stored.data === undefined}
          onClick={() => void write()}
        >
          {busy ? 'Writing…' : brief === null ? 'Write a brief' : 'Rewrite'}
        </button>
      </div>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {aiRequestMessage(error)}
        </p>
      )}
      {brief === null ? (
        <p className="hint">A few lines on who this is and what is open, written by the model from this lead only.</p>
      ) : (
        <>
          <p className="lead-brief-text">{brief.text}</p>
          <p className="hint">
            Written by AI on {formatDay(brief.createdAt)}. Check it before you rely on it.
            {brief.stale && ' The lead has changed since: rewrite it to catch up.'}
          </p>
        </>
      )}
    </section>
  )
}
