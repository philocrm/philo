import { useCallback, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  chatErrorMessage,
  fetchChatSettings,
  updateChatSettings,
  type ChatSettings as Settings,
} from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

const ANSWER_POLICY: { value: Settings['answerPolicy']; label: string }[] = [
  { value: 'people', label: 'People only' },
  { value: 'ai_draft', label: 'People, with AI suggesting replies' },
  { value: 'ai_live', label: 'AI answers first and hands off to a person' },
]

const ASK_CONTACT: { value: Settings['askContact']; label: string }[] = [
  { value: 'after_first', label: 'After their first message' },
  { value: 'before', label: 'Before they can write' },
  { value: 'never', label: 'Never: people ask in the chat' },
]

/**
 * The chat widget on the business's website — ADR-0038. A visitor writes; once
 * they leave an email or phone they become a lead and the chat moves onto it.
 */
export function ChatSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchChatSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  return (
    <SettingsSection
      title="Website chat"
      description="A chat button on your website. Visitors write to you here; once they leave an email or phone number they become a lead, and the chat moves onto the lead."
    >
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">Loading…</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(settings.error)}
          </p>
        )
      ) : (
        <ChatForm initial={settings.data} onSaved={settings.set} />
      )}
    </SettingsSection>
  )
}

function ChatForm({ initial, onSaved }: { initial: Settings; onSaved: (settings: Settings) => void }) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [origins, setOrigins] = useState(initial.origins.join('\n'))
  const [greeting, setGreeting] = useState(initial.greeting)
  const [askContact, setAskContact] = useState(initial.askContact)
  const [days, setDays] = useState(String(initial.retentionDays))
  const [policy, setPolicy] = useState(initial.answerPolicy)
  const [notes, setNotes] = useState(initial.aiNotes)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const saved = await updateChatSettings({
        enabled,
        origins: origins
          .split(/\s+/)
          .map((line) => line.trim())
          .filter((line) => line !== ''),
        greeting,
        askContact,
        retentionDays: Number(days),
        answerPolicy: policy,
        aiNotes: notes,
      })
      onSaved(saved)
      setOrigins(saved.origins.join('\n'))
      setStatus(saved.enabled ? 'Saved. The chat button shows on your sites.' : 'Saved. Chat is off.')
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function copyTag() {
    try {
      await navigator.clipboard.writeText(initial.scriptTag)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <form className="panel settings-cards" aria-label="Website chat" onSubmit={(event) => void handleSubmit(event)}>
      <SettingsCard
        title="Script"
        description="Paste this on every page that should show the chat button, before </body>."
      >
        <pre className="tracking-tag">
          <code>{initial.scriptTag}</code>
        </pre>
        <div className="settings-actions">
          <button type="button" className="secondary" onClick={() => void copyTag()}>
            {copied ? 'Copied' : 'Copy the script tag'}
          </button>
        </div>
      </SettingsCard>
      <SettingsCard title="Chat" description="The button answers only on the sites listed here.">
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>Show the chat button</span>
        </label>
        <label className="field">
          <span className="field-label">Your sites, one per line (empty: the website tracking sites)</span>
          <textarea
            rows={3}
            value={origins}
            placeholder="https://www.example.com"
            onChange={(event) => setOrigins(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Greeting</span>
          <input
            value={greeting}
            maxLength={300}
            placeholder="Hi! How can we help?"
            onChange={(event) => setGreeting(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Ask for a name and email or phone</span>
          <select value={askContact} onChange={(event) => setAskContact(event.target.value as Settings['askContact'])}>
            {ASK_CONTACT.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Keep chats with people who never became leads for (days)</span>
          <input type="number" min={1} max={90} value={days} onChange={(event) => setDays(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Who answers</span>
          <select value={policy} onChange={(event) => setPolicy(event.target.value as Settings['answerPolicy'])}>
            {ANSWER_POLICY.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {policy !== 'people' && (
          <>
            <p className="muted">
              The AI uses the model under Settings → AI. It answers only from the notes below, your saved replies and
              booking links, never from a lead&apos;s details. In &quot;answers first&quot;, it hands the chat to a person
              when it isn&apos;t sure, when the visitor asks for one, or after six answers, and stops once anyone
              replies.
            </p>
            <label className="field">
              <span className="field-label">What the AI may answer from</span>
              <textarea
                rows={5}
                maxLength={4000}
                value={notes}
                placeholder="Opening hours, prices, service area, policies…"
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>
          </>
        )}
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {chatErrorMessage(error)}
          </p>
        )}
        {status !== undefined && (
          <p className="notice" role="status">
            {status}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy}>
            Save
          </button>
        </div>
      </SettingsCard>
    </form>
  )
}
