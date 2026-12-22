import { useCallback, useState, type FormEvent } from 'react'
import {
  fetchStages,
  fetchStageSequence,
  previewStageSequence,
  saveStageSequence,
  sequenceErrorMessage,
  type SequenceStepInput,
  type SequenceStepPreview,
  type StageSequence,
} from './api.ts'
import { channelName } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** ADR-0035's bounds, mirrored so the form stops where the server would. */
const MAX_STEPS = 10
const MAX_DELAY_MINUTES = 90 * 24 * 60

/** The channels a step may use. A chat step reaches only leads already on that channel. */
const CHANNELS = ['email', 'telegram', 'webhook'] as const

type Unit = 'minutes' | 'hours' | 'days'
const UNIT_MINUTES: Record<Unit, number> = { minutes: 1, hours: 60, days: 24 * 60 }

/** A step as the form holds it: the wait in the unit it reads best in. */
interface DraftStep {
  amount: number
  unit: Unit
  channel: string
  subject: string
  body: string
  send: boolean
  waitForVisit: boolean
}

function toDraft(step: StageSequence['steps'][number]): DraftStep {
  const unit: Unit =
    step.delayMinutes > 0 && step.delayMinutes % UNIT_MINUTES.days === 0
      ? 'days'
      : step.delayMinutes > 0 && step.delayMinutes % UNIT_MINUTES.hours === 0
        ? 'hours'
        : 'minutes'
  return {
    amount: step.delayMinutes / UNIT_MINUTES[unit],
    unit,
    channel: step.channel,
    subject: step.subject,
    body: step.body,
    send: step.sendMode === 'send',
    waitForVisit: step.waitForVisit,
  }
}

function toInput(step: DraftStep): SequenceStepInput {
  return {
    delayMinutes: Math.min(MAX_DELAY_MINUTES, Math.max(0, Math.round(step.amount * UNIT_MINUTES[step.unit]))),
    channel: step.channel,
    subject: step.channel === 'email' ? step.subject : '',
    body: step.body,
    sendMode: step.send ? 'send' : 'draft',
    waitForVisit: step.waitForVisit,
  }
}

const NEW_STEP: DraftStep = {
  amount: 2,
  unit: 'days',
  channel: 'email',
  subject: '',
  body: '',
  send: false,
  waitForVisit: false,
}

export interface FunnelSequencesProps {
  funnelId: number
  onSessionExpired: () => void
}

/** Follow-up sequences, one per stage of this funnel — ADR-0035. */
export function FunnelSequences({ funnelId, onSessionExpired }: FunnelSequencesProps) {
  const stages = useResource(useCallback((signal: AbortSignal) => fetchStages(signal, funnelId), [funnelId]))
  useSessionGuard(stages.error, onSessionExpired)
  const [stageId, setStageId] = useState<number | undefined>(undefined)
  const list = stages.data ?? []
  const chosen = stageId ?? list[0]?.id

  return (
    <SettingsSection
      title="Follow-ups"
      description="Messages a stage sends a lead over time after they enter it. A sequence stops when the lead replies on any channel or leaves the stage, and starts only for leads that enter after you turn it on."
    >
      {stages.data === undefined ? (
        <p className="empty">Loading…</p>
      ) : (
        <div className="panel">
          <label className="field">
            <span className="field-label">Stage</span>
            <select
              value={chosen === undefined ? '' : String(chosen)}
              onChange={(event) => setStageId(Number(event.target.value))}
            >
              {list.map((stage) => (
                <option key={stage.id} value={String(stage.id)}>
                  {stage.name}
                </option>
              ))}
            </select>
          </label>
          {chosen !== undefined && <SequenceEditor key={chosen} stageId={chosen} onSessionExpired={onSessionExpired} />}
        </div>
      )}
    </SettingsSection>
  )
}

interface SequenceEditorProps {
  stageId: number
  onSessionExpired: () => void
}

function SequenceEditor({ stageId, onSessionExpired }: SequenceEditorProps) {
  const saved = useResource(useCallback((signal: AbortSignal) => fetchStageSequence(stageId, signal), [stageId]))
  useSessionGuard(saved.error, onSessionExpired)
  if (saved.data === undefined) {
    return saved.error === undefined ? (
      <p className="empty">Loading…</p>
    ) : (
      <p className="notice notice-error" role="alert">
        {sequenceErrorMessage(saved.error)}
      </p>
    )
  }
  return <SequenceForm stageId={stageId} initial={saved.data} onSessionExpired={onSessionExpired} />
}

interface SequenceFormProps {
  stageId: number
  /** The saved sequence. The form starts from it once; a later reload must not wipe edits. */
  initial: StageSequence
  onSessionExpired: () => void
}

