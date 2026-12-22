import { useCallback, useState, type FormEvent } from 'react'
import { ApiError } from '@philo/sdk'
import {
  confirmTotp,
  fetchSecondFactor,
  fetchSecuritySettings,
  peopleErrorMessage,
  regenerateRecoveryCodes,
  removeSecondFactor,
  startTotp,
  updateSecuritySettings,
  type TotpEnrollment,
} from './api.ts'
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
      description="After your password, Philo asks for a code from an authenticator app on your phone."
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
                    {!status.data.required && (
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
          {isAdmin && <RequireForEveryone hasOwn={status.data.totp} />}
        </div>
      )}
    </SettingsSection>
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
