import { translate } from './i18n/index.ts'
import { useState, type FormEvent } from 'react'
import { MAX_NEXT_STEP_NOTE_LENGTH, type NextStep, type NextStepPatch, type NextStepSuggestion } from './api.ts'
import { aiRequestMessage } from './LeadBrief.tsx'
import { formatNextStep } from './format.ts'

/**
 * A lead's next step — ADR-0017: the one thing promised to it, a date with an
 * optional time, and a short note. Dates are the business's wall clock, so
 * the inputs are plain date and time fields whose values are sent as typed.
 */

/** `YYYY-MM-DD` and an optional `HH:MM` into the API's `at`. */
export function joinAt(date: string, time: string): string | undefined {
  if (date === '') return undefined
  return time === '' ? date : `${date}T${time}`
}

/** The badge a next step wears in the list and on the lead. */
export function NextStepBadge({ nextStep }: { nextStep: NextStep }) {
  if (nextStep.overdue) return <span className="tag tag-overdue">{translate('nextStep', 'overdue')}</span>
  if (nextStep.due) return <span className="tag tag-due">{translate('nextStep', 'today')}</span>
  return null
}

export interface NextStepPanelProps {
  nextStep: NextStep | null
  busy: boolean
  onSave: (nextStep: NextStepPatch) => Promise<boolean>
  /** Asks the model for a step — ADR-0033, roadmap 12.5. Absent while AI is off. */
  suggest?: (() => Promise<NextStepSuggestion | null>) | undefined
}

