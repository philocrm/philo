import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchLeadSequence, sequenceErrorMessage, stopLeadSequence, type LeadSequenceRun } from './api.ts'
import { formatDateTime } from './format.ts'
import { useResource } from './useResource.ts'

/** Why a run ended, in words — ADR-0035. */
const STOP_REASONS: Record<string, TranslationKey<'sequence'>> = {
  stage_changed: 'rStage',
  replied: 'rReplied',
  unreachable: 'rUnreachable',
  spam: 'rSpam',
  render_failed: 'rRender',
  stopped_by_person: 'rPerson',
  sequence_off: 'rOff',
}

export function runSummary(run: LeadSequenceRun): string {
  // The plural follows the total: "1 of 3 steps done".
  const taken = translate('sequence', 'taken', { count: run.steps, done: run.stepsTaken })
  if (run.status === 'active') {
    return run.nextAt === null
      ? translate('sequence', 'preparing', { taken })
      : translate('sequence', 'nextAt', { taken, when: formatDateTime(run.nextAt) })
  }
  if (run.status === 'done') return translate('sequence', 'finished', { taken })
  const reason = STOP_REASONS[run.stopReason ?? '']
  return translate('sequence', 'stopped', { reason: translate('sequence', reason ?? 'rDefault'), taken })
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
      <h2>{translate('sequence', 'title')}</h2>
      <p role="status">{runSummary(current)}</p>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {sequenceErrorMessage(error)}
        </p>
      )}
      {current.status === 'active' && (
        <div className="row-actions">
          <button type="button" disabled={busy} onClick={() => void handleStop()}>
            {translate('sequence', 'stop')}
          </button>
        </div>
      )}
    </div>
  )
}
