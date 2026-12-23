import { translate, type TranslationKey } from './i18n/index.ts'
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

const AI_MESSAGES: Record<string, TranslationKey<'ai'>> = {
  invalid_base_url: 'badEndpoint',
  invalid_model: 'modelLong',
  invalid_api_key: 'keyBad',
  invalid_daily_limit: 'limitBad',
  not_configured: 'fillFirst',
  model_failed: 'noAnswer',
  limit_reached: 'limitReached',
  busy: 'testRunning',
  ai_locked: 'locked',
}

export function aiErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const key = AI_MESSAGES[error.code]
    const message = key === undefined ? undefined : translate('ai', key)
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
    <SettingsSection title={translate('ai', 'title')}>
      {settings.error === undefined ? (
        <p className="empty">{translate('common', 'loading')}</p>
      ) : settings.error instanceof ApiError && settings.error.code === 'ai_locked' ? (
        <p className="notice" role="status">
          {translate('ai', 'locked')}
        </p>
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
      setNotice(translate('common', 'saved'))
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
      setNotice(translate('ai', 'answered', { answer }))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsSection title={translate('ai', 'title')} description={translate('ai', 'intro')}>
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
      <form className="panel settings-cards" aria-label={translate('ai', 'title')} onSubmit={handleSave}>
        <SettingsCard title={translate('ai', 'endpointTitle')} description={translate('ai', 'endpointHint')}>
          <label className="field">
            <span className="field-label">{translate('ai', 'endpoint')}</span>
            <input
              type="url"
              value={baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('ai', 'model')}</span>
            <input
              value={model}
              placeholder={translate('ai', 'modelHint')}
              onChange={(event) => setModel(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">
              {initial.apiKeySet ? translate('ai', 'apiKeyStored') : translate('ai', 'apiKeyOptional')}
            </span>
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          <p className="hint">{translate('ai', 'keyCleared')}</p>
        </SettingsCard>
        <SettingsCard
          title={translate('ai', 'use')}
          description={translate('ai', 'callsADay', { used: initial.usedToday })}
        >
          <label className="field">
            <span className="field-label">{translate('ai', 'limit')}</span>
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
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />{' '}
            {translate('ai', 'turnOn')}
          </label>
          <p className="hint">{translate('ai', 'oneLead')}</p>
        </SettingsCard>
        <div className="form-footer">
          <button
            type="button"
            className="secondary"
            disabled={busy || unsaved || initial.baseUrl === '' || initial.model === ''}
            onClick={() => void handleTest()}
          >
            {translate('ai', 'test')}
          </button>
          <button type="submit" disabled={busy || !unsaved}>
            {busy ? translate('common', 'saving') : translate('common', 'save')}
          </button>
        </div>
      </form>
    </SettingsSection>
  )
}
