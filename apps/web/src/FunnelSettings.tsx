import { translate, type TranslationKey } from './i18n/index.ts'
import { useState, type FormEvent } from 'react'
import {
  createFunnel,
  deleteFunnel,
  funnelErrorMessage,
  updateFunnel,
  MAX_FUNNEL_NAME_LENGTH,
  MAX_SETTINGS_NAME_LENGTH,
  type FunnelRecord,
} from './api.ts'
import { EmailTemplates } from './EmailTemplates.tsx'
import { FunnelBookings } from './FunnelBookings.tsx'
import { FunnelChecklist } from './FunnelChecklist.tsx'
import { FunnelConversions } from './FunnelConversions.tsx'
import { FunnelFields } from './FunnelFields.tsx'
import { FormBuilder } from './FormBuilder.tsx'
import { FunnelImport } from './FunnelImport.tsx'
import { FunnelRules } from './FunnelRules.tsx'
import { FunnelSequences } from './FunnelSequences.tsx'
import { funnelsChanged, listedLeadCount, selectFunnel, useFunnels, useSelectedFunnel } from './FunnelPicker.tsx'
import { IntakeDetails } from './IntakeDetails.tsx'
import { Link, navigate } from './router.tsx'
import { SettingsCard, SettingsLayout, SettingsSection } from './SettingsLayout.tsx'
import { useSessionGuard } from './useResource.ts'

/**
 * A funnel's own settings — ADR-0009: one per intake flow, each with its own
 * stages, form, templates and the sender overrides below. The mail server,
 * From address and business name are the server's, under Server settings.
 */
export const FUNNEL_SECTIONS = {
  general: 'general',
  form: 'form',
  fields: 'fields',
  checklist: 'checklist',
  rules: 'rules',
  sequences: 'sequences',
  bookings: 'bookings',
  tracking: 'tracking',
  emails: 'emails',
  import: 'import',
} as const satisfies Record<string, TranslationKey<'funnelSettings'>>

export type FunnelSection = keyof typeof FUNNEL_SECTIONS

function funnelPath(section: FunnelSection): string {
  return section === 'general' ? '/funnel' : `/funnel/${section}`
}

function funnelNav() {
  return (Object.keys(FUNNEL_SECTIONS) as FunnelSection[]).map((section) => ({
    to: funnelPath(section),
    label: translate('funnelSettings', FUNNEL_SECTIONS[section]),
  }))
}

export interface FunnelSettingsProps {
  section?: FunnelSection
  onSessionExpired: () => void
}

