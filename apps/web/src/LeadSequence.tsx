import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchLeadSequence, sequenceErrorMessage, stopLeadSequence, type LeadSequenceRun } from './api.ts'
import { formatDateTime } from './format.ts'
import { useResource } from './useResource.ts'

/** Why a run ended, in words — ADR-0035. */
const STOP_REASONS: Record<string, string> = {
  stage_changed: 'the lead moved to another stage',
  replied: 'the lead replied',
  unreachable: 'the lead cannot be reached on the step’s channel',
  spam: 'the lead was marked as spam',
  render_failed: 'a step could not be filled in',
  stopped_by_person: 'someone stopped it',
  sequence_off: 'the sequence was turned off',
}

export function runSummary(run: LeadSequenceRun): string {
  const taken = `${run.stepsTaken} of ${run.steps} ${run.steps === 1 ? 'step' : 'steps'} done`
  if (run.status === 'active') {
    return run.nextAt === null
      ? `${taken}. The next step is being prepared.`
      : `${taken}. Next step ${formatDateTime(run.nextAt)}.`
  }
  if (run.status === 'done') return `Finished: ${taken}.`
  return `Stopped because ${STOP_REASONS[run.stopReason ?? ''] ?? 'it was stopped'}. ${taken}.`
}

export interface LeadSequencePanelProps {
  leadId: number
  /** Changes whenever the lead might have entered or left a sequence, to reload. */
  version: string
}

/** The lead's follow-up sequence, when it has had one, with a way to stop it. */
export function LeadSequencePanel({ leadId, version }: LeadSequencePanelProps) {
  const run = useResource(useCallback((signal: AbortSignal) => fetchLeadSequence(leadId, signal), [leadId]))
  // A new `version` means the lead changed: a move may have started or stopped a run.
  const { refresh } = run
  const first = useRef(version)
  useEffect(() => {
    if (version !== first.current) refresh()
  }, [version, refresh])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  if (run.data === undefined || run.data === null) return null
  const current = run.data

  async function handleStop() {
    setBusy(true)
    setError(undefined)
    try {
      run.set(await stopLeadSequence(leadId))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel lead-sequence">
      <h2>Follow-ups</h2>
      <p role="status">{runSummary(current)}</p>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {sequenceErrorMessage(error)}
        </p>
      )}
      {current.status === 'active' && (
        <div className="row-actions">
          <button type="button" disabled={busy} onClick={() => void handleStop()}>
            Stop follow-ups
          </button>
        </div>
      )}
    </div>
  )
}
