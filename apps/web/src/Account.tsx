import { useCallback, useState, type FormEvent } from 'react'
import { LANGUAGE_NAMES, LANGUAGES, setLanguage, translate, useT, type Language } from './i18n/index.ts'
import {
  changePassword,
  fetchAccount,
  peopleErrorMessage,
  updateAccount,
  MAX_PERSON_NAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  type Account as AccountRecord,
  type AccountPatch,
} from './api.ts'
import { syncPushSubscription } from './push.ts'
import { SettingsCard } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export interface AccountProps {
  /** Your name or email changed: the account menu shows the new one. */
  onAccountChanged: (account: AccountRecord) => void
  onSessionExpired: () => void
}

const ROLE_TEXT = { admin: 'roleAdmin', user: 'roleUser' } as const

/** Your own account — ADR-0012: name, email and password, and which role you hold. */
export function Account({ onAccountChanged, onSessionExpired }: AccountProps) {
  const load = useCallback((signal: AbortSignal) => fetchAccount(signal), [])
  const account = useResource(load)
  useSessionGuard(account.error, onSessionExpired)
  const t = useT('account')

  const saved = (next: AccountRecord) => {
    account.set(next)
    onAccountChanged(next)
  }

  return (
    <section className="screen screen-narrow">
      <header className="screen-head">
        <h1>{t('title')}</h1>
      </header>
      {account.data === undefined ? (
        account.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(account.error)}
          </p>
        )
      ) : (
        <>
          <p className="muted">{t(ROLE_TEXT[account.data.role])}</p>
          <ProfileForm initial={account.data} onSaved={saved} onSessionExpired={onSessionExpired} />
          <DigestSwitch initial={account.data} onSaved={saved} onSessionExpired={onSessionExpired} />
          <LanguagePicker initial={account.data} onSaved={saved} onSessionExpired={onSessionExpired} />
          {!account.data.managedByIdp && <PasswordForm onSessionExpired={onSessionExpired} />}
        </>
      )}
    </section>
  )
}

/**
 * Your own switch for the daily follow-up digest — ADR-0017. Saved as soon as
 * it is flipped; it turns off both the email and the push.
 */
function DigestSwitch({ initial, onSaved, onSessionExpired }: ProfileFormProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(error, onSessionExpired)
  const t = useT('account')

  async function handleChange(followUpDigest: boolean) {
    setBusy(true)
    setError(undefined)
    try {
      onSaved(await updateAccount({ followUpDigest }))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel settings-cards">
      <SettingsCard
        title={t('digestTitle')}
        description={t('digestDescription')}
      >
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(error)}
          </p>
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={initial.followUpDigest}
            disabled={busy}
            onChange={(event) => void handleChange(event.target.checked)}
          />
          <span>{t('digestSwitch')}</span>
        </label>
      </SettingsCard>
    </div>
  )
}

/** Your own language — ADR-0040. Applied at once, then saved on the account for your other devices. */
function LanguagePicker({ initial, onSaved, onSessionExpired }: ProfileFormProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(error, onSessionExpired)
  const t = useT('account')

  async function handleChange(raw: string) {
    const language = raw === '' ? null : (raw as Language)
    setBusy(true)
    setError(undefined)
    try {
      await setLanguage(language)
      onSaved(await updateAccount({ language }))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel settings-cards">
      <SettingsCard title={t('languageTitle')} description={t('languageDescription')}>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(error)}
          </p>
        )}
        <label className="field">
          <span className="field-label">{t('languageTitle')}</span>
          <select
            value={initial.language ?? ''}
            disabled={busy}
            onChange={(event) => void handleChange(event.target.value)}
          >
            <option value="">{t('languageBrowser')}</option>
            {LANGUAGES.map((language) => (
              <option key={language} value={language} lang={language}>
                {LANGUAGE_NAMES[language]}
              </option>
            ))}
          </select>
        </label>
      </SettingsCard>
    </div>
  )
}

interface ProfileFormProps {
  /** What the server holds now: the boxes start from it and are compared against it. */
  initial: AccountRecord
  onSaved: (account: AccountRecord) => void
  onSessionExpired: () => void
}

