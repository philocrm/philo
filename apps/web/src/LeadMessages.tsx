import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  apiErrorMessage,
  approveDraft,
  discardMessage,
  draftAiReply,
  fetchAiEnabled,
  fetchLeadMessages,
  importLeadEmail,
  saveAndApproveDraft,
  updateDraft,
  sendLeadMessage,
  MAX_MESSAGE_BODY_LENGTH,
  MAX_MESSAGE_SUBJECT_LENGTH,
  type LeadMessage,
} from './api.ts'
import { PreviewFrame } from './EmailTemplates.tsx'
import { aiRequestMessage } from './LeadBrief.tsx'
import { actorLabel, channelName, formatDateTime, sensitiveNotice } from './format.ts'
import { LeadChats } from './LeadChats.tsx'
import { useRefreshOn, useResource } from './useResource.ts'

const STATUS_LABELS: Record<LeadMessage['status'], TranslationKey<'messages'>> = {
  draft: 'stDraft',
  queued: 'stQueued',
  sent: 'stSent',
  failed: 'stFailed',
  received: 'stReceived',
  unmatched: 'stUnmatched',
}

/** How soon a queued message is looked at again, while one is on screen. */
const RECHECK_MS = 3_000

export interface LeadMessagesPanelProps {
  leadId: number
  /** The lead's address; without one there is nothing to write to. */
  email: string | null
  /** How many message events the lead's timeline holds, so a send recorded there shows here too. */
  version: number
  currentUserId: number
  people: ReadonlyMap<number, string> | undefined
}

/**
 * The lead's email thread and a box to write to them — ADR-0019, roadmap 5.2.
 * Plain text: what is typed is what is sent, with the funnel's sender name
 * and reply-to.
 */
