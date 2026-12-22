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
    <SettingsSection
      title="Saved replies"
      description="Answers people reuse at the desk. Use {{lead.name}} and the other stage email placeholders; in a chat with an anonymous visitor the name reads “there” and the rest come out empty."
    >
      {replies.data === undefined ? (
        replies.error === undefined ? (
          <p className="empty">Loading…</p>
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
      if (reply !== undefined) setStatus('Saved.')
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

  const label = reply === undefined ? 'New saved reply' : `Saved reply ${reply.title}`
  return (
    <form className="panel" aria-label={label} onSubmit={(event) => void save(event)}>
      <SettingsCard title={reply === undefined ? 'New saved reply' : reply.title}>
        <label className="field">
          <span className="field-label">Title</span>
          <input value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Text</span>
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
            {reply === undefined ? 'Add' : 'Save'}
          </button>
          {reply !== undefined && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void remove()}>
              Remove
            </button>
          )}
        </div>
      </SettingsCard>
    </form>
  )
}