function ProfileForm({ initial, onSaved, onSessionExpired }: ProfileFormProps) {
  const [name, setName] = useState(initial.name ?? '')
  const [email, setEmail] = useState(initial.email)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  useSessionGuard(error, onSessionExpired)
  const t = useT('account')

  const nameChanged = name.trim() !== (initial.name ?? '')
  const emailChanged = !initial.managedByIdp && email.trim().toLowerCase() !== initial.email
  const ready = (nameChanged || emailChanged) && (!emailChanged || password !== '')

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || busy) return
    const patch: AccountPatch = {}
    if (nameChanged) patch.name = name.trim() === '' ? null : name.trim()
    if (emailChanged) {
      patch.email = email.trim()
      patch.currentPassword = password
    }
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    updateAccount(patch).then(
      (next) => {
        setBusy(false)
        setStatus(translate('common', 'saved'))
        setName(next.name ?? '')
        setEmail(next.email)
        // Spent: it is not left sitting in the box.
        setPassword('')
        onSaved(next)
      },
      (caught: unknown) => {
        setBusy(false)
        setError(caught)
      },
    )
  }

  return (
    <>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {peopleErrorMessage(error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}
      <form className="panel settings-cards" aria-label={t('detailsForm')} onSubmit={handleSubmit}>
        <SettingsCard
          title={t('detailsTitle')}
          description={initial.managedByIdp ? t('detailsManaged') : t('detailsOwn')}
        >
          <label className="field">
            <span className="field-label">{t('name')}</span>
            <input
              value={name}
              autoComplete="name"
              maxLength={MAX_PERSON_NAME_LENGTH}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('email')}</span>
            <input
              type="email"
              value={email}
              autoComplete="email"
              readOnly={initial.managedByIdp}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          {emailChanged && (
            <div className="field">
              <label className="field-label" htmlFor="account-email-password">
                {t('password')}
              </label>
              <input
                id="account-email-password"
                type="password"
                value={password}
                autoComplete="current-password"
                onChange={(event) => setPassword(event.target.value)}
              />
              <span className="hint">{t('confirmEmailHint')}</span>
            </div>
          )}
        </SettingsCard>
        <div className="form-footer">
          <button type="submit" disabled={busy || !ready}>
            {busy ? translate('common', 'saving') : translate('common', 'save')}
          </button>
        </div>
      </form>
    </>
  )
}

function PasswordForm({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [mismatch, setMismatch] = useState(false)
  const [done, setDone] = useState(false)
  useSessionGuard(error, onSessionExpired)
  const t = useT('account')

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setError(undefined)
    setDone(false)
    if (next !== repeat) {
      setMismatch(true)
      return
    }
    setMismatch(false)
    setBusy(true)
    changePassword(current, next).then(
      () => {
        // The change deleted every device of the account, this one included.
        void syncPushSubscription()
        setBusy(false)
        setDone(true)
        setCurrent('')
        setNext('')
        setRepeat('')
      },
      (caught: unknown) => {
        setBusy(false)
        setError(caught)
      },
    )
  }

  return (
    <>
      {(error !== undefined || mismatch) && (
        <p className="notice notice-error" role="alert">
          {mismatch ? t('passwordMismatch') : peopleErrorMessage(error)}
        </p>
      )}
      {done && (
        <p className="notice notice-ok" role="status">
          {t('passwordChanged')}
        </p>
      )}
      <form className="panel settings-cards" aria-label={t('passwordForm')} onSubmit={handleSubmit}>
        <SettingsCard title={t('passwordTitle')} description={t('passwordDescription', { min: MIN_PASSWORD_LENGTH })}>
          <label className="field">
            <span className="field-label">{t('currentPassword')}</span>
            <input
              type="password"
              name="current-password"
              value={current}
              autoComplete="current-password"
              onChange={(event) => setCurrent(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('newPassword')}</span>
            <input
              type="password"
              value={next}
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
              onChange={(event) => setNext(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('newPasswordAgain')}</span>
            <input
              type="password"
              value={repeat}
              autoComplete="new-password"
              onChange={(event) => setRepeat(event.target.value)}
            />
          </label>
        </SettingsCard>
        <div className="form-footer">
          <button type="submit" disabled={busy || current === '' || next === '' || repeat === ''}>
            {busy ? t('changing') : t('changePassword')}
          </button>
        </div>
      </form>
    </>
  )
}
