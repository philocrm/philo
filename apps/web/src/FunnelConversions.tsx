import { currentLanguage, translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  authorizeGoogleConnection,
  conversionErrorMessage,
  createConversionConnection,
  deleteConversionConnection,
  fetchConversionConnections,
  fetchStages,
  googleRedirectUri,
  testConversionConnection,
  updateConversionConnection,
  MAX_CONVERSION_INTAKE_KEY_LENGTH,
  MAX_META_EVENT_NAME_LENGTH,
  type ConversionConnection,
  type ConversionOutcome,
  type ConversionProvider,
  type StageRecord,
} from './api.ts'
import { formatDateTime } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** A setting of the platform account, kept in `config` or, write-only, in `secret`. */
interface AccountField {
  key: string
  label: string
  kind: 'config' | 'secret'
  /** Asked for when connecting, not only in the settings. */
  onConnect: boolean
  optional?: boolean
  numeric?: boolean
  /** A key file: a file picker beside a box to paste it into. */
  keyFile?: boolean
  hint?: string
}

interface IdField {
  type: string
  label: string
  placeholder: string
  hint: string
}

/** What differs between platforms on this screen; the rest is ADR-0015's shared settings. */
interface Platform {
  provider: ConversionProvider
  name: string
  sharingNotice: string
  connectHint: string
  account: AccountField[]
  /** Config every connection of this kind carries (Google's `auth`). */
  fixedConfig?: Record<string, string>
  /** The config keys naming the account: changing one clears the saved credentials. */
  accountKeys: string[]
  accountChangedWarning: string
  savedSecretPlaceholder: string
  stagesHint: string
  eventLabel: (stageName: string) => string
  /** What a newly checked stage's event box starts with. */
  eventDefault: (stage: StageRecord) => string
  eventNumeric: boolean
  eventPlaceholder?: string
  ids: IdField[]
  requireLabel: string
  testPassed: (values: Record<string, string>) => string
  /** Credentials come from "Sign in with Google" after connecting — ADR-0021. */
  signIn?: boolean
}

/** The platforms as the screen describes them, in the current language. */
function buildPlatforms() {
  /** What turning a Meta connection on means, said before it happens. */
  const SHARING_NOTICE =
    translate('conversions', 'metaSharing')

  const GOOGLE_SHARING_NOTICE =
    translate('conversions', 'googleSharing')

  const META: Platform = {
    provider: 'meta',
    name: 'Meta',
    sharingNotice: SHARING_NOTICE,
    connectHint:
      translate('conversions', 'metaConnect'),
    account: [
      { key: 'datasetId', label: translate('conversions', 'datasetId'), kind: 'config', onConnect: true, numeric: true },
      { key: 'accessToken', label: translate('conversions', 'accessToken'), kind: 'secret', onConnect: true },
      {
        key: 'testEventCode',
        label: translate('conversions', 'testCode'),
        kind: 'config',
        onConnect: false,
        optional: true,
        hint: translate('conversions', 'testCodeHint'),
      },
    ],
    accountKeys: ['datasetId'],
    accountChangedWarning: translate('conversions', 'metaChanged'),
    savedSecretPlaceholder: translate('conversions', 'savedSecret'),
    stagesHint: translate('conversions', 'metaStages'),
    eventLabel: (stageName) => translate('conversions', 'eventName', { stage: stageName }),
    eventDefault: (stage) => stage.name,
    eventNumeric: false,
    ids: [
      {
        type: 'lead_id',
        label: translate('conversions', 'metaLeadField'),
        placeholder: 'e.g. meta_lead_id',
        hint: translate('conversions', 'metaLeadHint'),
      },
      {
        type: 'fbc',
        label: translate('conversions', 'metaClickField'),
        placeholder: 'e.g. fbc',
        hint: translate('conversions', 'metaClickHint'),
      },
    ],
    requireLabel: translate('conversions', 'metaRequire'),
    testPassed: (values) =>
      (values['testEventCode'] ?? '').trim() === ''
        ? translate('conversions', 'metaTestOk')
        : translate('conversions', 'metaTestSent'),
  }

  const GOOGLE: Platform = {
    provider: 'google',
    name: 'Google Ads',
    sharingNotice: GOOGLE_SHARING_NOTICE,
    connectHint:
      translate('conversions', 'googleConnect'),
    account: [
      { key: 'customerId', label: translate('conversions', 'customerId'), kind: 'config', onConnect: true, hint: translate('conversions', 'customerHint') },
      {
        key: 'loginCustomerId',
        label: translate('conversions', 'managerId'),
        kind: 'config',
        onConnect: true,
        optional: true,
        hint: translate('conversions', 'managerHint'),
      },
      { key: 'serviceAccountKey', label: translate('conversions', 'serviceKey'), kind: 'secret', onConnect: true, keyFile: true },
    ],
    fixedConfig: { auth: 'service_account' },
    accountKeys: ['customerId'],
    accountChangedWarning: translate('conversions', 'googleChanged'),
    savedSecretPlaceholder: translate('conversions', 'savedKey'),
    stagesHint:
      translate('conversions', 'googleStages'),
    eventLabel: (stageName) => translate('conversions', 'actionId', { stage: stageName }),
    eventDefault: () => '',
    eventNumeric: true,
    eventPlaceholder: 'e.g. 987654321',
    ids: [
      {
        type: 'gclid',
        label: translate('conversions', 'gclidField'),
        placeholder: 'e.g. gclid',
        hint: translate('conversions', 'gclidHint'),
      },
    ],
    requireLabel: translate('conversions', 'googleRequire'),
    testPassed: () => translate('conversions', 'googleTestOk'),
  }

  const GOOGLE_SIGN_IN: Platform = {
    ...GOOGLE,
    connectHint: translate('conversions', 'oauthConnect', { uri: googleRedirectUri() }),
    account: [
      GOOGLE.account[0]!,
      GOOGLE.account[1]!,
      { key: 'clientId', label: translate('conversions', 'clientId'), kind: 'config', onConnect: true, hint: translate('conversions', 'clientIdHint') },
      { key: 'clientSecret', label: translate('conversions', 'clientSecret'), kind: 'secret', onConnect: true },
    ],
    fixedConfig: { auth: 'oauth' },
    accountKeys: ['customerId', 'clientId'],
    accountChangedWarning: translate('conversions', 'oauthChanged'),
    savedSecretPlaceholder: translate('conversions', 'savedSecretSignIn'),
    signIn: true,
  }

  return { META, GOOGLE, GOOGLE_SIGN_IN }
}