function SequenceForm({ stageId, initial, onSessionExpired }: SequenceFormProps) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [businessHours, setBusinessHours] = useState(initial.businessHours)
  const [steps, setSteps] = useState<DraftStep[]>(() => initial.steps.map(toDraft))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [previews, setPreviews] = useState<SequenceStepPreview[] | undefined>(undefined)
  useSessionGuard(error, onSessionExpired)

  function change(index: number, patch: Partial<DraftStep>) {
    setSteps((current) => current.map((step, at) => (at === index ? { ...step, ...patch } : step)))
    setPreviews(undefined)
    setStatus(undefined)
  }

  function remove(index: number) {
    setSteps((current) => current.filter((_step, at) => at !== index))
    setPreviews(undefined)
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const result = await saveStageSequence(stageId, { enabled, businessHours, steps: steps.map(toInput) })
      setStatus(
        result.enabled
          ? 'Saved. Leads that enter this stage from now on get these steps.'
          : 'Saved. The sequence is off.',
      )
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function handlePreview() {
    setBusy(true)
    setError(undefined)
    try {
      setPreviews(await previewStageSequence(stageId, steps.map(toInput)))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="sequence-editor" onSubmit={(event) => void handleSave(event)}>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
        <span>On</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={businessHours} onChange={(event) => setBusinessHours(event.target.checked)} />
        <span>Wait for business hours (Monday to Friday, 9:00 to 17:00 in the business's time zone)</span>
      </label>

      {steps.length === 0 && <p className="hint">No steps yet.</p>}
      <ol className="sequence-steps">
        {steps.map((step, index) => (
          <li key={index}>
            <fieldset className="sequence-step">
              <legend>Step {index + 1}</legend>
              <div className="sequence-step-wait">
                <label className="field">
                  <span className="field-label">
                    {index === 0 ? 'Wait after entering the stage' : 'Wait after the step before'}
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={step.amount}
                    onChange={(event) => change(index, { amount: Number(event.target.value) })}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Unit</span>
                  <select value={step.unit} onChange={(event) => change(index, { unit: event.target.value as Unit })}>
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Channel</span>
                  <select value={step.channel} onChange={(event) => change(index, { channel: event.target.value })}>
                    {CHANNELS.map((channel) => (
                      <option key={channel} value={channel}>
                        {channel === 'email' ? 'Email' : channelName(channel)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {step.channel === 'email' && (
                <label className="field">
                  <span className="field-label">Subject</span>
                  <input
                    value={step.subject}
                    maxLength={200}
                    onChange={(event) => change(index, { subject: event.target.value })}
                  />
                </label>
              )}
              <label className="field">
                <span className="field-label">Message</span>
                <textarea
                  rows={4}
                  value={step.body}
                  maxLength={10_000}
                  onChange={(event) => change(index, { body: event.target.value })}
                />
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={step.send}
                  onChange={(event) => change(index, { send: event.target.checked })}
                />
                <span>Send on its own (otherwise it waits as a draft for someone to approve)</span>
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={step.waitForVisit}
                  onChange={(event) => change(index, { waitForVisit: event.target.checked })}
                />
                <span>Wait until the lead visits your website again (needs website tracking)</span>
              </label>
              {previews?.[index] !== undefined && <StepPreview preview={previews[index]} />}
              <button type="button" disabled={busy} onClick={() => remove(index)}>
                Remove step {index + 1}
              </button>
            </fieldset>
          </li>
        ))}
      </ol>
      <p className="hint">
        Placeholders such as {'{{lead.name}}'} and {'{{business.name}}'} are filled in for each lead. A chat step
        reaches only leads already on that channel; anyone else's sequence stops there.
      </p>

      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {sequenceErrorMessage(error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice" role="status">
          {status}
        </p>
      )}
      <div className="stage-form-actions">
        <button
          type="button"
          disabled={busy || steps.length >= MAX_STEPS}
          onClick={() => setSteps((current) => [...current, { ...NEW_STEP, amount: current.length === 0 ? 0 : 2 }])}
        >
          Add a step
        </button>
        <button type="button" disabled={busy || steps.length === 0} onClick={() => void handlePreview()}>
          Preview
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
      </div>
    </form>
  )
}

function StepPreview({ preview }: { preview: SequenceStepPreview }) {
  if (preview.error !== null) {
    return (
      <p className="notice notice-error" role="alert">
        This step does not render: {preview.error}
      </p>
    )
  }
  return (
    <div className="sequence-preview" aria-label="Preview for a sample lead">
      {preview.subject !== '' && <p className="sequence-preview-subject">{preview.subject}</p>}
      <p className="sequence-preview-body">{preview.body}</p>
    </div>
  )
}
