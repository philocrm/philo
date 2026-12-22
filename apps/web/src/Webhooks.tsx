import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  CHANGE_TYPES,
  createWebhook,
  deleteWebhook,
  fetchWebhooks,
  testWebhook,
  webhookErrorMessage,
  type ChangeType,
  type WebhookDelivery,
  type WebhookRecord,
} from './api.ts'
import { formatDateTime } from './format.ts'
import { useFunnels } from './FunnelPicker.tsx'
import { CopyButton } from './IntakeDetails.tsx'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

export interface WebhooksProps {
  onSessionExpired: () => void
}

const ALL_FUNNELS = 'all'

/** What each change type means, in the words of someone wiring up an automation. */
const CHANGE_LABELS: Record<ChangeType, TranslationKey<'webhooks'>> = {
  'lead.created': 'evCreated',
  'lead.updated': 'evUpdated',
  'lead.stage_changed': 'evStage',
  'lead.deleted': 'evDeleted',
  'funnel.changed': 'evFunnel',
  'lead.message': 'evMessage',
  'lead.visited': 'evVisited',
}

function describeDelivery(delivery: WebhookDelivery | null): string {
  if (delivery === null) return translate('webhooks', 'notYet')
  const outcome = delivery.ok
    ? translate('webhooks', 'ok', { status: delivery.status ?? '' })
    : (delivery.error ?? translate('webhooks', 'failed'))
  return `${outcome}, ${formatDateTime(delivery.at)}`
}

/**
 * Webhooks — ADR-0010: each change posted to a URL as it happens, for every
 * funnel or one, signed with a secret shown once; ADR-0011: optionally with a
 * header the receiver authenticates by.
 */