let built: { language: string; platforms: ReturnType<typeof buildPlatforms> } | undefined

/** Built once per language, so each platform keeps one identity while the language stays. */
function platforms(): ReturnType<typeof buildPlatforms> {
  const language = currentLanguage()
  if (built?.language !== language) built = { language, platforms: buildPlatforms() }
  return built.platforms
}

/** Which Google form a connection uses, by how it signs in. */
function platformOf(connection: ConversionConnection): Platform | undefined {
  const { META, GOOGLE, GOOGLE_SIGN_IN } = platforms()
  if (connection.provider === 'meta') return META
  if (connection.provider === 'google') return connection.config['auth'] === 'oauth' ? GOOGLE_SIGN_IN : GOOGLE
  return undefined
}

/** What the screen says when Google sends the browser back from a sign-in. */
const SIGN_IN_RESULTS: Record<string, { ok: boolean; text: TranslationKey<'conversions'> }> = {
  connected: { ok: true, text: 'siConnected' },
  denied: { ok: false, text: 'siDenied' },
  expired: { ok: false, text: 'siExpired' },
  changed: { ok: false, text: 'siChanged' },
  failed: {
    ok: false,
    text: 'siFailed',
  },
}

function signInResult(): { ok: boolean; text: string } | undefined {
  const code = new URLSearchParams(window.location.search).get('google')
  const result = code === null ? undefined : SIGN_IN_RESULTS[code]
  return result === undefined ? undefined : { ok: result.ok, text: translate('conversions', result.text) }
}

function outcomeText(outcome: ConversionOutcome): string {
  const when = formatDateTime(outcome.at)
  if (outcome.ok) return translate('conversions', 'lastOk', { when })
  return translate('conversions', 'lastFailed', { when, error: outcome.error ?? translate('conversions', 'failed') })
}

type Run = (provider: ConversionProvider, action: () => Promise<string | undefined>) => Promise<boolean>

/**
 * Ad-platform conversion tracking for a funnel — ADR-0015 and ADR-0021, for
 * Meta and Google Ads. A connection is created off; the person picks stages,
 * then turns it on after being told what will be shared.
 */
