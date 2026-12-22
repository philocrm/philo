import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  fetchPeople,
  invitePerson,
  issueResetLink,
  peopleErrorMessage,
  reinvitePerson,
  resetSecondFactor,
  updatePerson,
  MAX_PERSON_NAME_LENGTH,
  type PeopleList,
  type Person,
  type PersonStatus,
  type Role,
} from './api.ts'
import { formatDateTime } from './format.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export interface PeopleProps {
  /** Your own row: nobody changes their own role or deactivates themself (ADR-0012). */
  currentUserId: number
  onSessionExpired: () => void
}

const ROLE_LABELS: Record<Role, TranslationKey<'people'>> = { user: 'user', admin: 'admin' }

const STATUS_LABELS: Record<PersonStatus, TranslationKey<'people'>> = {
  active: 'active',
  invited: 'invited',
  disabled: 'deactivated',
  no_access: 'noAccess',
}

/** A link from the one response that carries it — never refetched, gone once dismissed. */
interface ShownLink {
  purpose: 'invite' | 'reset'
  email: string
  url: string
  expiresAt: string
}

function displayName(person: Person): string {
  return person.name ?? person.email
}

/**
 * People — ADR-0012. Who may sign in and as what: an admin invites, changes
 * roles, deactivates and reactivates, and issues reset links. With an external
 * IdP the IdP admits people and may own their roles, so only deactivation —
 * which Philo enforces whatever the IdP says — stays here.
 */