export function LeadMessagesPanel({ leadId, email, version, currentUserId, people }: LeadMessagesPanelProps) {
  const load = useCallback((signal: AbortSignal) => fetchLeadMessages(leadId, signal), [leadId])
  const thread = useResource(load)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [open, setOpen] = useState<number | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [chatVersion, setChatVersion] = useState(0)

  const { refresh } = thread
  const loadAi = useCallback((signal: AbortSignal) => fetchAiEnabled(signal), [])
  const ai = useResource(loadAi)
  const [instruction, setInstruction] = useState('')
  const [aiError, setAiError] = useState<unknown>(undefined)

  /** ADR-0033: the model's reply goes to the approval queue, never straight out. */
  async function handleAiDraft() {
    if (busy) return
    setBusy(true)
    setAiError(undefined)
    setNotice(undefined)
    try {
      await draftAiReply(leadId, instruction)
      setInstruction('')
      setNotice(translate('messages', 'aiDraftSaved'))
      refresh()
    } catch (caught) {
      setAiError(caught)
    } finally {
      setBusy(false)
    }
  }
  useRefreshOn(version, refresh)

  const data = thread.data
  const messages = data?.messages ?? []
  const pending = messages.some((message) => message.status === 'queued')
  // A queued message settles within a moment; look again until it has, a failed look included.
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(refresh, RECHECK_MS)
    return () => clearTimeout(timer)
  }, [pending, data, thread.error, refresh])

  /** A .eml from the person's mail client, filed with its own date — roadmap 5.5. */
  async function handleImport(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (file === undefined || busy) return
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const result = await importLeadEmail(leadId, file)
      const count = result.messages.length
      setNotice(
        count === 0
          ? translate('messages', 'alreadyHere')
          : translate('messages', 'imported', {
              what: translate('messages', 'importedCount', { count }),
              dropped:
                result.dropped.length > 0
                  ? translate('messages', 'droppedFit', { count: result.dropped.length })
                  : '',
            }),
      )
      refresh()
    } catch (caught) {
      setError(caught)
    } finally {
      input.value = ''
      setBusy(false)
    }
  }

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || subject.trim() === '' || body.trim() === '') return
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const stored = await sendLeadMessage(leadId, { subject, body })
      // Cleared only once it is stored, so a refusal keeps what was typed.
      setSubject('')
      setBody('')
      // This funnel holds email for approval — ADR-0019.
      if (stored.status === 'draft') setNotice(translate('messages', 'savedDraft'))
      refresh()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel lead-messages">
      <h2>{translate('messages', 'email')}</h2>
      {email === null ? (
        <p className="hint">{translate('messages', 'noAddress')}</p>
      ) : (
        <form className="message-form" aria-label={translate('messages', 'write')} onSubmit={handleSend}>
          <p className="hint">
            {translate('messages', 'to')} <strong>{email}</strong>
            {translate('messages', 'toNote')}
          </p>
          <label className="field">
            <span className="field-label">{translate('messages', 'subject')}</span>
            <input
              value={subject}
              maxLength={MAX_MESSAGE_SUBJECT_LENGTH}
              onChange={(event) => setSubject(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('messages', 'message')}</span>
            <textarea
              value={body}
              rows={6}
              maxLength={MAX_MESSAGE_BODY_LENGTH}
              onChange={(event) => setBody(event.target.value)}
            />
          </label>
          {error !== undefined && (
            <p className="notice notice-error" role="alert">
              {apiErrorMessage(error)}
            </p>
          )}
          {notice !== undefined && (
            <p className="notice notice-ok" role="status">
              {notice}
            </p>
          )}
          <div className="settings-actions">
            <button type="submit" disabled={busy || subject.trim() === '' || body.trim() === ''}>
              {busy ? translate('messages', 'sending') : translate('messages', 'send')}
            </button>
          </div>
          {ai.data === true && (
            <div className="ai-draft">
              <label className="field">
                <span className="field-label">{translate('messages', 'aiAsk')}</span>
                <input
                  value={instruction}
                  maxLength={500}
                  placeholder={translate('messages', 'aiPlaceholder')}
                  onChange={(event) => setInstruction(event.target.value)}
                />
              </label>
              <button type="button" className="secondary" disabled={busy} onClick={() => void handleAiDraft()}>
                {translate('messages', 'draftAi')}
              </button>
              {aiError !== undefined && (
                <p className="notice notice-error" role="alert">
                  {aiRequestMessage(aiError)}
                </p>
              )}
            </div>
          )}
        </form>
      )}

      <LeadChats
        leadId={leadId}
        version={version + chatVersion}
        onSent={() => {
          setChatVersion((current) => current + 1)
          refresh()
        }}
      />

      <label className="field import-email">
        <span className="field-label">{translate('messages', 'importEml')}</span>
        <input type="file" accept=".eml,message/rfc822" disabled={busy} onChange={(event) => void handleImport(event)} />
        <span className="hint">
          {translate('messages', 'importHint')}
        </span>
      </label>
      {email === null && error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
      {email === null && notice !== undefined && (
        <p className="notice notice-ok" role="status">
          {notice}
        </p>
      )}

      {thread.error !== undefined && thread.data === undefined ? (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(thread.error)}
        </p>
      ) : messages.length === 0 ? (
        thread.data === undefined ? null : <p className="empty">{translate('messages', 'none')}</p>
      ) : (
        <ol className="message-list">
          {messages.map((message) => (
            <li key={message.id} className={`message message-${message.status}`}>
              <button
                type="button"
                className="message-head link-button"
                aria-expanded={open === message.id}
                onClick={() => setOpen(open === message.id ? undefined : message.id)}
              >
                <span className="message-subject">
                  {message.channel !== 'email'
                    ? translate('messages', 'channelMessage', { channel: channelLabel(message.channel) })
                    : message.subject === ''
                      ? translate('messages', 'noSubject')
                      : message.subject}
                </span>
                <span className="muted">
                  {message.kind === 'imported'
                    ? translate('messages', message.direction === 'in' ? 'importedFrom' : 'importedSentBy', {
                        from: message.from || translate('messages', 'unknownSender'),
                      })
                    : message.direction === 'in'
                      ? translate('messages', message.auto ? 'autoReplyFrom' : 'replyFrom', { from: message.from })
                      : `${translate('messages', STATUS_LABELS[message.status])} · ${actorLabel(
                          message.actor,
                          currentUserId,
                          people,
                        )}`}{' '}
                  · {formatDateTime(message.sentAt ?? message.createdAt)}
                </span>
              </button>
              {sensitiveNotice(message.flags) !== undefined && (
                <p className="notice notice-warn">{sensitiveNotice(message.flags)}</p>
              )}
              {message.flags.includes('unverified') && (
                <p className="notice notice-warn">
                  {translate('messages', 'dmarc')}
                </p>
              )}
              {message.flags.includes('unsplit') && (
                <p className="hint">
                  {translate('messages', 'forwardWhole')}
                </p>
              )}
              {message.status === 'failed' && message.lastError !== null && (
                <p className="notice notice-error">{translate('messages', 'gaveUp', { count: message.attempts, error: message.lastError ?? '' })}</p>
              )}
              {message.status === 'draft' ? (
                <DraftControls message={message} onChanged={refresh} />
              ) : open === message.id &&
                (message.bodyHtml === null ? (
                  <p className="message-body">{message.bodyText}</p>
                ) : (
                  <PreviewFrame html={message.bodyHtml} title={translate('messages', 'previewTitle', { subject: message.subject })} />
                ))}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

interface DraftControlsProps {
  message: LeadMessage
  onChanged: () => void
}

/**
 * A draft waiting for approval — ADR-0019: anyone edits it, discards it, or
 * approves it, which sends it. Approving is a person's act; agents only draft.
 */
export function DraftControls({ message, onChanged }: DraftControlsProps) {
  const [subject, setSubject] = useState(message.subject)
  const [body, setBody] = useState(message.bodyText)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const changed = subject !== message.subject || body !== message.bodyText

  async function act(work: () => Promise<unknown>) {
    setBusy(true)
    setError(undefined)
    try {
      await work()
      onChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="message-form"
      aria-label={translate('messages', 'draftNamed', { subject: message.subject })}
      onSubmit={(event) => {
        event.preventDefault()
        void act(() =>
          changed
            ? saveAndApproveDraft(message, body === message.bodyText ? { subject } : { subject, body })
            : approveDraft(message.id, message.draftHash ?? ''),
        )
      }}
    >
      <p className="hint">
        {translate('messages', 'draftTo')} <strong>{message.to}</strong>.{' '}
        {message.bodyHtml === null ? '' : `${translate('messages', 'editingPlain')} `}
        {translate('messages', 'approvingSends')}
      </p>
      <label className="field">
        <span className="field-label">{translate('messages', 'subject')}</span>
        <input value={subject} maxLength={MAX_MESSAGE_SUBJECT_LENGTH} onChange={(event) => setSubject(event.target.value)} />
      </label>
      {message.bodyHtml !== null && body === message.bodyText ? (
        <PreviewFrame html={message.bodyHtml} title={translate('messages', 'previewTitle', { subject: message.subject })} />
      ) : null}
      <label className="field">
        <span className="field-label">{translate('messages', 'message')}</span>
        <textarea value={body} rows={6} maxLength={MAX_MESSAGE_BODY_LENGTH} onChange={(event) => setBody(event.target.value)} />
      </label>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
      <div className="settings-actions">
        <button type="submit" disabled={busy || subject.trim() === '' || body.trim() === ''}>
          {translate('messages', 'approve')}
        </button>
        <button
          type="button"
          disabled={busy || !changed}
          onClick={() => void act(() => updateDraft(message.id, body === message.bodyText ? { subject } : { subject, body }))}
        >
          {translate('messages', 'saveDraft')}
        </button>
        <button type="button" disabled={busy} onClick={() => void act(() => discardMessage(message.id))}>
          {translate('messages', 'discard')}
        </button>
      </div>
    </form>
  )
}

/** `Telegram message`, not `telegram message`. */
function channelLabel(channel: string): string {
  const name = channelName(channel)
  return name.charAt(0).toUpperCase() + name.slice(1)
}
