import { useCallback, useState, type FormEvent } from 'react'
import { translate, useLanguage, useT } from './i18n/index.ts'
import { ApiError } from '@philo/sdk'
import {
  addPasskey,
  confirmTotp,
  fetchPasskeys,
  fetchSecondFactor,
  fetchSecuritySettings,
  peopleErrorMessage,
  regenerateRecoveryCodes,
  removeSecondFactor,
  startTotp,
  passkeyOptions,
  removePasskey,
  updateSecuritySettings,
  type TotpEnrollment,
} from './api.ts'
import { createPasskey, passkeysSupported } from './webauthn.ts'
import { SettingsCard, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

type Step =
  | { kind: 'idle' }
  | { kind: 'password' }
  | { kind: 'scan'; enrollment: TotpEnrollment }
  | { kind: 'codes'; codes: string[] }
  | { kind: 'confirm'; action: 'regenerate' | 'remove' }

/**
 * Two-step sign-in — ADR-0039, roadmap 18.3: a code from an authenticator
 * app after the password, with recovery codes for a lost phone. Each person
 * sets up their own; an admin can require it for everyone.
 */
export function TwoStepSignIn({ isAdmin, onSessionExpired }: { isAdmin: boolean; onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchSecondFactor(signal), [])
  const status = useResource(load)
  useSessionGuard(status.error, onSessionExpired)
  const [step, setStep] = useState<Step>({ kind: 'idle' })
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  const managed = status.error instanceof ApiError && status.error.code === 'managed_by_idp'
  const t = useT('twoStep')

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await work()
      setValue('')
    } catch (caught: unknown) {
      setError(peopleErrorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (step.kind === 'password') {
      void run(async () => setStep({ kind: 'scan', enrollment: await startTotp(value) }))
    } else if (step.kind === 'scan') {
      void run(async () => {
        setStep({ kind: 'codes', codes: await confirmTotp(value) })
        status.refresh()
      })
    } else if (step.kind === 'confirm' && step.action === 'regenerate') {
      void run(async () => setStep({ kind: 'codes', codes: await regenerateRecoveryCodes(value) }))
    } else if (step.kind === 'confirm') {
      void run(async () => {
        await removeSecondFactor(value)
        setStep({ kind: 'idle' })
        status.refresh()
      })
    }
  }

  const field = (label: string, type: 'password' | 'code') => (
    <form onSubmit={submit}>
      <label className="field">
        <span className="field-label">{label}</span>
        <input
          type={type === 'password' ? 'password' : 'text'}
          autoComplete={type === 'password' ? 'current-password' : 'one-time-code'}
          value={value}
          required
          autoFocus
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <div className="row-actions">
        <button type="submit" disabled={busy || value.trim() === ''}>
          {translate('common', 'continue')}
        </button>
        <button type="button" onClick={() => setStep({ kind: 'idle' })}>
          {translate('common', 'cancel')}
        </button>
      </div>
    </form>
  )

  return (
    <SettingsSection
      title={t('title')}
      description={t('description')}
    >
      {managed ? (
        <p className="notice">{t('managed')}</p>
      ) : status.data === undefined ? (
        status.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(status.error)}
          </p>
        )
      ) : (
        <div className="panel settings-cards">
          <SettingsCard title={t('appTitle')}>
            {error !== undefined && (
              <p className="notice notice-error" role="alert">
                {error}
              </p>
            )}
            {step.kind === 'codes' ? (
              <>
                <p>{t('saveCodes')}</p>
                <ul className="recovery-codes" aria-label={t('recoveryCodes')}>
                  {step.codes.map((code) => (
                    <li key={code}>
                      <code>{code}</code>
                    </li>
                  ))}
                </ul>
                <button type="button" onClick={() => setStep({ kind: 'idle' })}>
                  {t('savedThem')}
                </button>
              </>
            ) : step.kind === 'scan' ? (
              <>
                <p>{t('scan')}</p>
                {/* Server-made SVG of the setup link: no markup from anyone else. */}
                <div className="totp-qr" dangerouslySetInnerHTML={{ __html: step.enrollment.qrSvg }} />
                <p>
                  <code>{step.enrollment.secret}</code>
                </p>
                {field(t('codeFromApp'), 'code')}
              </>
            ) : status.data.totp ? (
              <>
                <p>{t('on', { count: status.data.recoveryCodesLeft })}</p>
                {step.kind === 'confirm' ? (
                  field(t('codeOrRecovery'), 'code')
                ) : (
                  <div className="row-actions">
                    <button type="button" onClick={() => setStep({ kind: 'confirm', action: 'regenerate' })}>
                      {t('newCodes')}
                    </button>
                    {(!status.data.required || status.data.passkeys > 0) && (
                      <button type="button" onClick={() => setStep({ kind: 'confirm', action: 'remove' })}>
                        {t('turnOff')}
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : step.kind === 'password' ? (
              field(translate('common', 'yourPassword'), 'password')
            ) : (
              <>
                <p>{t('off')}</p>
                <button type="button" onClick={() => setStep({ kind: 'password' })}>
                  {t('turnOn')}
                </button>
              </>
            )}
          </SettingsCard>
          <PasskeysCard
            required={status.data.required}
            hasApp={status.data.totp}
            recoveryCodesLeft={status.data.recoveryCodesLeft}
            onChange={status.refresh}
          />
          {isAdmin && <RequireForEveryone hasOwn={status.data.totp || status.data.passkeys > 0} />}
        </div>
      )}
    </SettingsSection>
  )
}

/**
 * Passkeys — ADR-0039. A passkey stands in for the app code after the
 * password, and on its own when the device checks who is holding it.
 */
function PasskeysCard({
  required,
  hasApp,
  recoveryCodesLeft,
  onChange,
}: {
  required: boolean
  hasApp: boolean
  recoveryCodesLeft: number
  onChange: () => void
}) {
  const load = useCallback((signal: AbortSignal) => fetchPasskeys(signal), [])
  const keys = useResource(load)
  const [adding, setAdding] = useState(false)
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [codes, setCodes] = useState<string[] | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const t = useT('twoStep')
  const language = useLanguage()

  if (!passkeysSupported()) {
    return (
      <SettingsCard title={t('passkeysTitle')}>
        <p className="hint">{t('passkeysUnsupported')}</p>
      </SettingsCard>
    )
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      const answer = await createPasskey(await passkeyOptions(password))
      if (answer === undefined) return
      const added = await addPasskey(answer, name.trim() || t('passkeyDefaultName'))
      setAdding(false)
      setPassword('')
      setName('')
      if (added.recoveryCodes !== null) setCodes(added.recoveryCodes)
      keys.refresh()
      onChange()
    } catch (caught: unknown) {
      // The device's own refusal (cancelled, timed out) is a DOMException.
      setError(caught instanceof DOMException ? t('passkeyNotMade') : peopleErrorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: number) => {
    setError(undefined)
    try {
      await removePasskey(id)
      keys.refresh()
      onChange()
    } catch (caught: unknown) {
      setError(peopleErrorMessage(caught))
    }
  }

  const list = keys.data ?? []
  const last = list.length === 1 && !hasApp && required
  return (
    <SettingsCard title={t('passkeysTitle')} description={t('passkeysDescription')}>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      {codes !== undefined ? (
        <>
          <p>{t('saveCodesPasskey')}</p>
          <ul className="recovery-codes" aria-label={t('recoveryCodes')}>
            {codes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setCodes(undefined)}>
            {t('savedThem')}
          </button>
        </>
      ) : (
        <>
          {list.length > 0 && (
            <ul className="passkey-list" aria-label={t('yourPasskeys')}>
              {list.map((key) => (
                <li key={key.id}>
                  <span>
                    <strong>{key.name}</strong>
                    <span className="hint">
                      {' '}
                      {key.lastUsedAt === null
                        ? t('notUsed')
                        : t('lastUsed', { date: new Date(key.lastUsedAt).toLocaleDateString(language) })}
                    </span>
                  </span>
                  {!last && (
                    <button type="button" onClick={() => void remove(key.id)}>
                      {translate('common', 'remove')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!hasApp && list.length > 0 && (
            <p className="hint">{t('codesLeft', { count: recoveryCodesLeft })}</p>
          )}
          {adding ? (
            <form onSubmit={(event) => void add(event)}>
              <label className="field">
                <span className="field-label">{t('passkeyName')}</span>
                <input
                  value={name}
                  placeholder={t('passkeyNamePlaceholder')}
                  maxLength={60}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">{translate('common', 'yourPassword')}</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  required
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <div className="row-actions">
                <button type="submit" disabled={busy || password === ''}>
                  {translate('common', 'continue')}
                </button>
                <button type="button" onClick={() => setAdding(false)}>
                  {translate('common', 'cancel')}
                </button>
              </div>
            </form>
          ) : (
            <button type="button" onClick={() => setAdding(true)}>
              {t('addPasskey')}
            </button>
          )}
        </>
      )}
    </SettingsCard>
  )
}

function RequireForEveryone({ hasOwn }: { hasOwn: boolean }) {
  const load = useCallback((signal: AbortSignal) => fetchSecuritySettings(signal), [])
  const settings = useResource(load)
  const [error, setError] = useState<string | undefined>(undefined)
  const t = useT('twoStep')
  const toggle = async (requireSecondFactor: boolean) => {
    setError(undefined)
    try {
      settings.set(await updateSecuritySettings({ requireSecondFactor }))
    } catch (caught: unknown) {
      setError(peopleErrorMessage(caught))
    }
  }
  if (settings.data === undefined) return null
  return (
    <SettingsCard
      title={t('everyoneTitle')}
      description={t('everyoneDescription')}
    >
      <label className="check">
        <input
          type="checkbox"
          checked={settings.data.requireSecondFactor}
          disabled={!hasOwn && !settings.data.requireSecondFactor}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span>{t('require')}</span>
      </label>
      {!hasOwn && <p className="hint">{t('ownFirst')}</p>}
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </SettingsCard>
  )
}
