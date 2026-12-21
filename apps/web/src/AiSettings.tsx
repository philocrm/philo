import { useCallback, useState, type FormEvent } from 'react'
import { ApiError } from '@philo/sdk'
import {
  apiErrorMessage,
  fetchAiSettings,
  testAiSettings,
  updateAiSettings,
  type AiSettings as Settings,
} from './api.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

const AI_MESSAGES: Record<string, string> = {
  invalid_base_url: 'Enter the endpoint as a web address, such as https://api.openai.com/v1.',
  invalid_model: 'That model name is too long.',
  invalid_api_key: 'That key is too long, or has a line break in it.',
  invalid_daily_limit: 'The daily limit is a whole number from 0 to 100,000.',
  not_configured: 'Fill in an endpoint and a model, then save.',
  model_failed: 'The model did not answer.',
  limit_reached: "Today's AI limit is reached.",
  busy: 'A test is already running.',
}

export function aiErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = AI_MESSAGES[error.code]
    if (message !== undefined) return error.detail === undefined ? message : `${message} ${error.detail}`
  }
  return apiErrorMessage(error)
}

/**
 * The model endpoint — ADR-0033. Any OpenAI-compatible endpoint, hosted or on
 * this machine. Off by default; nothing is sent anywhere while it is off.
 */
export function AiSettings({ onSessionExpired }: { onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchAiSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  if (settings.data !== undefined) return <AiForm initial={settings.data} onSaved={settings.set} />
  return (
    <SettingsSection title="AI">
      {settings.error === undefined ? (
        <p className="empty">Loading…</p>
      ) : (
        <p className="notice notice-error" role="alert">
          {aiErrorMessage(settings.error)}
        </p>
      )}
    </SettingsSection>
  )
}

function AiForm({ initial, onSaved }: { initial: Settings; onSaved: (settings: Settings) => void }) {
  const [enabled, setEnabled] = useState(initial.enabled)
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl)
  const [model, setModel] = useState(initial.model)
  const [apiKey, setApiKey] = useState('')
  const [dailyLimit, setDailyLimit] = useState(String(initial.dailyLimit))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)

  const limit = Number(dailyLimit)
  const unsaved =
    enabled !== initial.enabled ||
    baseUrl.trim() !== initial.baseUrl ||
    model.trim() !== initial.model ||
    apiKey !== '' ||
    limit !== initial.dailyLimit

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const saved = await updateAiSettings({
        enabled,
        baseUrl,
        model,
        dailyLimit: limit,
        ...(apiKey === '' ? {} : { apiKey }),
      })
      onSaved(saved)
      setBaseUrl(saved.baseUrl)
      setApiKey('')
      setNotice('Saved.')
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function handleTest() {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const answer = await testAiSettings()
      setNotice(`The model answered: "${answer}"`)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection
      title="AI"
      description="Briefs, reply drafts and suggestions from a model you choose. Everything it writes is a proposal someone accepts. Off until you turn it on."
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {aiErrorMessage(error)}
        </p>
      )}
      {notice !== undefined && !unsaved && (
        <p className="notice notice-ok" role="status">
          {notice}
        </p>
      )}
      <form className="panel settings-cards" aria-label="AI" onSubmit={handleSave}>
        <SettingsCard
          title="Model endpoint"
          description="Any OpenAI-compatible endpoint: a hosted provider with a key, or a model on your own machine (Ollama, LM Studio, vLLM) with none."
        >
          <label className="field">
            <span className="field-label">Endpoint</span>
            <input
              type="url"
              value={baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Model</span>
            <input
              value={model}
              placeholder="the model name the endpoint expects"
              onChange={(event) => setModel(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">
              API key{initial.apiKeySet ? ' (stored; type to replace)' : ' (optional)'}
            </span>
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          <p className="hint">Changing the endpoint clears a stored key, so it is never sent somewhere new.</p>
        </SettingsCard>
        <SettingsCard
          title="Use"
          description={`Calls a day for the whole team. ${initial.usedToday} used so far today.`}
        >
          <label className="field">
            <span className="field-label">Daily limit</span>
            <input
              type="number"
              min={0}
              max={100000}
              step={1}
              value={dailyLimit}
              onChange={(event) => setDailyLimit(event.target.value)}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> Turn AI
            on
          </label>
          <p className="hint">
            A request carries one lead at a time. Fields marked "Not sent to AI" in a funnel's settings are always left
            out.
          </p>
        </SettingsCard>
        <div className="form-footer">
          <button
            type="button"
            className="secondary"
            disabled={busy || unsaved || initial.baseUrl === '' || initial.model === ''}
            onClick={() => void handleTest()}
          >
            Test connection
          </button>
          <button type="submit" disabled={busy || !unsaved}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </SettingsSection>
  )
}
