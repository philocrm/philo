import { translate } from './i18n/index.ts'
import { useState } from 'react'
import {
  apiErrorMessage,
  assignMessage,
  discardMessage,
  downloadHeldAttachment,
  fetchDrafts,
  fetchUnmatchedMessages,
  type UnmatchedMessage,
} from './api.ts'
import { formatBytes, formatDateTime, sensitiveNotice } from './format.ts'
import { saveBlob } from './saveBlob.ts'
import { DraftControls } from './LeadMessages.tsx'
import { Link } from './router.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export const UNFILED_PATH = '/unfiled'

interface UnfiledEmailProps {
  onSessionExpired: () => void
}

/**
 * Email waiting on a person — ADR-0019: drafts held for approval, and the
 * review queue of email that reached the reply domain's inbox@ address
 * without naming a lead. Anyone files queued email on a lead or discards it;
 * Philo suggests leads with the sender's address but never files on a guess.
 */
export function UnfiledEmail({ onSessionExpired }: UnfiledEmailProps) {
  const queue = useResource(fetchUnmatchedMessages)
  const drafts = useResource(fetchDrafts)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(queue.error ?? drafts.error ?? error, onSessionExpired)

  const messages = queue.data?.messages ?? []
  const waiting = drafts.data?.messages ?? []

  return (
    <section className="screen">
      <h1>{translate('unfiled', 'email')}</h1>
      {waiting.length > 0 && (
        <>
          <h2>{translate('unfiled', 'waiting')}</h2>
          <ol className="message-list">
            {waiting.map((draft) => (
              <li key={draft.id} className="message message-draft">
                <p className="muted">
                  {translate('unfiled', 'for')} <Link to={`/leads/${draft.leadId}`}>{translate('unfiled', 'leadN', { id: draft.leadId ?? '' })}</Link> ·{' '}
                  {formatDateTime(draft.createdAt)}
                </p>
                <DraftControls message={draft} onChanged={drafts.refresh} />
              </li>
            ))}
          </ol>
        </>
      )}
      <h2>{translate('unfiled', 'title')}</h2>
      <p className="muted">
        {translate('unfiled', 'intro')}
      </p>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
      {queue.error !== undefined && queue.data === undefined ? (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(queue.error)}
        </p>
      ) : queue.data === undefined ? null : messages.length === 0 ? (
        <p className="empty">{translate('unfiled', 'none')}</p>
      ) : (
        <ol className="message-list">
          {messages.map((message) => (
            <UnfiledItem
              key={message.id}
              message={message}
              onDone={() => {
                setError(undefined)
                queue.refresh()
              }}
              onError={setError}
            />
          ))}
        </ol>
      )}
    </section>
  )
}

interface UnfiledItemProps {
  message: UnmatchedMessage
  onDone: () => void
  onError: (error: unknown) => void
}

function UnfiledItem({ message, onDone, onError }: UnfiledItemProps) {
  const [leadId, setLeadId] = useState(message.suggestedLeadIds[0] === undefined ? '' : String(message.suggestedLeadIds[0]))
  const [busy, setBusy] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const target = Number(leadId)
  const validTarget = Number.isSafeInteger(target) && target > 0

  async function act(work: () => Promise<unknown>) {
    setBusy(true)
    try {
      await work()
      onDone()
    } catch (caught) {
      onError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="message message-unmatched">
      <div className="message-head">
        <span className="message-subject">{message.subject === '' ? translate('unfiled', 'noSubject') : message.subject}</span>
        <span className="muted">
          {translate('unfiled', 'fromWhen', { from: message.from, when: formatDateTime(message.sentAt ?? message.createdAt) })}
          {message.auto ? ` · ${translate('unfiled', 'automatic')}` : ''}
        </span>
      </div>
      {sensitiveNotice(message.flags) !== undefined && (
        <p className="notice notice-warn">{sensitiveNotice(message.flags)}</p>
      )}
      {message.flags.includes('unverified') && (
        <p className="notice notice-warn">
          {translate('unfiled', 'dmarc')}
        </p>
      )}
      <p className="message-body">{message.bodyText}</p>
      {message.attachments.length > 0 && (
        <div className="held-attachments">
          <p className="muted">{translate('unfiled', 'attachments')}</p>
          <ul>
            {message.attachments.map((file) => (
              <li key={file.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() =>
                    void downloadHeldAttachment(message.id, file.id).then(
                      (blob) => saveBlob(blob, file.filename),
                      onError,
                    )
                  }
                >
                  {file.filename}
                </button>{' '}
                <span className="muted">({formatBytes(file.size)})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {message.suggestedLeadIds.length > 0 && (
        <p className="muted">
          {translate('unfiled', 'suggested')}{' '}
          {message.suggestedLeadIds.map((id, index) => (
            <span key={id}>
              {index > 0 && ', '}
              <Link to={`/leads/${id}`}>#{id}</Link>
            </span>
          ))}
        </p>
      )}
      <form
        className="field-row"
        aria-label={translate('unfiled', 'fileNamed', { subject: message.subject })}
        onSubmit={(event) => {
          event.preventDefault()
          if (validTarget) void act(() => assignMessage(message.id, target))
        }}
      >
        <label className="field">
          <span className="field-label">{translate('unfiled', 'leadNumber')}</span>
          <input inputMode="numeric" value={leadId} onChange={(event) => setLeadId(event.target.value.trim())} />
        </label>
        <div className="settings-actions">
          <button type="submit" disabled={busy || !validTarget}>
            {translate('unfiled', 'file')}
          </button>
          {confirmDiscard ? (
            <>
              <button type="button" className="danger" disabled={busy} onClick={() => void act(() => discardMessage(message.id))}>
                {translate('unfiled', 'discardForGood')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirmDiscard(false)}>
                {translate('unfiled', 'keep')}
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => setConfirmDiscard(true)}>
              {translate('unfiled', 'discard')}
            </button>
          )}
        </div>
      </form>
    </li>
  )
}
