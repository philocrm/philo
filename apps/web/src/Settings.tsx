import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { LANGUAGE_NAMES, LANGUAGES, translate, useT, type Language } from './i18n/index.ts'
import {
  fetchAiStatus,
  fetchEmailSettings,
  sendTestEmail,
  settingsErrorMessage,
  updateEmailSettings,
  MAX_SETTINGS_NAME_LENGTH,
  type EmailSettings,
  type EmailSettingsPatch,
} from './api.ts'
import { AdOptOuts } from './AdOptOuts.tsx'
import { AiSettings } from './AiSettings.tsx'
import { TelegramSettings } from './TelegramSettings.tsx'
import { GatewaySettings } from './GatewaySettings.tsx'
import { TrackingSettings } from './TrackingSettings.tsx'
import { ChatSettings } from './ChatSettings.tsx'
import { PortalSettings } from './PortalSettings.tsx'
import { BackupSettings } from './BackupSettings.tsx'
import { ServerStatus } from './ServerStatus.tsx'
import { AuditLog } from './AuditLog.tsx'
import { TwoStepSignIn } from './TwoStepSignIn.tsx'
import { SavedReplies } from './SavedReplies.tsx'
import { ApiKeys } from './ApiKeys.tsx'
import { FunnelList } from './FunnelSettings.tsx'
import { isStandalone, isIosSafari } from './install.ts'
import { People } from './People.tsx'
import { ScheduleSettings } from './ScheduleSettings.tsx'
import {
  disablePush,
  enablePush,
  readPushState,
  syncPushSubscription,
  type PushState,
} from './push.ts'
import { SettingsCard, SettingsLayout, SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'
import { Webhooks } from './Webhooks.tsx'

/** The server's own settings, as opposed to a funnel's — each one a page of the area; labels are in the catalog. */
export const SETTINGS_SECTIONS = {
  email: 'Email & business',
  schedule: 'Time zone & digest',
  ai: 'AI',
  telegram: 'Telegram',
  gateway: 'Message gateway',
  tracking: 'Website tracking',
  chat: 'Website chat',
  portal: 'Lead portal',
  'saved-replies': 'Saved replies',
  funnels: 'Funnels',
  people: 'People',
  notifications: 'Notifications',
  'api-keys': 'API keys',
  'two-step': 'Two-step sign-in',
  webhooks: 'Webhooks',
  'ad-opt-outs': 'Ad opt-outs',
  backups: 'Backups',
  status: 'Server status',
  audit: 'Audit log',
} as const

export type SettingsSection = keyof typeof SETTINGS_SECTIONS

/** A person's own sections: everything else here configures the instance, which is an admin's — ADR-0012. */
export const OWN_SETTINGS_SECTIONS: readonly SettingsSection[] = ['notifications', 'api-keys', 'two-step']

function settingsNav(isAdmin: boolean, aiLocked: boolean) {
  return Object.entries(SETTINGS_SECTIONS)
    .filter(([key]) => isAdmin || OWN_SETTINGS_SECTIONS.includes(key as SettingsSection))
    .filter(([key]) => key !== 'ai' || !aiLocked)
    .map(([key]) => ({ to: `/settings/${key}`, label: translate('settings', key as SettingsSection) }))
}

export interface SettingsProps {
  section?: SettingsSection
  /** An admin sees the server's settings; anyone else only their own sections. */
  isAdmin: boolean
  /** Who is signed in, so People offers no action on their own row. */
  currentUserId: number
  onSessionExpired: () => void
}

export function Settings({ section, isAdmin, currentUserId, onSessionExpired }: SettingsProps) {
  const showing = section ?? (isAdmin ? 'email' : 'notifications')
  const allowed = isAdmin || OWN_SETTINGS_SECTIONS.includes(showing)
  const t = useT('settings')
  // Whether the deployment locked AI off — ADR-0033. Unknown reads as not locked: the server refuses either way.
  const loadAi = useCallback(
    async (signal: AbortSignal) => (isAdmin ? (await fetchAiStatus(signal)).locked : false),
    [isAdmin],
  )
  const aiLocked = useResource(loadAi).data === true
  return (
    <SettingsLayout
      title={isAdmin ? t('serverTitle') : t('ownTitle')}
      description={isAdmin ? t('serverDescription') : t('ownDescription')}
      nav={settingsNav(isAdmin, aiLocked)}
      current={`/settings/${showing}`}
    >
      {!allowed && <AdminOnly />}
      {allowed && showing === 'email' && <EmailSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'schedule' && <ScheduleSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'ai' && <AiSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'telegram' && <TelegramSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'gateway' && <GatewaySettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'tracking' && <TrackingSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'chat' && <ChatSettings aiLocked={aiLocked} onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'portal' && <PortalSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'saved-replies' && <SavedReplies onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'funnels' && <FunnelList onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'people' && <People currentUserId={currentUserId} onSessionExpired={onSessionExpired} />}
      {showing === 'notifications' && <PushNotifications onSessionExpired={onSessionExpired} />}
      {showing === 'api-keys' && <ApiKeys onSessionExpired={onSessionExpired} />}
      {showing === 'two-step' && <TwoStepSignIn isAdmin={isAdmin} onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'webhooks' && <Webhooks onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'ad-opt-outs' && <AdOptOuts onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'backups' && <BackupSettings onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'status' && <ServerStatus onSessionExpired={onSessionExpired} />}
      {allowed && showing === 'audit' && <AuditLog onSessionExpired={onSessionExpired} />}
    </SettingsLayout>
  )
}

/** What a deep link to an admin's screen shows anyone else. */
export function AdminOnly() {
  return (
    <p className="notice" role="status">
      {translate('common', 'adminOnly')}
    </p>
  )
}

interface SectionProps {
  onSessionExpired: () => void
}

function EmailSettings({ onSessionExpired }: SectionProps) {
  const load = useCallback((signal: AbortSignal) => fetchEmailSettings(signal), [])
  const settings = useResource(load)
  useSessionGuard(settings.error, onSessionExpired)

  if (settings.data !== undefined) return <EmailSettingsForm initial={settings.data} onSaved={settings.set} />
  return (
    <SettingsSection title={translate('settings', 'email')}>
      {settings.error === undefined ? (
        <p className="empty">{translate('common', 'loading')}</p>
      ) : (
        <p className="notice notice-error" role="alert">
          {settingsErrorMessage(settings.error)}
        </p>
      )}
    </SettingsSection>
  )
}

/**
 * Push, per device. Deliberately not a stored setting: a subscription belongs
 * to the browser it was made in, so this switch says something about *this*
 * phone and nothing about the instance.
 */
function PushNotifications({ onSessionExpired }: SectionProps) {
  const [state, setState] = useState<PushState | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  // A 401 here means the session ended, and the only useful answer is the sign-in
  // screen — the same handling every other authenticated screen has.
  useSessionGuard(error, onSessionExpired)

  useEffect(() => {
    let live = true
    // Sync rather than a plain read: the server may have dropped this browser's
    // row while it still holds the subscription, and that reads as "on" forever.
    void syncPushSubscription().then((current) => {
      if (live) setState(current)
    })
    return () => {
      live = false
    }
  }, [])

  /**
   * Straight out of the click, with nothing awaited first — iOS only honours
   * `Notification.requestPermission()` while the tap is still current, so a
   * `setBusy` that forced a render before it would break the one platform this
   * whole feature exists for.
   */
  function toggle() {
    if (busy || state === undefined) return
    setBusy(true)
    setError(undefined)
    const change = isEnabled(state) ? disablePush() : enablePush()
    void change
      .then(setState)
      .catch((caught: unknown) => {
        setError(caught)
        // Whatever the browser actually ended up doing wins over what we asked
        // for, so the switch cannot be left claiming something untrue.
        return readPushState().then(setState)
      })
      .finally(() => setBusy(false))
  }

  return (
    <SettingsSection
      title={translate('settings', 'notifications')}
      description={translate('emailSettings', 'notifyIntro')}
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {settingsErrorMessage(error)}
        </p>
      )}
      {state === undefined ? (
        <p className="empty">{translate('common', 'loading')}</p>
      ) : (
        <div className="panel">
          <div className="fields">
            <label className="check">
              <input
                type="checkbox"
                checked={isEnabled(state)}
                disabled={busy || state === 'unsupported' || state === 'blocked'}
                onChange={toggle}
              />
              <span>{translate('emailSettings', 'notifyToggle')}</span>
            </label>
            <p className="hint">{pushHint(state)}</p>
          </div>
        </div>
      )}
    </SettingsSection>
  )
}