export function NextStepPanel({ nextStep, busy, onSave, suggest }: NextStepPanelProps) {
  const [editing, setEditing] = useState(false)
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [note, setNote] = useState('')
  const [suggesting, setSuggesting] = useState(false)
  const [reason, setReason] = useState<string | undefined>(undefined)
  const [suggestError, setSuggestError] = useState<unknown>(undefined)

  async function handleSuggest() {
    if (suggest === undefined || suggesting) return
    setSuggesting(true)
    setSuggestError(undefined)
    try {
      const found = await suggest()
      if (found === null) {
        setReason(undefined)
        setSuggestError('nothing')
        return
      }
      setDate(found.at.slice(0, 10))
      setTime(found.at.slice(11, 16))
      setNote(found.note ?? '')
      setReason(
        found.reason === ''
          ? translate('nextStep', 'suggestedBy')
          : translate('nextStep', 'suggestedReason', { reason: found.reason }),
      )
      setEditing(true)
    } catch (caught) {
      setSuggestError(caught)
    } finally {
      setSuggesting(false)
    }
  }

  const suggestButton = suggest !== undefined && (
    <button type="button" className="secondary" disabled={busy || suggesting} onClick={() => void handleSuggest()}>
      {suggesting ? translate('nextStep', 'thinking') : translate('nextStep', 'suggest')}
    </button>
  )
  const suggestNotice =
    suggestError === 'nothing' ? (
      <p className="hint" role="status">
        {translate('nextStep', 'nothingOwed')}
      </p>
    ) : suggestError !== undefined ? (
      <p className="notice notice-error" role="alert">
        {aiRequestMessage(suggestError)}
      </p>
    ) : null

  function startEditing() {
    setReason(undefined)
    setDate(nextStep?.at.slice(0, 10) ?? '')
    setTime(nextStep?.at.slice(11, 16) ?? '')
    setNote(nextStep?.note ?? '')
    setEditing(true)
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const at = joinAt(date, time)
    if (busy || at === undefined) return
    if (await onSave({ at, note: note.trim() === '' ? null : note.trim() })) setEditing(false)
  }

  return (
    <div className="panel next-step">
      <h2>{translate('nextStep', 'title')}</h2>
      {editing ? (
        <form className="next-step-form" onSubmit={handleSave}>
          {reason !== undefined && (
            <p className="hint" role="status">
              {reason} {translate('nextStep', 'checkThenSave')}
            </p>
          )}
          <label className="field">
            <span className="field-label">{translate('nextStep', 'date')}</span>
            <input type="date" required value={date} onChange={(event) => setDate(event.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">{translate('nextStep', 'time')}</span>
            <input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">{translate('nextStep', 'owed')}</span>
            <input
              type="text"
              value={note}
              maxLength={MAX_NEXT_STEP_NOTE_LENGTH}
              placeholder={translate('nextStep', 'placeholder')}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="row-actions">
            <button type="submit" disabled={busy || date === ''}>
              {busy ? translate('nextStep', 'saving') : translate('nextStep', 'save')}
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(false)}>
              {translate('nextStep', 'cancel')}
            </button>
            {suggestButton}
          </div>
          {suggestNotice}
        </form>
      ) : nextStep === null ? (
        <>
          <p className="empty">{translate('nextStep', 'nothing')}</p>
          <button type="button" disabled={busy} onClick={startEditing}>
            {translate('nextStep', 'set')}
          </button>
          {suggestButton}
          {suggestNotice}
        </>
      ) : (
        <>
          <p className="next-step-when">
            <span className="numeric">{formatNextStep(nextStep.at)}</span> <NextStepBadge nextStep={nextStep} />
          </p>
          {nextStep.note !== null && <p>{nextStep.note}</p>}
          <div className="row-actions">
            <button type="button" disabled={busy} onClick={() => void onSave(null)}>
              {translate('nextStep', 'clear')}
            </button>
            <button type="button" disabled={busy} onClick={startEditing}>
              {translate('nextStep', 'change')}
            </button>
            {suggestButton}
          </div>
          {suggestNotice}
        </>
      )}
    </div>
  )
}

/** What the note form asks about the next step when a contact is logged. */
export interface NoteNextStepState {
  /** Clear the current next step: on by default, since a contact usually keeps the promise. */
  clear: boolean
  date: string
  time: string
  note: string
}

export const EMPTY_NOTE_NEXT_STEP: NoteNextStepState = { clear: true, date: '', time: '', note: '' }

/**
 * The `nextStep` a contact note sends: a new date replaces the step, else
 * "Done, clear it" clears an existing one, else nothing changes. Philo never
 * clears a next step unless the person asked — ADR-0017.
 */
export function noteNextStep(state: NoteNextStepState, current: NextStep | null): NextStepPatch | undefined {
  const at = joinAt(state.date, state.time)
  if (at !== undefined) return { at, note: state.note.trim() === '' ? null : state.note.trim() }
  if (current !== null && state.clear) return null
  return undefined
}

export interface NoteNextStepFieldsProps {
  current: NextStep | null
  state: NoteNextStepState
  onChange: (state: NoteNextStepState) => void
}

export function NoteNextStepFields({ current, state, onChange }: NoteNextStepFieldsProps) {
  const replacing = state.date !== ''
  return (
    <fieldset className="note-next-step">
      <legend>{translate('nextStep', 'title')}</legend>
      {current !== null && (
        <label className="check">
          <input
            type="checkbox"
            checked={state.clear || replacing}
            disabled={replacing}
            onChange={(event) => onChange({ ...state, clear: event.target.checked })}
          />
          <span>
            {translate('nextStep', 'doneClear', { step: current.note ?? formatNextStep(current.at) })}
          </span>
        </label>
      )}
      <div className="note-next-step-fields">
        <label className="field">
          <span className="field-label">
            {current === null ? translate('nextStep', 'setOptional') : translate('nextStep', 'orNext')}
          </span>
          <input type="date" value={state.date} onChange={(event) => onChange({ ...state, date: event.target.value })} />
        </label>
        {replacing && (
          <>
            <label className="field">
              <span className="field-label">{translate('nextStep', 'time')}</span>
              <input type="time" value={state.time} onChange={(event) => onChange({ ...state, time: event.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">{translate('nextStep', 'owed')}</span>
              <input
                type="text"
                value={state.note}
                maxLength={MAX_NEXT_STEP_NOTE_LENGTH}
                onChange={(event) => onChange({ ...state, note: event.target.value })}
              />
            </label>
          </>
        )}
      </div>
    </fieldset>
  )
}