export function FunnelConversions({ funnelId, onSessionExpired }: { funnelId: number; onSessionExpired: () => void }) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [connections, stages] = await Promise.all([
        fetchConversionConnections(funnelId, signal),
        fetchStages(signal, funnelId),
      ])
      return { connections, stages }
    },
    [funnelId],
  )
  const data = useResource(load)
  const [error, setError] = useState<{ caught: unknown; provider: ConversionProvider } | undefined>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [signIn] = useState(signInResult)
  useEffect(() => {
    // Shown once: a reload should not say it again.
    if (signIn === undefined) return
    const url = new URL(window.location.href)
    url.searchParams.delete('google')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }, [signIn])
  const [busy, setBusy] = useState(false)
  useSessionGuard(data.error ?? error?.caught, onSessionExpired)

  const run: Run = async (provider, action) => {
    if (busy) return false
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
      data.reload()
      return true
    } catch (caught) {
      setError({ caught, provider })
      return false
    } finally {
      setBusy(false)
    }
  }

  const connections = data.data?.connections ?? []
  const stages = data.data?.stages ?? []

  return (
    <SettingsSection
      title={translate('conversions', 'title')}
      description={translate('conversions', 'intro')}
    >
      {data.error !== undefined && (
        <p className="notice notice-error" role="alert">
          {conversionErrorMessage(data.error)}
        </p>
      )}
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {conversionErrorMessage(error.caught, error.provider)}
        </p>
      )}
      {status === undefined && error === undefined && signIn !== undefined && (
        <p className={signIn.ok ? 'notice notice-ok' : 'notice notice-error'} role="status">
          {signIn.text}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}
      {data.data !== undefined &&
        (['meta', 'google'] as const).map((provider) => {
          const connection = connections.find((entry) => entry.provider === provider)
          const platform = connection === undefined ? undefined : platformOf(connection)
          if (connection === undefined || platform === undefined) {
            const connectWith = (chosen: Platform) => (config: Record<string, unknown>, secret: Record<string, unknown> | undefined) =>
              run(provider, async () => {
                await createConversionConnection(funnelId, provider, { config, secret })
                return chosen.signIn === true
                  ? translate('conversions', 'connectedSignIn', { name: chosen.name })
                  : translate('conversions', 'connected', { name: chosen.name })
              })
            return provider === 'meta' ? (
              <ConnectForm key={provider} platform={platforms().META} busy={busy} onConnect={connectWith(platforms().META)} />
            ) : (
              <GoogleConnect key={provider} busy={busy} connectWith={connectWith} />
            )
          }
          return (
            <ConnectionPanel
              key={connection.id}
              platform={platform}
              connection={connection}
              stages={stages}
              busy={busy}
              run={run}
              funnelId={funnelId}
            />
          )
        })}
    </SettingsSection>
  )
}

/** Google's two ways in, chosen before connecting. */
function GoogleConnect({
  busy,
  connectWith,
}: {
  busy: boolean
  connectWith: (platform: Platform) => (config: Record<string, unknown>, secret: Record<string, unknown> | undefined) => Promise<boolean>
}) {
  const { GOOGLE, GOOGLE_SIGN_IN } = platforms()
  const [signIn, setSignIn] = useState(false)
  const platform = signIn ? GOOGLE_SIGN_IN : GOOGLE
  return (
    <div>
      <fieldset className="field" aria-label={translate('conversions', 'howSignIn')}>
        <legend className="field-label">{translate('conversions', 'howSignIn')}</legend>
        <label className="check">
          <input type="radio" name="google-auth" checked={!signIn} onChange={() => setSignIn(false)} />{' '}
          {translate('conversions', 'withKey')}
        </label>
        <label className="check">
          <input
            type="radio"
            name="google-auth"
            checked={signIn}
            onChange={() => setSignIn(true)}
          />{' '}
          {translate('conversions', 'withOauth')}
        </label>
      </fieldset>
      <ConnectForm key={platform.fixedConfig?.['auth']} platform={platform} busy={busy} onConnect={connectWith(platform)} />
    </div>
  )
}

/** The config and secret an account form's values stand for. Blank optional config is sent as ''. */
function accountInput(platform: Platform, values: Record<string, string>, fields: readonly AccountField[]) {
  const config: Record<string, unknown> = { ...platform.fixedConfig }
  let secret: Record<string, unknown> | undefined
  for (const field of fields) {
    const value = (values[field.key] ?? '').trim()
    if (field.kind === 'config') config[field.key] = value
    else if (value !== '') secret = { ...secret, [field.key]: value }
  }
  return { config, secret, account: platform.accountKeys.map((key) => (values[key] ?? '').trim()).join(' ') }
}

