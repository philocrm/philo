import { useCallback, useState, type FormEvent } from 'react'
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
          Continue
        </button>
        <button type="button" onClick={() => setStep({ kind: 'idle' })}>
          Cancel
        </button>
      </div>
    </form>
  )

  return (
    <SettingsSection
      title="Two-step sign-in"
      description="After your password, Philo asks for a code from an authenticator app, or for a passkey."
    >
      {managed ? (
        <p className="notice">Your organization&apos;s sign-in service handles this for your account.</p>
      ) : status.data === undefined ? (
        status.error === undefined ? (
          <p className="empty">Loading…</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(status.error)}
          </p>
        )
      ) : (
        <div className="panel settings-cards">
          <SettingsCard title="Authenticator app">
            {error !== undefined && (
              <p className="notice notice-error" role="alert">
                {error}
              </p>
            )}
            {step.kind === 'codes' ? (
              <>
                <p>Save these recovery codes somewhere safe. Each works once, if you lose your phone.</p>
                <ul className="recovery-codes" aria-label="Recovery codes">
                  {step.codes.map((code) => (
                    <li key={code}>
                      <code>{code}</code>
                    </li>
                  ))}
                </ul>
                <button type="button" onClick={() => setStep({ kind: 'idle' })}>
                  I saved them
                </button>
              </>
            ) : step.kind === 'scan' ? (
              <>
                <p>Scan this with your authenticator app, or type the key into it.</p>
                {/* Server-made SVG of the setup link: no markup from anyone else. */}
                <div className="totp-qr" dangerouslySetInnerHTML={{ __html: step.enrollment.qrSvg }} />
                <p>
                  <code>{step.enrollment.secret}</code>
                </p>
                {field('Code from the app', 'code')}
              </>
            ) : status.data.totp ? (
              <>
                <p>
                  On. {status.data.recoveryCodesLeft} recovery {status.data.recoveryCodesLeft === 1 ? 'code' : 'codes'}{' '}
                  left.
                </p>
                {step.kind === 'confirm' ? (
                  field('Code from the app, or a recovery code', 'code')
                ) : (
                  <div className="row-actions">
                    <button type="button" onClick={() => setStep({ kind: 'confirm', action: 'regenerate' })}>
                      New recovery codes
                    </button>
                    {(!status.data.required || status.data.passkeys > 0) && (
                      <button type="button" onClick={() => setStep({ kind: 'confirm', action: 'remove' })}>
                        Turn off
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : step.kind === 'password' ? (
              field('Your password', 'password')
            ) : (
              <>
                <p>Off.</p>
                <button type="button" onClick={() => setStep({ kind: 'password' })}>
                  Turn on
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

  if (!passkeysSupported()) {
    return (
      <SettingsCard title="Passkeys">
        <p className="hint">This browser can&apos;t make passkeys.</p>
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
      const added = await addPasskey(answer, name.trim() || 'Passkey')
      setAdding(false)
      setPassword('')
      setName('')
      if (added.recoveryCodes !== null) setCodes(added.recoveryCodes)
      keys.refresh()
      onChange()
    } catch (caught: unknown) {
      // The device's own refusal (cancelled, timed out) is a DOMException.
      setError(caught instanceof DOMException ? 'The passkey was not made.' : peopleErrorMessage(caught))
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
    <SettingsCard title="Passkeys" description="Sign in with your fingerprint, face or device PIN instead of a code.">
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      {codes !== undefined ? (
        <>
          <p>Save these recovery codes somewhere safe. Each works once, if you lose your passkey.</p>
          <ul className="recovery-codes" aria-label="Recovery codes">
            {codes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setCodes(undefined)}>
            I saved them
          </button>
        </>
      ) : (
        <>
          {list.length > 0 && (
            <ul className="passkey-list" aria-label="Your passkeys">
              {list.map((key) => (
                <li key={key.id}>
                  <span>
                    <strong>{key.name}</strong>
                    <span className="hint">
                      {key.lastUsedAt === null
                        ? ' Not used yet'
                        : ` Last used ${new Date(key.lastUsedAt).toLocaleDateString()}`}
                    </span>
                  </span>
                  {!last && (
                    <button type="button" onClick={() => void remove(key.id)}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!hasApp && list.length > 0 && (
            <p className="hint">
              {recoveryCodesLeft} recovery {recoveryCodesLeft === 1 ? 'code' : 'codes'} left.
            </p>
          )}
          {adding ? (
            <form onSubmit={(event) => void add(event)}>
              <label className="field">
                <span className="field-label">Name</span>
                <input
                  value={name}
                  placeholder="Work laptop"
                  maxLength={60}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Your password</span>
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
                  Continue
                </button>
                <button type="button" onClick={() => setAdding(false)}>
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <button type="button" onClick={() => setAdding(true)}>
              Add a passkey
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
      title="Everyone on this server"
      description="When required, anyone without an app sets one up at their next sign-in."
    >
      <label className="check">
        <input
          type="checkbox"
          checked={settings.data.requireSecondFactor}
          disabled={!hasOwn && !settings.data.requireSecondFactor}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span>Require two-step sign-in</span>
      </label>
      {!hasOwn && <p className="hint">Turn it on for yourself first.</p>}
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </SettingsCard>
  )
}