/** The selected funnel's settings. Which funnel is chosen in the top bar. */
export function FunnelSettings({ section = 'general', onSessionExpired }: FunnelSettingsProps) {
  const funnels = useFunnels()
  const [funnelId] = useSelectedFunnel(funnels.data)
  useSessionGuard(funnels.error, onSessionExpired)
  const list = funnels.data ?? []
  const funnel = list.find((candidate) => candidate.id === funnelId)

  function handleChanged() {
    funnels.reload()
    funnelsChanged()
  }

  return (
    <SettingsLayout
      title={funnel === undefined ? translate('funnelSettings', 'title') : translate('funnelSettings', 'titleOf', { name: funnel.name })}
      description={translate('funnelSettings', 'intro')}
      nav={funnelNav()}
      current={funnelPath(section)}
    >
      {funnel === undefined ? (
        funnels.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {funnelErrorMessage(funnels.error)}
          </p>
        )
      ) : (
        <>
          {section === 'general' && (
            <FunnelEditor
              key={funnel.id}
              funnel={funnel}
              deletable={list.length > 1 && funnel.leadCount === 0}
              lastFunnel={list.length <= 1}
              onChanged={handleChanged}
            />
          )}
          {section === 'form' && (
            <SettingsSection
              title={translate('funnelSettings', 'form')}
              description={translate('funnelSettings', 'formIntro')}
            >
              {funnel.forms.map((form) => (
                <div key={form.id}>
                  <h3>{translate('funnelSettings', 'formPage')}</h3>
                  <FormBuilder
                    key={form.id}
                    formId={form.id}
                    funnelId={funnel.id}
                    funnelName={funnel.name}
                    onSessionExpired={onSessionExpired}
                  />
                  <h3>{translate('funnelSettings', 'ownSite')}</h3>
                  <div className="panel">
                    <IntakeDetails form={form} />
                  </div>
                </div>
              ))}
            </SettingsSection>
          )}
          {section === 'fields' && (
            <FunnelFields key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'checklist' && (
            <FunnelChecklist key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'rules' && <FunnelRules key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />}
          {section === 'sequences' && (
            <FunnelSequences key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'bookings' && (
            <FunnelBookings key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'tracking' && (
            <FunnelConversions key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'import' && (
            <FunnelImport key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
          {section === 'emails' && (
            <EmailTemplates key={funnel.id} funnelId={funnel.id} onSessionExpired={onSessionExpired} />
          )}
        </>
      )}
    </SettingsLayout>
  )
}

function openSettings(funnel: FunnelRecord) {
  selectFunnel(funnel.id)
  navigate('/funnel')
}

/** Every funnel on the server, and the way to add one. */
export function FunnelList({ onSessionExpired }: { onSessionExpired: () => void }) {
  const funnels = useFunnels()
  const [selectedId] = useSelectedFunnel(funnels.data)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  useSessionGuard(funnels.error ?? error, onSessionExpired)

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = newName.trim()
    if (busy || name === '') return
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      const created = await createFunnel(name)
      setNewName('')
      setStatus(translate('common', 'namedAdded', { name: created.name }))
      funnels.reload()
      funnelsChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  const failure = funnels.error ?? error

  return (
    <SettingsSection
      title={translate('funnelSettings', 'funnels')}
      description={translate('funnelSettings', 'funnelsIntro')}
    >
      {failure !== undefined && (
        <p className="notice notice-error" role="alert">
          {funnelErrorMessage(failure)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      {funnels.data === undefined ? (
        funnels.error === undefined && <p className="empty">{translate('common', 'loading')}</p>
      ) : (
        <ul className="panel row-list" aria-label={translate('funnelSettings', 'funnels')}>
          {funnels.data.map((funnel) => (
            <li key={funnel.id} className="row-list-item">
              <div className="row-list-main">
                <span className="row-list-title">
                  {funnel.name}
                  {funnel.isDefault && <span className="tag">{translate('funnelSettings', 'default')}</span>}
                  {funnel.id === selectedId && <span className="tag tag-accent">{translate('funnelSettings', 'selected')}</span>}
                </span>
                <span className="hint numeric">
                  {translate('funnelSettings', 'leadCount', { count: listedLeadCount(funnel) })}
                  {funnel.spamCount > 0 && translate('funnelSettings', 'spamShort', { count: funnel.spamCount })}
                </span>
              </div>
              <button type="button" aria-label={translate('funnelSettings', 'openNamed', { name: funnel.name })} onClick={() => openSettings(funnel)}>
                {translate('funnelSettings', 'settings')}
              </button>
            </li>
          ))}
        </ul>
      )}

      <form className="panel inline-form" aria-label={translate('funnelSettings', 'addTitle')} onSubmit={(event) => void handleCreate(event)}>
        <label className="field field-grow">
          <span className="field-label">{translate('funnelSettings', 'newFunnel')}</span>
          <input
            value={newName}
            placeholder={translate('funnelSettings', 'funnelName')}
            maxLength={MAX_FUNNEL_NAME_LENGTH}
            onChange={(event) => setNewName(event.target.value)}
          />
        </label>
        <button type="submit" disabled={busy || newName.trim() === ''}>
          {translate('funnelSettings', 'add')}
        </button>
        <p className="hint inline-form-hint">{translate('funnelSettings', 'addHint')}</p>
      </form>
    </SettingsSection>
  )
}

interface FunnelEditorProps {
  /** Read once, at mount. Everything after that is the editor's own state. */
  funnel: FunnelRecord
  deletable: boolean
  lastFunnel: boolean
  onChanged: () => void
}

function parseRecipients(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((address) => address.trim())
    .filter((address) => address !== '')
}

function FunnelEditor({ funnel, deletable, lastFunnel, onChanged }: FunnelEditorProps) {
  const [name, setName] = useState(funnel.name)
  const [fromName, setFromName] = useState(funnel.fromName)
  const [fromAddress, setFromAddress] = useState(funnel.fromAddress)
  const [replyTo, setReplyTo] = useState(funnel.replyTo)
  const [recipients, setRecipients] = useState(funnel.notifyRecipients.join('\n'))
  const [approval, setApproval] = useState(funnel.approval)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  async function run(action: () => Promise<unknown>, done: string) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      await action()
      setStatus(done)
      onChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void run(
      () =>
        updateFunnel(funnel.id, {
          name,
          fromName,
          fromAddress,
          replyTo,
          notifyRecipients: parseRecipients(recipients),
          ...(approval === funnel.approval ? {} : { approval }),
        }),
      translate('funnelSettings', 'saved'),
    )
  }

  function handleDelete() {
    if (!window.confirm(translate('funnelSettings', 'confirmDelete', { name: funnel.name }))) return
    void run(() => deleteFunnel(funnel.id), translate('funnelSettings', 'deleted'))
  }

  return (
    <SettingsSection title={translate('funnelSettings', 'general')}>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {funnelErrorMessage(error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      <form className="panel settings-cards" aria-label={translate('funnelSettings', 'ariaFunnel', { name: funnel.name })} onSubmit={handleSave}>
        <SettingsCard
          title={translate('funnelSettings', 'name')}
          description={
            <>
              {translate('funnelSettings', 'holds', { count: listedLeadCount(funnel) })}
              {funnel.spamCount > 0 && translate('funnelSettings', 'inSpam', { count: funnel.spamCount })}.
              {funnel.isDefault && ` ${translate('funnelSettings', 'isDefault')}`}{' '}
              {translate('funnelSettings', 'stagesOn')} <Link to="/board">{translate('funnelSettings', 'board')}</Link>.
            </>
          }
        >
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'funnelName')}</span>
            <input value={name} maxLength={MAX_FUNNEL_NAME_LENGTH} onChange={(event) => setName(event.target.value)} />
          </label>
        </SettingsCard>
        <SettingsCard
          title={translate('funnelSettings', 'sender')}
          description={translate('funnelSettings', 'senderIntro')}
        >
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'fromName')}</span>
            <input
              value={fromName}
              placeholder={translate('funnelSettings', 'sameAsServer')}
              maxLength={MAX_SETTINGS_NAME_LENGTH}
              onChange={(event) => setFromName(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'fromAddress')}</span>
            <input
              type="email"
              value={fromAddress}
              autoComplete="off"
              placeholder={translate('funnelSettings', 'sameAsServer')}
              onChange={(event) => setFromAddress(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'replyTo')}</span>
            <input
              type="email"
              value={replyTo}
              autoComplete="off"
              placeholder={translate('funnelSettings', 'sameAsServer')}
              onChange={(event) => setReplyTo(event.target.value)}
            />
          </label>
        </SettingsCard>
        <SettingsCard
          title={translate('funnelSettings', 'approveTitle')}
          description={translate('funnelSettings', 'approveIntro')}
        >
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'hold')}</span>
            <select value={approval} onChange={(event) => setApproval(event.target.value as typeof approval)}>
              <option value="off">{translate('funnelSettings', 'never')}</option>
              <option value="agents">{translate('funnelSettings', 'fromAgents')}</option>
              <option value="everyone">{translate('funnelSettings', 'fromEveryone')}</option>
            </select>
          </label>
        </SettingsCard>
        <SettingsCard title={translate('funnelSettings', 'whoNotified')} description={translate('funnelSettings', 'notifyHint')}>
          <label className="field">
            <span className="field-label">{translate('funnelSettings', 'notify')}</span>
            <textarea
              value={recipients}
              rows={3}
              placeholder={translate('funnelSettings', 'everyone')}
              onChange={(event) => setRecipients(event.target.value)}
            />
          </label>
        </SettingsCard>
        <div className="form-footer">
          <button type="submit" disabled={busy}>
            {busy ? translate('common', 'saving') : translate('funnelSettings', 'save')}
          </button>
        </div>
      </form>

      <div className="panel danger-zone">
        <div>
          <h3>{translate('funnelSettings', 'deleteTitle')}</h3>
          <p className="hint">
            {deletable
              ? translate('funnelSettings', 'deleteHint')
              : lastFunnel
                ? translate('funnelSettings', 'lastFunnel')
                : translate('funnelSettings', 'notEmpty')}
          </p>
        </div>
        {deletable && (
          <button type="button" className="danger" disabled={busy} onClick={handleDelete}>
            {translate('funnelSettings', 'delete')}
          </button>
        )}
      </div>
    </SettingsSection>
  )
}