export function People({ currentUserId, onSessionExpired }: PeopleProps) {
  const load = useCallback((signal: AbortSignal) => fetchPeople(signal), [])
  const people = useResource(load)
  useSessionGuard(people.error, onSessionExpired)

  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [role, setRole] = useState<Role>('user')
  const [link, setLink] = useState<ShownLink | undefined>(undefined)
  /** Which person the Deactivate button is waiting for a second click on. */
  const [confirming, setConfirming] = useState<number | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(error, onSessionExpired)

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  /** As ApiKeys does: a change lands on a loaded list, or the list is asked for again. */
  function applyToList(person: Person) {
    const current = people.data
    if (current === undefined) {
      people.reload()
      return
    }
    const known = current.users.some((row) => row.id === person.id)
    const users = known ? current.users.map((row) => (row.id === person.id ? person : row)) : [...current.users, person]
    people.set({ ...current, users })
  }

  function handleInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (email.trim() === '') return
    void run(async () => {
      const trimmedName = name.trim()
      const invited = await invitePerson({ email: email.trim(), role, name: trimmedName === '' ? null : trimmedName })
      setLink({ purpose: 'invite', email: invited.user.email, url: invited.inviteUrl, expiresAt: invited.expiresAt })
      setEmail('')
      setName('')
      setRole('user')
      applyToList(invited.user)
    })
  }

  function handleRole(person: Person, next: Role) {
    void run(async () => applyToList(await updatePerson(person.id, { role: next })))
  }

  function handleDeactivate(person: Person) {
    if (confirming !== person.id) {
      setConfirming(person.id)
      return
    }
    setConfirming(undefined)
    void run(async () => {
      applyToList(await updatePerson(person.id, { disabled: true }))
      // Deactivation voids their pending links, so one on screen would mislead.
      if (link?.email === person.email) setLink(undefined)
    })
  }

  function handleReactivate(person: Person) {
    void run(async () => applyToList(await updatePerson(person.id, { disabled: false })))
  }

  function handleReinvite(person: Person) {
    void run(async () => {
      const invited = await reinvitePerson(person.id)
      setLink({ purpose: 'invite', email: invited.user.email, url: invited.inviteUrl, expiresAt: invited.expiresAt })
    })
  }

  function handleReset(person: Person) {
    void run(async () => {
      const reset = await issueResetLink(person.id)
      setLink({ purpose: 'reset', email: person.email, url: reset.resetUrl, expiresAt: reset.expiresAt })
    })
  }

  function handleResetSecondFactor(person: Person) {
    void run(async () => {
      await resetSecondFactor(person.id)
      people.refresh()
    })
  }

  const list = people.data

  return (
    <SettingsSection
      title={translate('settings', 'people')}
      description={translate('people', 'intro')}
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {peopleErrorMessage(error)}
        </p>
      )}

      {link !== undefined && <OneTimeLink key={link.url} link={link} onDismiss={() => setLink(undefined)} />}

      {list !== undefined && <IdpNote list={list} />}

      {list?.invites === true && (
        <form className="panel people-invite" aria-label={translate('people', 'invite')} onSubmit={handleInvite}>
          <div className="field-row field-row-end">
            <label className="field field-grow">
              <span className="field-label">{translate('people', 'email')}</span>
              <input
                type="email"
                value={email}
                autoComplete="off"
                placeholder="colleague@example.com"
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
            <label className="field field-grow">
              <span className="field-label">{translate('people', 'nameOptional')}</span>
              <input
                value={name}
                autoComplete="off"
                maxLength={MAX_PERSON_NAME_LENGTH}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{translate('people', 'role')}</span>
              <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
                <option value="user">{translate('people', ROLE_LABELS.user)}</option>
                <option value="admin">{translate('people', ROLE_LABELS.admin)}</option>
              </select>
            </label>
            <button type="submit" disabled={busy || email.trim() === ''}>
              {busy ? translate('people', 'working') : translate('people', 'inviteButton')}
            </button>
          </div>
          <p className="hint">
            {translate('people', 'inviteHint')}
          </p>
        </form>
      )}

      {list === undefined ? (
        people.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {peopleErrorMessage(people.error)}
          </p>
        )
      ) : (
        <div className="grid-scroll">
          <table className="grid people-grid">
            <thead>
              <tr>
                <th scope="col">{translate('people', 'name')}</th>
                <th scope="col">{translate('people', 'email')}</th>
                <th scope="col">{translate('people', 'role')}</th>
                <th scope="col">{translate('people', 'status')}</th>
                <th scope="col">{translate('people', 'actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.users.map((person) => {
                const self = person.id === currentUserId
                const label = displayName(person)
                return (
                  <tr key={person.id}>
                    <td>
                      {person.name ?? <span className="muted">—</span>}
                      {self && <span className="tag tag-accent people-you">{translate('people', 'you')}</span>}
                    </td>
                    <td>{person.email}</td>
                    <td>
                      {self || list.rolesManagedByIdp ? (
                        person.role === null ? (
                          <span className="muted">—</span>
                        ) : (
                          translate('people', ROLE_LABELS[person.role])
                        )
                      ) : (
                        <select
                          aria-label={translate('people', 'roleFor', { label })}
                          value={person.role ?? ''}
                          disabled={busy}
                          onChange={(event) => handleRole(person, event.target.value as Role)}
                        >
                          {person.role === null && <option value="">—</option>}
                          <option value="user">{translate('people', ROLE_LABELS.user)}</option>
                          <option value="admin">{translate('people', ROLE_LABELS.admin)}</option>
                        </select>
                      )}
                    </td>
                    <td>
                      <span className={person.status === 'active' ? 'tag' : 'tag tag-muted'}>
                        {translate('people', STATUS_LABELS[person.status])}
                      </span>
                    </td>
                    <td>
                      {!self && (
                        <div className="row-actions">
                          {list.invites && person.status === 'invited' && (
                            <button
                              type="button"
                              aria-label={translate('people', 'newInviteFor', { label })}
                              disabled={busy}
                              onClick={() => handleReinvite(person)}
                            >
                              {translate('people', 'newInvite')}
                            </button>
                          )}
                          {list.invites && (person.status === 'active' || person.status === 'no_access') && (
                            <button
                              type="button"
                              aria-label={translate('people', 'resetFor', { label })}
                              disabled={busy}
                              onClick={() => handleReset(person)}
                            >
                              {translate('people', 'resetLink')}
                            </button>
                          )}
                          {list.secondFactorIds.includes(person.id) && (
                            <button
                              type="button"
                              aria-label={translate('people', 'twoStepOffFor', { label })}
                              disabled={busy}
                              onClick={() => handleResetSecondFactor(person)}
                            >
                              {translate('people', 'twoStepOff')}
                            </button>
                          )}
                          {person.status === 'disabled' ? (
                            <button
                              type="button"
                              aria-label={translate('people', 'reactivateNamed', { label })}
                              disabled={busy}
                              onClick={() => handleReactivate(person)}
                            >
                              {translate('people', 'reactivate')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={confirming === person.id ? translate('people', 'confirmNamed', { label }) : translate('people', 'deactivateNamed', { label })}
                              disabled={busy}
                              onClick={() => handleDeactivate(person)}
                            >
                              {confirming === person.id ? translate('people', 'confirmDeactivate') : translate('people', 'deactivate')}
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">
        {translate('people', 'deactivateHint')}
      </p>
    </SettingsSection>
  )
}

/** With an external IdP: who comes in, and maybe as what, is decided there. */
function IdpNote({ list }: { list: PeopleList }) {
  if (list.invites && !list.rolesManagedByIdp) return null
  const parts: string[] = []
  if (!list.invites) {
    parts.push(translate('people', 'idp'))
  }
  if (list.rolesManagedByIdp) {
    parts.push(translate('people', 'idpRoles'))
  }
  return <p className="notice">{parts.join(' ')}</p>
}

/**
 * The link, the only time it exists anywhere but the admin's hands — the
 * server stores only its hash. Readonly rather than plain text so it can be
 * selected and copied on a phone, as an API key's secret can.
 */
function OneTimeLink({ link, onDismiss }: { link: ShownLink; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false)

  function copy() {
    // Absent on plain-http origins other than localhost; the box always works.
    void navigator.clipboard?.writeText(link.url).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  }

  return (
    <div className="notice notice-ok new-key" role="status">
      <p>
        {link.purpose === 'invite'
          ? translate('people', 'sendInvite', { email: link.email })
          : translate('people', 'sendReset', { email: link.email })}
      </p>
      <label className="field">
        <span className="field-label">
          {translate('people', link.purpose === 'invite' ? 'inviteLinkFor' : 'resetLinkFor', { email: link.email })}
        </span>
        <input className="new-key-secret" readOnly value={link.url} onFocus={(event) => event.target.select()} />
      </label>
      <p className="hint">{translate('people', 'worksOnce', { date: formatDateTime(link.expiresAt) })}</p>
      <div className="settings-actions">
        <button type="button" onClick={copy}>
          {copied ? translate('people', 'copied') : translate('people', 'copy')}
        </button>
        <button type="button" onClick={onDismiss}>
          {translate('people', 'done')}
        </button>
      </div>
    </div>
  )
}
