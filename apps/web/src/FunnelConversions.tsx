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

/** What turning a Meta connection on means, said before it happens. */
export const SHARING_NOTICE =
  'Leads entering the chosen stages will be sent to Meta: the lead and click IDs Meta issued, and SHA-256 hashes of the email and phone. Names, details and field values are never sent. Hashed contact details are still personal data, and Meta keeps what it receives: deleting a lead in Philo does not remove it there.'

export const GOOGLE_SHARING_NOTICE =
  'Leads entering the chosen stages will be sent to Google Ads: the click IDs Google issued, and SHA-256 hashes of the email and phone. Names, details and field values are never sent. Hashed contact details are still personal data, and Google keeps what it receives: deleting a lead in Philo does not remove it there.'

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

const META: Platform = {
  provider: 'meta',
  name: 'Meta',
  sharingNotice: SHARING_NOTICE,
  connectHint:
    'In Meta Events Manager, open your dataset (pixel), copy its ID, and generate a Conversions API access token under its settings.',
  account: [
    { key: 'datasetId', label: 'Dataset ID', kind: 'config', onConnect: true, numeric: true },
    { key: 'accessToken', label: 'Access token', kind: 'secret', onConnect: true },
    {
      key: 'testEventCode',
      label: 'Test event code (optional)',
      kind: 'config',
      onConnect: false,
      optional: true,
      hint: 'From Events Manager, Test events. While set, events show there. Clear it when you are done.',
    },
  ],
  accountKeys: ['datasetId'],
  accountChangedWarning: 'A new dataset needs its own access token. The saved one will be cleared.',
  savedSecretPlaceholder: 'Saved. Enter a new one to replace it.',
  stagesHint: 'Meta receives an event each time a lead enters a checked stage, named as you set here.',
  eventLabel: (stageName) => `Event name for ${stageName}`,
  eventDefault: (stage) => stage.name,
  eventNumeric: false,
  ids: [
    {
      type: 'lead_id',
      label: 'Form field with the Meta lead ID',
      placeholder: 'e.g. meta_lead_id',
      hint: "For leads from Meta's instant forms, the leadgen ID your integration passes in.",
    },
    {
      type: 'fbc',
      label: 'Form field with the Meta click ID (fbc)',
      placeholder: 'e.g. fbc',
      hint: 'For website forms: the _fbc cookie, sent as a hidden field.',
    },
  ],
  requireLabel: 'Only send leads that came from Meta (they carry a lead ID or click ID)',
  testPassed: (values) =>
    (values['testEventCode'] ?? '').trim() === ''
      ? 'Test passed: the token can reach this dataset.'
      : 'Test event sent. Look for a Lead event from test@example.test in Events Manager, Test events.',
}

const GOOGLE: Platform = {
  provider: 'google',
  name: 'Google Ads',
  sharingNotice: GOOGLE_SHARING_NOTICE,
  connectHint:
    "In Google Cloud, enable the Data Manager API, create a service account and download a JSON key for it. In Google Ads, add the service account's email under Admin, Access and security. Then paste your Google Ads customer ID and the key here.",
  account: [
    { key: 'customerId', label: 'Customer ID', kind: 'config', onConnect: true, hint: 'Shown at the top of Google Ads, like 123-456-7890.' },
    {
      key: 'loginCustomerId',
      label: 'Manager account ID (optional)',
      kind: 'config',
      onConnect: true,
      optional: true,
      hint: 'Only if the service account was added to a manager account rather than this account.',
    },
    { key: 'serviceAccountKey', label: 'Service account key', kind: 'secret', onConnect: true, keyFile: true },
  ],
  fixedConfig: { auth: 'service_account' },
  accountKeys: ['customerId'],
  accountChangedWarning: 'A new Google Ads account needs its key added again. The saved one will be cleared.',
  savedSecretPlaceholder: 'Saved. Choose or paste a new key file to replace it.',
  stagesHint:
    "Google records a conversion each time a lead enters a checked stage, for the conversion action you name. Create one in Google Ads that imports conversions from clicks, and copy its ID: the ctId in the conversion action's address.",
  eventLabel: (stageName) => `Conversion action ID for ${stageName}`,
  eventDefault: () => '',
  eventNumeric: true,
  eventPlaceholder: 'e.g. 987654321',
  ids: [
    {
      type: 'gclid',
      label: 'Form field with the Google click ID (gclid)',
      placeholder: 'e.g. gclid',
      hint: "Optional when the website capture snippet is installed: Philo also reads the click ID it captured from the ad's link.",
    },
  ],
  requireLabel: 'Only send leads that came from Google ads (they carry a Google click ID)',
  testPassed: () => 'Test passed: Google accepted the key, the account and each conversion action. Nothing was recorded.',
}