function AccountInput({
  field,
  value,
  onChange,
  placeholder,
}: {
  field: AccountField
  value: string
  onChange: (value: string) => void
  placeholder?: string | undefined
}) {
  if (field.keyFile === true) {
    async function handleFile(event: ChangeEvent<HTMLInputElement>) {
      const file = event.target.files?.[0]
      if (file !== undefined) onChange(await file.text())
      event.target.value = ''
    }
    return (
      <div className="field">
        <label className="field">
          <span className="field-label">{field.label}</span>
          <textarea
            rows={3}
            autoComplete="off"
            spellCheck={false}
            value={value}
            placeholder={placeholder ?? translate('conversions', 'pasteKey')}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('conversions', 'keyFile')}</span>
          <input type="file" accept=".json,application/json" onChange={(event) => void handleFile(event)} />
        </label>
      </div>
    )
  }
  return (
    <label className="field">
      <span className="field-label">{field.label}</span>
      <input
        value={value}
        {...(field.kind === 'secret' ? { type: 'password', autoComplete: 'off' } : {})}
        {...(field.numeric === true ? { inputMode: 'numeric' as const } : {})}
        {...(placeholder === undefined ? {} : { placeholder })}
        onChange={(event) => onChange(event.target.value)}
      />
      {field.hint !== undefined && <span className="hint">{field.hint}</span>}
    </label>
  )
}

function ConnectForm({
  platform,
  busy,
  onConnect,
}: {
  platform: Platform
  busy: boolean
  onConnect: (config: Record<string, unknown>, secret: Record<string, unknown> | undefined) => Promise<boolean>
}) {
  const fields = platform.account.filter((field) => field.onConnect)
  const [values, setValues] = useState<Record<string, string>>({})
  const valid = fields.every((field) => field.optional === true || (values[field.key] ?? '').trim() !== '')

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !valid) return
    const { config, secret } = accountInput(platform, values, fields)
    await onConnect(config, secret)
  }

  return (
    <form className="panel fields" aria-label={translate('conversions', 'connectNamed', { name: platform.name })} onSubmit={handleSubmit}>
      <h3>{translate('conversions', 'connectNamed', { name: platform.name })}</h3>
      <p className="hint">{platform.connectHint}</p>
      {fields.map((field) => (
        <AccountInput
          key={field.key}
          field={field}
          value={values[field.key] ?? ''}
          onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
        />
      ))}
      <div className="form-footer">
        <button type="submit" disabled={busy || !valid}>
          {translate('conversions', 'connect')}
        </button>
      </div>
    </form>
  )
}

interface StageChoice {
  on: boolean
  eventName: string
}