/**
 * Why the switch is where it is. The unsupported case is worth spelling out on
 * iOS specifically: a Safari tab simply cannot subscribe, and "install it first"
 * is the only useful thing to say — see install.ts and the /install screen.
 */
function pushHint(state: PushState): string {
  if (state === 'blocked') {
    return translate('emailSettings', 'blocked')
  }
  if (state === 'unsupported') {
    if (isIosSafari() && !isStandalone()) {
      return translate('emailSettings', 'ios')
    }
    return translate('emailSettings', 'noPush')
  }
  if (state === 'in-app') {
    return translate('emailSettings', 'noService')
  }
  return translate('emailSettings', 'emailToo')
}

function isEnabled(state: PushState): boolean {
  return state === 'on' || state === 'in-app'
}

/** The editable copy. Strings throughout — the port is parsed on the way out. */
interface FormState {
  smtpHost: string
  smtpPort: string
  smtpSecure: boolean
  smtpUsername: string
  fromName: string
  fromAddress: string
  replyTo: string
  replyDomain: string
  businessName: string
  leadLanguage: Language
}

function toFormState(settings: EmailSettings): FormState {
  return {
    smtpHost: settings.smtpHost,
    smtpPort: String(settings.smtpPort),
    smtpSecure: settings.smtpSecure,
    smtpUsername: settings.smtpUsername,
    fromName: settings.fromName,
    fromAddress: settings.fromAddress,
    replyTo: settings.replyTo,
    replyDomain: settings.replyDomain,
    businessName: settings.businessName,
    leadLanguage: settings.leadLanguage,
  }
}