const GOOGLE_SIGN_IN: Platform = {
  ...GOOGLE,
  connectHint: `In Google Cloud, enable the Data Manager API and create an OAuth client of type Web application, with ${googleRedirectUri()} as an authorized redirect URI. Set its consent screen to In production (or Internal), or Google stops the sign-in after 7 days. Then paste your Google Ads customer ID and the client's ID and secret here, and sign in with a Google account that can use the ads account.`,
  account: [
    GOOGLE.account[0]!,
    GOOGLE.account[1]!,
    { key: 'clientId', label: 'OAuth client ID', kind: 'config', onConnect: true, hint: 'Ends in .apps.googleusercontent.com.' },
    { key: 'clientSecret', label: 'OAuth client secret', kind: 'secret', onConnect: true },
  ],
  fixedConfig: { auth: 'oauth' },
  accountKeys: ['customerId', 'clientId'],
  accountChangedWarning: 'A new account or OAuth client needs its client secret again, and a new sign-in. The saved ones will be cleared.',
  savedSecretPlaceholder: 'Saved. Enter a new one to replace it, then sign in again.',
  signIn: true,
}

/** Which Google form a connection uses, by how it signs in. */
function platformOf(connection: ConversionConnection): Platform | undefined {
  if (connection.provider === 'meta') return META
  if (connection.provider === 'google') return connection.config['auth'] === 'oauth' ? GOOGLE_SIGN_IN : GOOGLE
  return undefined
}

/** What the screen says when Google sends the browser back from a sign-in. */
const SIGN_IN_RESULTS: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'Signed in with Google. Pick the stages to report, then turn it on.' },
  denied: { ok: false, text: 'The Google sign-in was cancelled. Nothing changed.' },
  expired: { ok: false, text: 'That Google sign-in had expired or was already used. Sign in again.' },
  changed: { ok: false, text: 'The connection changed while you were signing in. Sign in again.' },
  failed: {
    ok: false,
    text: 'Google refused the sign-in. Check the OAuth client ID and secret, and that the redirect URI is listed on the client.',
  },
}

function signInResult(): { ok: boolean; text: string } | undefined {
  const code = new URLSearchParams(window.location.search).get('google')
  return code === null ? undefined : SIGN_IN_RESULTS[code]
}