function ConnectionPanel({
  platform,
  connection,
  stages,
  busy,
  run,
  funnelId,
}: {
  platform: Platform
  connection: ConversionConnection
  stages: readonly StageRecord[]
  busy: boolean
  run: Run
  funnelId: number
}) {
  const { name } = platform
  const savedConfig = connection.config as Record<string, unknown>
  const savedValue = (key: string) => (typeof savedConfig[key] === 'string' ? (savedConfig[key] as string) : '')
  const [account, setAccount] = useState<Record<string, string>>(() =>
    Object.fromEntries(platform.account.filter((field) => field.kind === 'config').map((field) => [field.key, savedValue(field.key)])),
  )
  const [choices, setChoices] = useState<Record<number, StageChoice>>(() =>
    Object.fromEntries(
      stages.map((stage) => {
        const listed = connection.stageEvents.find((entry) => entry.stageId === stage.id)
        return [stage.id, { on: listed !== undefined, eventName: listed?.eventName ?? platform.eventDefault(stage) }]
      }),
    ),
  )
  const [idKeys, setIdKeys] = useState<Record<string, string>>(() =>
    Object.fromEntries(platform.ids.map((id) => [id.type, connection.clickIdKeys[id.type] ?? ''])),
  )
  const [sendEmail, setSendEmail] = useState(connection.contactFields.includes('email'))
  const [sendPhone, setSendPhone] = useState(connection.contactFields.includes('phone'))
  const [requirePlatformId, setRequirePlatformId] = useState(connection.requirePlatformId)
  const [consentKey, setConsentKey] = useState(connection.consentKey)
  const [phoneCountryCode, setPhoneCountryCode] = useState(connection.phoneCountryCode)
  const [testOutcome, setTestOutcome] = useState<ConversionOutcome | undefined>(undefined)

  const { config, secret, account: accountNow } = accountInput(platform, account, platform.account)
  const accountChanged = accountNow !== platform.accountKeys.map((key) => savedValue(key).trim()).join(' ')

  function choice(stage: StageRecord): StageChoice {
    return choices[stage.id] ?? { on: false, eventName: platform.eventDefault(stage) }
  }

  function setChoice(stage: StageRecord, next: Partial<StageChoice>) {
    setChoices((current) => ({ ...current, [stage.id]: { ...choice(stage), ...current[stage.id], ...next } }))
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await run(platform.provider, async () => {
      await updateConversionConnection(funnelId, connection.id, {
        config,
        ...(secret === undefined ? {} : { secret }),
        stageEvents: stages
          .filter((stage) => choice(stage).on)
          .map((stage) => ({ stageId: stage.id, eventName: choice(stage).eventName.trim() })),
        // Id types this screen does not show (set through the API) are kept.
        clickIdKeys: {
          ...connection.clickIdKeys,
          ...Object.fromEntries(Object.entries(idKeys).map(([type, key]) => [type, key.trim()])),
        },
        contactFields: [...(sendEmail ? (['email'] as const) : []), ...(sendPhone ? (['phone'] as const) : [])],
        requirePlatformId,
        consentKey: consentKey.trim(),
        phoneCountryCode: phoneCountryCode.trim(),
      })
      setAccount((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => platform.account.find((f) => f.key === key)?.kind === 'config')),
      )
      return translate('conversions', 'saved')
    })
  }

  const reported = connection.stageEvents.length

  return (
    <div className="panel">
      <div className="fielddef-row">
        <div>
          <p className="fielddef-title">
            <strong>{name}</strong> {connection.enabled ? translate('conversions', 'on') : translate('conversions', 'off')}
          </p>
          <p className="hint">
            {reported === 0 ? translate('conversions', 'noneReported') : translate('conversions', 'reported', { count: reported })}{' '}
            {translate('conversions', 'sinceBoot', { sent: connection.sentSinceBoot, skipped: connection.skippedSinceBoot })}
          </p>
          {connection.credentialLabel !== null && <p className="hint">{translate('conversions', 'signsInAs', { who: connection.credentialLabel })}</p>}
          {platform.signIn === true && connection.credentialLabel === null && (
            <p className="hint">{translate('conversions', 'notSignedIn')}</p>
          )}
          {connection.lastOutcome !== null && <p className="hint">{outcomeText(connection.lastOutcome)}</p>}
        </div>
        <div className="row-actions">
          {connection.enabled ? (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(platform.provider, async () => {
                  await updateConversionConnection(funnelId, connection.id, { enabled: false })
                  return translate('conversions', 'turnedOff', { name })
                })
              }
            >
              {translate('conversions', 'turnOff')}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(translate('conversions', 'confirmOn', { notice: platform.sharingNotice, name }))) return
                void run(platform.provider, async () => {
                  await updateConversionConnection(funnelId, connection.id, { enabled: true })
                  return translate('conversions', 'turnedOn', { name })
                })
              }}
            >
              {translate('conversions', 'turnOn')}
            </button>
          )}
          {platform.signIn === true && (
            <button
              type="button"
              disabled={busy || !connection.hasSecret}
              onClick={() =>
                void run(platform.provider, async () => {
                  const { url } = await authorizeGoogleConnection(funnelId, connection.id)
                  window.location.assign(url)
                  return translate('conversions', 'openingGoogle')
                })
              }
            >
              {connection.credentialLabel === null ? translate('conversions', 'signIn') : translate('conversions', 'signInAgain')}
            </button>
          )}
          <button
            type="button"
            disabled={busy || !connection.hasSecret}
            onClick={() =>
              void run(platform.provider, async () => {
                const outcome = await testConversionConnection(funnelId, connection.id)
                setTestOutcome(outcome)
                return undefined
              })
            }
          >
            {translate('conversions', 'test')}
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(translate('conversions', 'confirmDisconnect', { name }))) return
              void run(platform.provider, async () => {
                await deleteConversionConnection(funnelId, connection.id)
                return translate('conversions', 'disconnected', { name })
              })
            }}
          >
            {translate('conversions', 'disconnect')}
          </button>
        </div>
      </div>

      {testOutcome !== undefined && (
        <p className={testOutcome.ok ? 'notice notice-ok' : 'notice notice-error'} role="status">
          {testOutcome.ok ? platform.testPassed(account) : translate('conversions', 'testFailed', { error: testOutcome.error ?? translate('conversions', 'noAnswer') })}
        </p>
      )}

      <p className="hint">{platform.sharingNotice}</p>

      <form className="fields" aria-label={translate('conversions', 'settingsNamed', { name })} onSubmit={handleSave}>
        <h3>{translate('conversions', 'stages')}</h3>
        <p className="hint">{platform.stagesHint}</p>
        {stages.map((stage) => (
          <div key={stage.id} className="field">
            <label className="check">
              <input type="checkbox" checked={choice(stage).on} onChange={(event) => setChoice(stage, { on: event.target.checked })} />{' '}
              {stage.name}
            </label>
            {choice(stage).on && (
              <input
                aria-label={platform.eventLabel(stage.name)}
                value={choice(stage).eventName}
                maxLength={MAX_META_EVENT_NAME_LENGTH}
                {...(platform.eventNumeric ? { inputMode: 'numeric' as const } : {})}
                {...(platform.eventPlaceholder === undefined ? {} : { placeholder: platform.eventPlaceholder })}
                onChange={(event) => setChoice(stage, { eventName: event.target.value })}
              />
            )}
          </div>
        ))}

        <h3>{translate('conversions', 'matching')}</h3>
        {platform.ids.map((id) => (
          <label key={id.type} className="field">
            <span className="field-label">{id.label}</span>
            <input
              value={idKeys[id.type] ?? ''}
              maxLength={MAX_CONVERSION_INTAKE_KEY_LENGTH}
              placeholder={id.placeholder}
              onChange={(event) => setIdKeys((current) => ({ ...current, [id.type]: event.target.value }))}
            />
            <span className="hint">{id.hint}</span>
          </label>
        ))}
        <label className="check">
          <input type="checkbox" checked={requirePlatformId} onChange={(event) => setRequirePlatformId(event.target.checked)} />{' '}
          {platform.requireLabel}
        </label>
        <span className="field-label">{translate('conversions', 'sendHashed')}</span>
        <label className="check">
          <input type="checkbox" checked={sendEmail} onChange={(event) => setSendEmail(event.target.checked)} />{' '}
          {translate('conversions', 'email')}
        </label>
        <label className="check">
          <input type="checkbox" checked={sendPhone} onChange={(event) => setSendPhone(event.target.checked)} />{' '}
          {translate('conversions', 'phone')}
        </label>
        <label className="field">
          <span className="field-label">{translate('conversions', 'countryCode')}</span>
          <input
            value={phoneCountryCode}
            inputMode="numeric"
            placeholder={translate('conversions', 'eg1')}
            onChange={(event) => setPhoneCountryCode(event.target.value)}
          />
          <span className="hint">{translate('conversions', 'countryHint')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('conversions', 'consentField')}</span>
          <input
            value={consentKey}
            maxLength={MAX_CONVERSION_INTAKE_KEY_LENGTH}
            onChange={(event) => setConsentKey(event.target.value)}
          />
          <span className="hint">{translate('conversions', 'consentHint')}</span>
        </label>

        <h3>{translate('conversions', 'account')}</h3>
        {platform.account.map((field) => (
          <div key={field.key}>
            <AccountInput
              field={field}
              value={account[field.key] ?? ''}
              placeholder={
                field.kind === 'secret' ? (connection.hasSecret ? platform.savedSecretPlaceholder : translate('conversions', 'notSet')) : undefined
              }
              onChange={(value) => setAccount((current) => ({ ...current, [field.key]: value }))}
            />
            {field.kind === 'secret' && accountChanged && secret === undefined && (
              <span className="hint" role="status">
                {platform.accountChangedWarning}
              </span>
            )}
          </div>
        ))}

        <div className="form-footer">
          <button type="submit" disabled={busy}>
            {translate('common', 'save')}
          </button>
        </div>
      </form>
    </div>
  )
}
