import { translate } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  createSavedReply,
  deleteSavedReply,
  fetchSavedReplies,
  savedReplyErrorMessage,
  updateSavedReply,
  type SavedReply,
} from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * Saved replies for the desk — ADR-0038. Everyone can use them; admins write
 * them. The text may use the same {{lead.name}} placeholders as stage emails.
 */
export function SavedReplies({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchSavedReplies(signal), [])
  const replies = useResource(load)
  useSessionGuard(replies.error, onSessionExpired)

  return (
    <SettingsSection title={translate('savedReplies', 'title')} description={translate('savedReplies', 'intro')}>
      {replies.data === undefined ? (
        replies.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(replies.error)}
          </p>
        )
      ) : (
        <div className="settings-cards">
          {replies.data.map((reply) => (
            <ReplyForm key={reply.id} reply={reply} onSaved={replies.refresh} />
          ))}
          <ReplyForm key={`new-${replies.data.length}`} onSaved={replies.refresh} />
        </div>
      )}
    </SettingsSection>
  )
}

function ReplyForm({ reply, onSaved }: { reply?: SavedReply; onSaved: () => void }) {
  const [title, setTitle] = useState(reply?.title ?? '')
  const [body, setBody] = useState(reply?.body ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      if (reply === undefined) await createSavedReply({ title, body })
      else await updateSavedReply(reply.id, { title, body })
      if (reply !== undefined) setStatus(translate('common', 'saved'))
      onSaved()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    if (reply === undefined) return
    setBusy(true)
    try {
      await deleteSavedReply(reply.id)
      onSaved()
    } catch (caught) {
      setError(caught)
      setBusy(false)
    }
  }

  const label =
    reply === undefined
      ? translate('savedReplies', 'newReply')
      : translate('savedReplies', 'named', { title: reply.title })
  return (
    <form className="panel" aria-label={label} onSubmit={(event) => void save(event)}>
      <SettingsCard title={reply === undefined ? translate('savedReplies', 'newReply') : reply.title}>
        <label className="field">
          <span className="field-label">{translate('savedReplies', 'titleField')}</span>
          <input value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">{translate('savedReplies', 'text')}</span>
          <textarea rows={4} maxLength={4000} value={body} onChange={(event) => setBody(event.target.value)} />
        </label>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {savedReplyErrorMessage(error)}
          </p>
        )}
        {status !== undefined && (
          <p className="notice" role="status">
            {status}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy}>
            {reply === undefined ? translate('savedReplies', 'add') : translate('common', 'save')}
          </button>
          {reply !== undefined && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void remove()}>
              {translate('common', 'remove')}
            </button>
          )}
        </div>
      </SettingsCard>
    </form>
  )
}