function outcomeText(outcome: ConversionOutcome): string {
  const when = formatDateTime(outcome.at)
  if (outcome.ok) return `Last call ${when}: accepted.`
  return `Last call ${when}: ${outcome.error ?? 'failed'}.`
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
      title="Ad tracking"
      description="Tell Meta or Google Ads when leads from their ads reach a stage, so the ads optimize toward qualified or hired leads instead of form fills. Off until you turn it on. By default only leads that came from that platform's ads are sent."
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
                  ? `Connected to ${chosen.name}. Sign in with Google, pick the stages to report, then turn it on.`
                  : `Connected to ${chosen.name}. Pick the stages to report, then turn it on.`
              })
            return provider === 'meta' ? (
              <ConnectForm key={provider} platform={META} busy={busy} onConnect={connectWith(META)} />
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
  const [platform, setPlatform] = useState<Platform>(GOOGLE)
  return (
    <div>
      <fieldset className="field" aria-label="How Philo signs in to Google">
        <legend className="field-label">How Philo signs in to Google</legend>
        <label className="check">
          <input type="radio" name="google-auth" checked={platform === GOOGLE} onChange={() => setPlatform(GOOGLE)} /> With a
          service account key
        </label>
        <label className="check">
          <input
            type="radio"
            name="google-auth"
            checked={platform === GOOGLE_SIGN_IN}
            onChange={() => setPlatform(GOOGLE_SIGN_IN)}
          />{' '}
          With Sign in with Google, through your own OAuth client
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
            placeholder={placeholder ?? 'Paste the JSON key file, or choose it below.'}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Key file</span>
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
    <form className="panel fields" aria-label={`Connect ${platform.name}`} onSubmit={handleSubmit}>
      <h3>Connect {platform.name}</h3>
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
          Connect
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
      return 'Saved.'
    })
  }

  const reported = connection.stageEvents.length

  return (
    <div className="panel">
      <div className="fielddef-row">
        <div>
          <p className="fielddef-title">
            <strong>{name}</strong> {connection.enabled ? 'On' : 'Off'}
          </p>
          <p className="hint">
            {reported === 0 ? 'No stages reported yet.' : `${reported} ${reported === 1 ? 'stage' : 'stages'} reported.`}{' '}
            Since the server started: {connection.sentSinceBoot} sent, {connection.skippedSinceBoot} skipped.
          </p>
          {connection.credentialLabel !== null && <p className="hint">Signs in as {connection.credentialLabel}.</p>}
          {platform.signIn === true && connection.credentialLabel === null && (
            <p className="hint">Not signed in with Google yet.</p>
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
                  return `${name} tracking turned off.`
                })
              }
            >
              Turn off
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm(`${platform.sharingNotice}\n\nTurn on ${name} tracking for this funnel?`)) return
                void run(platform.provider, async () => {
                  await updateConversionConnection(funnelId, connection.id, { enabled: true })
                  return `${name} tracking is on. Leads entering the chosen stages will be sent from now on.`
                })
              }}
            >
              Turn on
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
                  return 'Opening Google…'
                })
              }
            >
              {connection.credentialLabel === null ? 'Sign in with Google' : 'Sign in again'}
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
            Test
          </button>
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Disconnect ${name}? Nothing more is sent. What ${name} already received stays there.`)) return
              void run(platform.provider, async () => {
                await deleteConversionConnection(funnelId, connection.id)
                return `Disconnected from ${name}.`
              })
            }}
          >
            Disconnect
          </button>
        </div>
      </div>

      {testOutcome !== undefined && (
        <p className={testOutcome.ok ? 'notice notice-ok' : 'notice notice-error'} role="status">
          {testOutcome.ok ? platform.testPassed(account) : `Test failed: ${testOutcome.error ?? 'no answer'}.`}
        </p>
      )}

      <p className="hint">{platform.sharingNotice}</p>

      <form className="fields" aria-label={`${name} settings`} onSubmit={handleSave}>
        <h3>Stages to report</h3>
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

        <h3>Matching</h3>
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
        <span className="field-label">Send hashed, to improve matching</span>
        <label className="check">
          <input type="checkbox" checked={sendEmail} onChange={(event) => setSendEmail(event.target.checked)} /> Email
        </label>
        <label className="check">
          <input type="checkbox" checked={sendPhone} onChange={(event) => setSendPhone(event.target.checked)} /> Phone
        </label>
        <label className="field">
          <span className="field-label">Phone country code</span>
          <input
            value={phoneCountryCode}
            inputMode="numeric"
            placeholder="e.g. 1"
            onChange={(event) => setPhoneCountryCode(event.target.value)}
          />
          <span className="hint">Added to numbers written without +. Leave empty to send only numbers written with +. Also used to match the opt-out list.</span>
        </label>
        <label className="field">
          <span className="field-label">Consent form field (optional)</span>
          <input
            value={consentKey}
            maxLength={MAX_CONVERSION_INTAKE_KEY_LENGTH}
            onChange={(event) => setConsentKey(event.target.value)}
          />
          <span className="hint">If set, a lead is sent only when this answer is yes, true or checked.</span>
        </label>

        <h3>Account</h3>
        {platform.account.map((field) => (
          <div key={field.key}>
            <AccountInput
              field={field}
              value={account[field.key] ?? ''}
              placeholder={
                field.kind === 'secret' ? (connection.hasSecret ? platform.savedSecretPlaceholder : 'Not set') : undefined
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
            Save
          </button>
        </div>
      </form>
    </div>
  )
}