export function Webhooks({ onSessionExpired }: WebhooksProps) {
  const load = useCallback((signal: AbortSignal) => fetchWebhooks(signal), [])
  const hooks = useResource(load)
  const funnels = useFunnels()

  const [url, setUrl] = useState('')
  const [scope, setScope] = useState(ALL_FUNNELS)
  const [events, setEvents] = useState<ChangeType[]>([])
  const [headerName, setHeaderName] = useState('')
  const [headerValue, setHeaderValue] = useState('')
  const [secret, setSecret] = useState<string | undefined>(undefined)
  const [confirming, setConfirming] = useState<number | undefined>(undefined)
  const [tested, setTested] = useState<{ id: number; delivery: WebhookDelivery } | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(hooks.error ?? funnels.error ?? error, onSessionExpired)

  const funnelNames = new Map((funnels.data ?? []).map((funnel) => [funnel.id, funnel.name]))
  const hasHeader = headerName.trim() !== '' || headerValue.trim() !== ''
  const headerComplete = headerName.trim() !== '' && headerValue.trim() !== ''
  const canCreate = url.trim() !== '' && (!hasHeader || headerComplete)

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

  function toggle(type: ChangeType, on: boolean) {
    setEvents((current) => (on ? [...current, type] : current.filter((value) => value !== type)))
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canCreate) return
    void run(async () => {
      const created = await createWebhook({
        url: url.trim(),
        funnelId: scope === ALL_FUNNELS ? null : Number(scope),
        events,
        ...(hasHeader && { authHeader: { name: headerName.trim(), value: headerValue.trim() } }),
      })
      setSecret(created.secret)
      setUrl('')
      setEvents([])
      setHeaderName('')
      setHeaderValue('')
      hooks.reload()
    })
  }

  function handleDelete(hook: WebhookRecord) {
    if (confirming !== hook.id) {
      setConfirming(hook.id)
      return
    }
    setConfirming(undefined)
    void run(async () => {
      await deleteWebhook(hook.id)
      hooks.reload()
    })
  }

  function handleTest(hook: WebhookRecord) {
    void run(async () => {
      setTested({ id: hook.id, delivery: await testWebhook(hook.id) })
      hooks.refresh()
    })
  }

  return (
    <SettingsSection
      title={translate('settings', 'webhooks')}
      description={
        <>
          {translate('webhooks', 'introA')} <code>X-Philo-Signature: sha256=…</code>
          {translate('webhooks', 'introB')} <code>X-Philo-Timestamp</code>
          {translate('webhooks', 'introC')} <code>Authorization: Bearer …</code>
          {translate('webhooks', 'introD')}
        </>
      }
    >
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {webhookErrorMessage(error)}
        </p>
      )}

      {secret !== undefined && (
        <div className="notice notice-ok new-key" role="status">
          <p>{translate('webhooks', 'copyNow')}</p>
          <label className="field">
            <span className="field-label">{translate('webhooks', 'secret')}</span>
            <input className="new-key-secret" readOnly value={secret} onFocus={(event) => event.target.select()} />
          </label>
          <div className="settings-actions">
            <CopyButton text={secret} label={translate('webhooks', 'copySecret')} />
            <button type="button" onClick={() => setSecret(undefined)}>
              {translate('webhooks', 'done')}
            </button>
          </div>
        </div>
      )}

      <form className="panel" aria-label={translate('webhooks', 'addTitle')} onSubmit={handleCreate}>
        <div className="fields">
          <label className="field">
            <span className="field-label">{translate('webhooks', 'postTo')}</span>
            <input
              type="url"
              value={url}
              autoComplete="off"
              placeholder="https://automation.example.com/hooks/philo"
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('webhooks', 'for')}</span>
            <select value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value={ALL_FUNNELS}>{translate('webhooks', 'everyFunnel')}</option>
              {(funnels.data ?? []).map((funnel) => (
                <option key={funnel.id} value={String(funnel.id)}>
                  {funnel.name}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="field">
            <legend className="field-label">{translate('webhooks', 'when')}</legend>
            {CHANGE_TYPES.map((type) => (
              <label key={type} className="check">
                <input
                  type="checkbox"
                  checked={events.includes(type)}
                  onChange={(event) => toggle(type, event.target.checked)}
                />
                <span>{translate('webhooks', CHANGE_LABELS[type])}</span>
              </label>
            ))}
            <span className="hint">{translate('webhooks', 'tickNone')}</span>
          </fieldset>
          <label className="field">
            <span className="field-label">{translate('webhooks', 'authHeader')}</span>
            <input
              value={headerName}
              autoComplete="off"
              spellCheck={false}
              placeholder="Authorization"
              onChange={(event) => setHeaderName(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{translate('webhooks', 'headerValue')}</span>
            <input
              value={headerValue}
              autoComplete="off"
              spellCheck={false}
              placeholder="Bearer …"
              onChange={(event) => setHeaderValue(event.target.value)}
            />
          </label>
          {hasHeader && !headerComplete && <p className="hint">{translate('webhooks', 'headerBoth')}</p>}
        </div>
        <div className="settings-actions">
          <button type="submit" disabled={busy || !canCreate}>
            {busy ? translate('webhooks', 'working') : translate('webhooks', 'add')}
          </button>
        </div>
      </form>

      {hooks.data === undefined ? (
        hooks.error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {webhookErrorMessage(hooks.error)}
          </p>
        )
      ) : hooks.data.length === 0 ? (
        <p className="empty">{translate('webhooks', 'none')}</p>
      ) : (
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">{translate('webhooks', 'address')}</th>
                <th scope="col">{translate('webhooks', 'for')}</th>
                <th scope="col">{translate('webhooks', 'when')}</th>
                <th scope="col">{translate('webhooks', 'lastDelivery')}</th>
                <th scope="col">{translate('webhooks', 'action')}</th>
              </tr>
            </thead>
            <tbody>
              {hooks.data.map((hook) => {
                const delivery = tested?.id === hook.id ? tested.delivery : hook.lastDelivery
                return (
                  <tr key={hook.id}>
                    <td>
                      <code className="intake-url">{hook.url}</code>
                      {hook.authHeaderName !== null && <p className="hint">{translate('webhooks', 'sends', { header: hook.authHeaderName })}</p>}
                    </td>
                    <td>
                      {hook.funnelId === null ? translate('webhooks', 'everyFunnel') : (funnelNames.get(hook.funnelId) ?? translate('webhooks', 'aFunnel'))}
                    </td>
                    <td>{hook.events.length === 0 ? translate('webhooks', 'everyChange') : hook.events.join(', ')}</td>
                    <td>{describeDelivery(delivery)}</td>
                    <td className="row-actions">
                      <button
                        type="button"
                        aria-label={translate('webhooks', 'testNamed', { url: hook.url })}
                        disabled={busy}
                        onClick={() => handleTest(hook)}
                      >
                        {translate('webhooks', 'test')}
                      </button>
                      <button
                        type="button"
                        aria-label={confirming === hook.id ? translate('webhooks', 'confirmNamed', { url: hook.url }) : translate('webhooks', 'deleteNamed', { url: hook.url })}
                        disabled={busy}
                        onClick={() => handleDelete(hook)}
                      >
                        {confirming === hook.id ? translate('webhooks', 'confirmDelete') : translate('webhooks', 'delete')}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </SettingsSection>
  )
}
