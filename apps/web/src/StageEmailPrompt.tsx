import { translate } from './i18n/index.ts'
import { useState, type ReactNode } from 'react'
import {
  fetchStageEmail,
  moveLeadAndEmail,
  moveLeadStage,
  STAGE_EMAIL_SKIPPED,
  type LeadDetail,
  type StageEmailPreview,
} from './api.ts'
import { PreviewFrame } from './EmailTemplates.tsx'
import { useStageFieldAsk } from './StageFieldPrompt.tsx'

type Choice = 'send' | 'skip' | 'cancel'

interface Pending {
  email: StageEmailPreview
  stageName: string
  resolve: (choice: Choice) => void
}

export interface StageEmailMover {
  /**
   * Moves the lead, first asking whether to send the stage's email when it
   * has one for this lead — ADR-0019. Once it has moved, asks for the field
   * the stage names, if any (`askFieldId`, ADR-0024), which can be skipped.
   * Resolves to the moved lead, or undefined when the person cancelled and
   * nothing moved.
   */
  move: (leadId: number, stageId: number, stageName: string, askFieldId?: number | null) => Promise<LeadDetail | undefined>
  /** The confirm step and any note about the send. Render it once, anywhere. */
  prompt: ReactNode
}

/**
 * The PWA's half of "the person moving the lead confirms the send". Asked
 * before the move, so cancelling leaves the lead where it was, and the
 * default answer is not to send: an email cannot be taken back.
 */
export function useStageEmailMover(): StageEmailMover {
  const [pending, setPending] = useState<Pending | undefined>(undefined)
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | undefined>(undefined)
  const fieldAsk = useStageFieldAsk()

  async function move(
    leadId: number,
    stageId: number,
    stageName: string,
    askFieldId?: number | null,
  ): Promise<LeadDetail | undefined> {
    const moved = await moveAndMaybeEmail(leadId, stageId, stageName)
    // Asked of a lead that actually moved here, never of a cancelled move.
    if (moved === undefined || moved.stageId !== stageId) return moved
    return fieldAsk.ask(moved, askFieldId, stageName)
  }

  async function moveAndMaybeEmail(leadId: number, stageId: number, stageName: string): Promise<LeadDetail | undefined> {
    setNotice(undefined)
    const offered = await fetchStageEmail(leadId, stageId)
    if (offered.email === null) return moveLeadStage(leadId, stageId)

    const email = offered.email
    const choice = await new Promise<Choice>((resolve) => setPending({ email, stageName, resolve }))
    setPending(undefined)
    if (choice === 'cancel') return undefined
    if (choice === 'skip') return moveLeadStage(leadId, stageId)

    // Refused with 409 stage_email_changed if the email is no longer the one
    // just read; the caller shows that, and nothing has moved.
    const moved = await moveLeadAndEmail(leadId, stageId, email.hash)
    const outcome = moved.stageEmail
    setNotice(
      outcome.status === 'sending'
        ? { text: translate('stagePrompt', 'sending', { stage: stageName, to: outcome.to }), ok: true }
        : outcome.status === 'draft'
          ? { text: translate('stagePrompt', 'waiting', { stage: stageName, to: outcome.to }), ok: true }
          : { text: STAGE_EMAIL_SKIPPED[outcome.reason], ok: false },
    )
    return moved.lead
  }

  const prompt = (
    <>
      {fieldAsk.prompt}
      {notice !== undefined && (
        <p className={notice.ok ? 'notice notice-ok' : 'notice notice-warn'} role="status">
          {notice.text}
        </p>
      )}
      {pending !== undefined && (
        <div className="modal-backdrop">
          <div
            className="panel modal stage-email-prompt"
            role="dialog"
            aria-modal="true"
            aria-labelledby="stage-email-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape') pending.resolve('cancel')
            }}
          >
            <h2 id="stage-email-title">{translate('stagePrompt', 'sendTitle', { stage: pending.stageName })}</h2>
            <p className="hint">
              {translate('stagePrompt', 'to')} <strong>{pending.email.to}</strong>. {translate('stagePrompt', 'noUndo')}
            </p>
            <p className="field-label">{translate('stagePrompt', 'subject')}</p>
            <p className="preview-subject">{pending.email.subject}</p>
            <PreviewFrame html={pending.email.body} title={translate('stagePrompt', 'previewTitle', { stage: pending.stageName })} />
            <div className="settings-actions">
              <button type="button" autoFocus onClick={() => pending.resolve('skip')}>
                {translate('stagePrompt', 'moveNoSend')}
              </button>
              <button type="button" onClick={() => pending.resolve('send')}>
                {translate('stagePrompt', 'moveSend')}
              </button>
              <button type="button" className="link-button" onClick={() => pending.resolve('cancel')}>
                {translate('common', 'cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )

  return { move, prompt }
}