interface EmailSettingsFormProps {
  /** Read once, at mount. Everything after that is the form's own state. */
  initial: EmailSettings
  onSaved: (settings: EmailSettings) => void
}

function EmailSettingsForm({ initial, onSaved }: EmailSettingsFormProps) {
  const [form, setForm] = useState<FormState>(() => toFormState(initial))
  const [password, setPassword] = useState('')
  /**
   * Whether the password box has been touched. Untouched means "leave the
   * stored one alone", which is the only way an empty box can also mean
   * "remove it" — the value is never sent to the browser, so the box cannot
   * start out showing what is there.
   */
  const [passwordEdited, setPasswordEdited] = useState(false)
  const [passwordSet, setPasswordSet] = useState(initial.smtpPasswordSet)
  const [testTo, setTestTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((previous) => ({ ...previous, [key]: value }))
  }

  function patch(): EmailSettingsPatch {
    return {
      smtpHost: form.smtpHost,
      // A box holding nothing or nonsense reaches the server as something it
      // refuses by name, rather than being quietly turned into a default.
      smtpPort: Number(form.smtpPort),
      smtpSecure: form.smtpSecure,
      smtpUsername: form.smtpUsername,
      ...(passwordEdited ? { smtpPassword: password } : {}),
      fromName: form.fromName,
      fromAddress: form.fromAddress,
      replyTo: form.replyTo,
      replyDomain: form.replyDomain,
      businessName: form.businessName,
      leadLanguage: form.leadLanguage,
    }
  }

  async function save(): Promise<void> {
    const saved = await updateEmailSettings(patch())
    onSaved(saved)
    setForm(toFormState(saved))
    setPasswordSet(saved.smtpPasswordSet)
    setPassword('')
    setPasswordEdited(false)
  }

  async function run(action: () => Promise<void>, done: string) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      await action()
      setStatus(done)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void run(save, translate('emailSettings', 'saved'))
  }

  /**
   * Saves before it sends. The server tests the configuration it has stored, so
   * a test against values still sitting in these boxes would be a green light
   * for something the next real lead is not sent with.
   */
  function handleTest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const to = testTo.trim()
    if (to === '') return
    void run(async () => {
      await save()
      await sendTestEmail(to)
    }, translate('emailSettings', 'testSent', { to }))
  }

  return (
    <SettingsSection
      title={translate('settings', 'email')}
      description={translate('emailSettings', 'intro')}
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {settingsErrorMessage(error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      <form className="panel settings-cards" aria-label={translate('emailSettings', 'formLabel')} onSubmit={handleSave}>
        <SettingsCard
          title={translate('emailSettings', 'business')}
          description={
            <>
              {translate('emailSettings', 'usedWhere')} <code>{'{{business.name}}'}</code>.
            </>
          }
        >
          <label className="field">
            <span className="field-label">{translate('emailSettings', 'businessName')}</span>
            <input
              value={form.businessName}
              maxLength={MAX_SETTINGS_NAME_LENGTH}
              onChange={(event) => set('businessName', event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('settings', 'leadLanguage')}</span>
            <select value={form.leadLanguage} onChange={(event) => set('leadLanguage', event.target.value as Language)}>
              {LANGUAGES.map((language) => (
                <option key={language} value={language} lang={language}>
                  {LANGUAGE_NAMES[language]}
                </option>
              ))}
            </select>
            <span className="hint">{translate('settings', 'leadLanguageHint')}</span>
          </label>
        </SettingsCard>

        <SettingsCard
          title={translate('emailSettings', 'sender')}
          description={translate('emailSettings', 'senderHint')}
        >
          <label className="field">
            <span className="field-label">{translate('emailSettings', 'fromName')}</span>
            <input
              value={form.fromName}
              maxLength={MAX_SETTINGS_NAME_LENGTH}
              onChange={(event) => set('fromName', event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('emailSettings', 'fromAddress')}</span>
            <input
              type="email"
              value={form.fromAddress}
              autoComplete="off"
              placeholder="no-reply@example.com"
              onChange={(event) => set('fromAddress', event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('emailSettings', 'replyTo')}</span>
            <input
              type="email"
              value={form.replyTo}
              autoComplete="off"
              placeholder="hello@example.com"
              onChange={(event) => set('replyTo', event.target.value)}
            />
          </label>
        </SettingsCard>

        <SettingsCard
          title={translate('emailSettings', 'replies')}
          description={translate('emailSettings', 'repliesHint')}
        >
          <label className="field">
            <span className="field-label">{translate('emailSettings', 'replyDomain')}</span>
            <input
              value={form.replyDomain}
              autoComplete="off"
              placeholder="reply.example.com"
              onChange={(event) => set('replyDomain', event.target.value)}
            />
          </label>
          <p className={initial.receiving ? 'muted' : 'notice notice-warn'}>
            {initial.receiving
              ? form.replyDomain.trim() === ''
                ? translate('emailSettings', 'receiverNoDomain')
                : translate('emailSettings', 'receiverOn')
              : translate('emailSettings', 'receiverOff')}
          </p>
        </SettingsCard>

        <SettingsCard title={translate('emailSettings', 'mailServer')} description={translate('emailSettings', 'mailServerHint')}>
          <div className="field-row">
            <label className="field field-grow">
              <span className="field-label">{translate('emailSettings', 'host')}</span>
              <input
                value={form.smtpHost}
                autoComplete="off"
                placeholder="smtp.example.com"
                onChange={(event) => set('smtpHost', event.target.value)}
              />
            </label>
            <label className="field field-port">
              <span className="field-label">{translate('emailSettings', 'port')}</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={form.smtpPort}
                onChange={(event) => set('smtpPort', event.target.value)}
              />
            </label>
          </div>
          <label className="check">
            <input
              type="checkbox"
              checked={form.smtpSecure}
              onChange={(event) => set('smtpSecure', event.target.checked)}
            />
            <span>{translate('emailSettings', 'tls')}</span>
          </label>
          <div className="field-row">
            <label className="field field-grow">
              <span className="field-label">{translate('emailSettings', 'username')}</span>
              <input
                value={form.smtpUsername}
                autoComplete="off"
                onChange={(event) => set('smtpUsername', event.target.value)}
              />
            </label>
            <label className="field field-grow">
              <span className="field-label">{translate('emailSettings', 'password')}</span>
              <input
                type="password"
                value={password}
                autoComplete="new-password"
                placeholder={passwordSet && !passwordEdited ? translate('emailSettings', 'stored') : ''}
                onChange={(event) => {
                  setPassword(event.target.value)
                  setPasswordEdited(true)
                }}
              />
            </label>
          </div>
          {passwordSet && passwordEdited && password === '' && (
            <p className="hint">{translate('emailSettings', 'removesPassword')}</p>
          )}
        </SettingsCard>

        <div className="form-footer">
          <button type="submit" disabled={busy}>
            {busy ? translate('common', 'saving') : translate('emailSettings', 'saveSettings')}
          </button>
        </div>
      </form>

      <form className="panel settings-cards" aria-label={translate('emailSettings', 'testTitle')} onSubmit={handleTest}>
        <SettingsCard title={translate('emailSettings', 'test')} description={translate('emailSettings', 'testHint')}>
          <div className="field-row field-row-end">
            <label className="field field-grow">
              <span className="field-label">{translate('emailSettings', 'testTo')}</span>
              <input
                type="email"
                value={testTo}
                autoComplete="off"
                placeholder="you@example.com"
                onChange={(event) => setTestTo(event.target.value)}
              />
            </label>
            <button type="submit" className="secondary" disabled={busy || testTo.trim() === ''}>
              {busy ? translate('emailSettings', 'sending') : translate('emailSettings', 'sendTest')}
            </button>
          </div>
        </SettingsCard>
      </form>
    </SettingsSection>
  )
}
