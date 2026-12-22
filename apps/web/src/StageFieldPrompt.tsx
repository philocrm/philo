import { translate } from './i18n/index.ts'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { apiErrorMessage, fetchFields, updateLeadFieldValues, type FieldDefinition, type LeadDetail } from './api.ts'
import { FieldInput, fitting, fromDraft, sameValue, toDraft, type Draft } from './LeadFields.tsx'

interface Pending {
  lead: LeadDetail
  field: FieldDefinition
  stageName: string
  resolve: (lead: LeadDetail) => void
}

export interface StageFieldAsk {
  /**
   * Asks for the field a stage names, once a person has moved a lead into it
   * — ADR-0024: on a terminal stage, the close reason. Resolves to the lead
   * as it now stands: with the answer saved, or as moved when the person
   * skipped. Never throws: the move has already happened, so a failed lookup
   * is the same as no question.
   */
  ask: (lead: LeadDetail, askFieldId: number | null | undefined, stageName: string) => Promise<LeadDetail>
  /** The question, while one is open. Render it once, anywhere. */
  prompt: ReactNode
}

export function useStageFieldAsk(): StageFieldAsk {
  const [pending, setPending] = useState<Pending | undefined>(undefined)

  async function ask(lead: LeadDetail, askFieldId: number | null | undefined, stageName: string): Promise<LeadDetail> {
    if (askFieldId === null || askFieldId === undefined) return lead
    let field: FieldDefinition | undefined
    try {
      field = (await fetchFields(lead.funnelId)).find((candidate) => candidate.id === askFieldId)
    } catch {
      return lead
    }
    if (field === undefined) return lead
    const asked = field
    const answered = await new Promise<LeadDetail>((resolve) => setPending({ lead, field: asked, stageName, resolve }))
    setPending(undefined)
    return answered
  }

  const prompt = pending === undefined ? null : <StageFieldDialog key={`${pending.lead.id}:${pending.field.id}`} pending={pending} />
  return { ask, prompt }
}

function StageFieldDialog({ pending }: { pending: Pending }) {
  const { lead, field, stageName, resolve } = pending
  const stored = fitting(field, lead.fieldValues[field.key])
  const [draft, setDraft] = useState<Draft>(() => toDraft(field, stored))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const form = useRef<HTMLFormElement>(null)

  // Into the answer at once, so a keyboard user can type it or press Escape to skip.
  useEffect(() => {
    form.current?.querySelector<HTMLElement>('input, select')?.focus()
  }, [])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const next = fromDraft(field, draft)
    if (next === undefined) {
      setProblem(translate('common', 'needsNumber', { label: field.label }))
      return
    }
    // Nothing changed, or left empty with nothing stored: there is nothing to save.
    if (sameValue(next, stored)) return resolve(lead)
    setBusy(true)
    setProblem(undefined)
    try {
      resolve(await updateLeadFieldValues(lead.id, { [field.key]: next }))
    } catch (caught) {
      // The lead has moved either way; the answer can be tried again or skipped.
      setProblem(apiErrorMessage(caught))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop">
      <form
        ref={form}
        className="panel modal stage-field-prompt"
        role="dialog"
        aria-modal="true"
        aria-labelledby="stage-field-title"
        onSubmit={(event) => void handleSubmit(event)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) resolve(lead)
        }}
      >
        <h2 id="stage-field-title">{translate('stagePrompt', 'movedTo', { stage: stageName })}</h2>
        <p className="hint">{translate('stagePrompt', 'asksFor', { field: field.label })}</p>
        <FieldInput field={field} draft={draft} stored={lead.fieldValues[field.key]} issue={false} onChange={setDraft} />
        {problem !== undefined && (
          <p className="hint" role="alert">
            {problem}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy}>
            {busy ? translate('common', 'saving') : translate('common', 'save')}
          </button>
          <button type="button" className="link-button" disabled={busy} onClick={() => resolve(lead)}>
            {translate('stagePrompt', 'skip')}
          </button>
        </div>
      </form>
    </div>
  )
}
