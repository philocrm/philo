import { translate } from './i18n/index.ts'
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
  { value: 'people', label: translate('chatSettings', 'people') },
  { value: 'ai_draft', label: translate('chatSettings', 'aiDraft') },
  { value: 'ai_live', label: translate('chatSettings', 'aiLive') },
]

const ASK_CONTACT: { value: Settings['askContact']; label: string }[] = [
  { value: 'after_first', label: translate('chatSettings', 'askAfter') },
  { value: 'before', label: translate('chatSettings', 'askBefore') },
  { value: 'never', label: translate('chatSettings', 'askNever') },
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
      title={translate('chatSettings', 'title')}
      description={translate('chatSettings', 'intro')}
    >
      {settings.data === undefined ? (
        settings.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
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
      setStatus(saved.enabled ? translate('chatSettings', 'savedOn') : translate('chatSettings', 'savedOff'))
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
    <form className="panel settings-cards" aria-label={translate('chatSettings', 'title')} onSubmit={(event) => void handleSubmit(event)}>
      <SettingsCard
        title={translate('chatSettings', 'script')}
        description={translate('chatSettings', 'paste')}
      >
        <pre className="tracking-tag">
          <code>{initial.scriptTag}</code>
        </pre>
        <div className="settings-actions">
          <button type="button" className="secondary" onClick={() => void copyTag()}>
            {copied ? translate('chatSettings', 'copied') : translate('chatSettings', 'copy')}
          </button>
        </div>
      </SettingsCard>
      <SettingsCard title={translate('chatSettings', 'chat')} description={translate('chatSettings', 'sitesHint')}>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{translate('chatSettings', 'show')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('chatSettings', 'sites')}</span>
          <textarea
            rows={3}
            value={origins}
            placeholder="https://www.example.com"
            onChange={(event) => setOrigins(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('chatSettings', 'greeting')}</span>
          <input
            value={greeting}
            maxLength={300}
            placeholder={translate('chatSettings', 'greetingExample')}
            onChange={(event) => setGreeting(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('chatSettings', 'askContact')}</span>
          <select value={askContact} onChange={(event) => setAskContact(event.target.value as Settings['askContact'])}>
            {ASK_CONTACT.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">{translate('chatSettings', 'keepDays')}</span>
          <input type="number" min={1} max={90} value={days} onChange={(event) => setDays(event.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">{translate('chatSettings', 'whoAnswers')}</span>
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
              {translate('chatSettings', 'aiHint')}
            </p>
            <label className="field">
              <span className="field-label">{translate('chatSettings', 'notes')}</span>
              <textarea
                rows={5}
                maxLength={4000}
                value={notes}
                placeholder={translate('chatSettings', 'notesExample')}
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
            {translate('common', 'save')}
          </button>
        </div>
      </SettingsCard>
    </form>
  )
}
