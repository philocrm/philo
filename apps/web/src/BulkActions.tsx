import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { translate, useT, type TranslationKey } from './i18n/index.ts'
import {
  applyBulk,
  fetchFields,
  fetchStages,
  previewBulk,
  MAX_BULK_BODY_LENGTH,
  MAX_BULK_LEADS,
  MAX_BULK_SUBJECT_LENGTH,
  type BulkAction,
  type BulkPreview,
  type BulkPreviewItem,
  type BulkResult,
  type FunnelRecord,
} from './api.ts'
import { bulkErrorMessage } from './errors.ts'
import { FieldInput, fromDraft, toDraft, type Draft } from './LeadFields.tsx'
import { useResource } from './useResource.ts'

/** Close is a move to a final stage, offered on its own — ADR-0042. */
type Kind = 'move' | 'close' | 'message'

export interface BulkActionsProps {
  leadIds: number[]
  /** How many leads the search matches, over every page. */
  total: number
  funnels: FunnelRecord[]
  /** The funnel in view, when there is one. */
  funnelId: number | undefined
  selecting: boolean
  onSelectAll: () => void
  onClear: () => void
  /** The action ran and the person has read what it did. */
  onApplied: () => void
}

/** What can be done with the ticked leads. Every action previews first. */
export function BulkActions({ leadIds, total, funnels, funnelId, selecting, onSelectAll, onClear, onApplied }: BulkActionsProps) {
  const t = useT('bulk')
  const [kind, setKind] = useState<Kind | undefined>(undefined)
  const tooMany = leadIds.length > MAX_BULK_LEADS
  const reachable = Math.min(total, MAX_BULK_LEADS)

  return (
    <>
      <div className="bulk-bar" role="group" aria-label={t('actions')}>
        <strong aria-live="polite">{t('selected', { count: leadIds.length })}</strong>
        <button type="button" disabled={tooMany} onClick={() => setKind('move')}>
          {t('move')}
        </button>
        <button type="button" disabled={tooMany} onClick={() => setKind('close')}>
          {t('close')}
        </button>
        <button type="button" disabled={tooMany} onClick={() => setKind('message')}>
          {t('message')}
        </button>
        {leadIds.length < reachable && (
          <button type="button" className="link-button" disabled={selecting} onClick={onSelectAll}>
            {selecting
              ? t('selecting')
              : total > MAX_BULK_LEADS
                ? t('selectFirst', { max: MAX_BULK_LEADS })
                : t('selectAll', { total })}
          </button>
        )}
        <button type="button" className="link-button" onClick={onClear}>
          {t('clear')}
        </button>
        {tooMany && <span className="hint">{t('tooMany', { max: MAX_BULK_LEADS })}</span>}
      </div>
      {kind !== undefined && (
        <BulkDialog
          kind={kind}
          leadIds={leadIds}
          funnels={funnels}
          funnelId={funnelId}
          onCancel={() => setKind(undefined)}
          onApplied={() => {
            setKind(undefined)
            onApplied()
          }}
        />
      )}
    </>
  )
}

const TITLES: Record<Kind, TranslationKey<'bulk'>> = { move: 'moveTitle', close: 'closeTitle', message: 'messageTitle' }

interface DialogProps {
  kind: Kind
  leadIds: number[]
  funnels: FunnelRecord[]
  funnelId: number | undefined
  onCancel: () => void
  onApplied: () => void
}

/** Three steps in one dialog: say what to do, read what would happen, read what did. */
function BulkDialog({ kind, leadIds: ticked, funnels, funnelId, onCancel, onApplied }: DialogProps) {
  const t = useT('bulk')
  // The leads as they were ticked when this opened, whatever the list does behind it.
  const [leadIds] = useState(ticked)
  const [funnel, setFunnel] = useState(funnelId ?? funnels[0]?.id)
  const [stageId, setStageId] = useState<number | undefined>(undefined)
  const [answer, setAnswer] = useState<Draft | undefined>(undefined)
  const [sendEmail, setSendEmail] = useState(false)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [asDrafts, setAsDrafts] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [previewed, setPreviewed] = useState<{ action: BulkAction; preview: BulkPreview } | undefined>(undefined)
  const [result, setResult] = useState<BulkResult | undefined>(undefined)
  const dialog = useRef<HTMLDivElement>(null)
  const step = result !== undefined ? 'result' : previewed !== undefined ? 'preview' : 'form'

  // Each step takes the focus, so Escape works and a screen reader hears it.
  useEffect(() => {
    const first = step === 'form' ? dialog.current?.querySelector<HTMLElement>('select, input, textarea') : null
    ;(first ?? dialog.current)?.focus()
  }, [step])

  const loadStages = useCallback(
    (signal: AbortSignal) => (kind === 'message' ? Promise.resolve([]) : fetchStages(signal, funnel)),
    [kind, funnel],
  )
  const loaded = useResource(loadStages)
  const loadFields = useCallback(
    (signal: AbortSignal) => (kind === 'message' || funnel === undefined ? Promise.resolve([]) : fetchFields(funnel, signal)),
    [kind, funnel],
  )
  const fields = useResource(loadFields)
  const stages = (loaded.data ?? []).filter((stage) => kind !== 'close' || stage.isTerminal)
  // One final stage is the only answer there is, so it is picked already.
  const stage = stages.find((one) => one.id === stageId) ?? (kind === 'close' && stages.length === 1 ? stages[0] : undefined)
  const asked =
    stage?.askFieldId === null || stage === undefined ? undefined : fields.data?.find((field) => field.id === stage.askFieldId)

  /** The action as filled in, or undefined with the reason on screen. */
  function readAction(): BulkAction | undefined {
    if (kind === 'message') return { type: 'message', subject, body, draft: asDrafts }
    if (stage === undefined) {
      setProblem(t('pickStage'))
      return undefined
    }
    const value = asked === undefined || answer === undefined ? null : fromDraft(asked, answer)
    if (value === undefined) {
      setProblem(translate('common', 'needsNumber', { label: asked!.label }))
      return undefined
    }
    return { type: 'move', stageId: stage.id, sendEmail, ...(value === null ? {} : { answer: value }) }
  }

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setProblem(undefined)
    try {
      await work()
    } catch (caught) {
      setProblem(bulkErrorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  function handlePreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const action = readAction()
    if (action === undefined) return
    void run(async () => setPreviewed({ action, preview: await previewBulk(leadIds, action) }))
  }

  function handleApply() {
    if (previewed === undefined) return
    const items = previewed.preview.items.flatMap(({ leadId, hash }) => (hash === null ? [] : [{ leadId, hash }]))
    void run(async () => setResult(await applyBulk(items, previewed.action)))
  }

  function leave() {
    if (busy) return
    if (result === undefined) onCancel()
    else onApplied()
  }

  return (
    <div className="modal-backdrop">
      <div
        ref={dialog}
        className="panel modal bulk-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bulk-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') leave()
        }}
      >
        <h2 id="bulk-title">{result === undefined ? t(TITLES[kind], { count: leadIds.length }) : t('resultTitle')}</h2>

        {step === 'form' && (
          <form className="bulk-dialog" onSubmit={handlePreview}>
            {kind === 'message' ? (
              <>
                <label className="field">
                  <span className="field-label">{t('subject')}</span>
                  <input value={subject} maxLength={MAX_BULK_SUBJECT_LENGTH} required onChange={(event) => setSubject(event.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">{t('body')}</span>
                  <textarea rows={8} value={body} maxLength={MAX_BULK_BODY_LENGTH} required onChange={(event) => setBody(event.target.value)} />
                </label>
                <p className="hint">
                  {t('placeholders')} <code>{'{{lead.name}}'}</code> <code>{'{{business.name}}'}</code>
                </p>
                <label className="check">
                  <input type="checkbox" checked={asDrafts} onChange={(event) => setAsDrafts(event.target.checked)} />
                  {t('asDrafts')}
                </label>
              </>
            ) : (
              <>
                {funnels.length > 1 && (
                  <label className="field">
                    <span className="field-label">{t('funnel')}</span>
                    <select
                      value={funnel}
                      onChange={(event) => {
                        setFunnel(Number(event.target.value))
                        setStageId(undefined)
                        setAnswer(undefined)
                      }}
                    >
                      {funnels.map((one) => (
                        <option key={one.id} value={one.id}>
                          {one.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {kind === 'close' && !loaded.loading && loaded.error === undefined && stages.length === 0 ? (
                  <p>{t('noTerminal')}</p>
                ) : (
                  <label className="field">
                    <span className="field-label">{t('stage')}</span>
                    <select
                      value={stage?.id ?? ''}
                      disabled={loaded.loading}
                      required
                      onChange={(event) => {
                        setStageId(event.target.value === '' ? undefined : Number(event.target.value))
                        setAnswer(undefined)
                      }}
                    >
                      <option value="">{t('pickStage')}</option>
                      {stages.map((one) => (
                        <option key={one.id} value={one.id}>
                          {one.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {asked !== undefined && (
                  <>
                    <FieldInput field={asked} draft={answer ?? toDraft(asked, undefined)} stored={undefined} issue={false} onChange={setAnswer} />
                    <p className="hint">{t('answerHint', { field: asked.label })}</p>
                  </>
                )}
                <label className="check">
                  <input type="checkbox" checked={sendEmail} onChange={(event) => setSendEmail(event.target.checked)} />
                  {t('stageEmail')}
                </label>
              </>
            )}
            <Problem text={problem ?? (loaded.error === undefined ? undefined : bulkErrorMessage(loaded.error))} />
            <div className="settings-actions">
              <button type="submit" className="primary" disabled={busy || (kind !== 'message' && stage === undefined)}>
                {busy ? t('previewing') : t('preview')}
              </button>
              <button type="button" className="link-button" disabled={busy} onClick={leave}>
                {translate('common', 'cancel')}
              </button>
            </div>
          </form>
        )}

        {step === 'preview' && previewed !== undefined && (
          <>
            <PreviewSummary action={previewed.action} preview={previewed.preview} />
            <Problem text={problem} />
            <div className="settings-actions">
              {previewed.preview.ready > 0 && (
                <button type="button" className="primary" disabled={busy} onClick={handleApply}>
                  {busy ? t('working') : applyLabel(previewed.preview)}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setPreviewed(undefined)
                  setProblem(undefined)
                }}
              >
                {t('back')}
              </button>
              <button type="button" className="link-button" disabled={busy} onClick={leave}>
                {translate('common', 'cancel')}
              </button>
            </div>
          </>
        )}

        {step === 'result' && result !== undefined && previewed !== undefined && (
          <>
            <ResultSummary preview={previewed.preview} result={result} />
            <div className="settings-actions">
              <button type="button" className="primary" onClick={leave}>
                {t('finish')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function Problem({ text }: { text: string | undefined }) {
  if (text === undefined) return null
  return (
    <p className="notice notice-error" role="alert">
      {text}
    </p>
  )
}

/** The button says what it does, so it is never just "OK". */
function applyLabel(preview: BulkPreview): string {
  const sends = preview.items.some((item) => item.email !== null && !item.email.draft)
  const count = preview.ready
  if (preview.stage !== null) return translate('bulk', sends ? 'doMoveSend' : 'doMove', { count })
  return translate('bulk', sends ? 'doSend' : 'doDraft', { count })
}

function nameOf(item: Pick<BulkPreviewItem, 'leadId' | 'name'>): string {
  return item.name ?? translate('timeline', 'leadN', { id: item.leadId })
}

const REASONS: Record<string, TranslationKey<'bulk'>> = {
  not_found: 'why_not_found',
  spam: 'why_spam',
  unchanged: 'why_unchanged',
  no_email: 'why_no_email',
  not_configured: 'why_not_configured',
  duplicate_email: 'why_duplicate_email',
  render_failed: 'why_render_failed',
  no_template: 'why_no_template',
}

function reasonText(reason: string): string {
  return translate('bulk', REASONS[reason] ?? 'why_other')
}

/** How many times each reason comes up, in the order first met. */
function tally(reasons: (string | null)[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const reason of reasons) if (reason !== null) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  return [...counts]
}

function PreviewSummary({ action, preview }: { action: BulkAction; preview: BulkPreview }) {
  const t = useT('bulk')
  const [at, setAt] = useState(0)
  const ready = preview.items.filter((item) => item.skipped === null)
  const emails = ready.filter((item) => item.email !== null)
  const drafts = emails.filter((item) => item.email?.draft === true).length
  const replaced = ready.filter((item) => item.replacesAnswer).length
  const nameless =
    action.type === 'message' && /\{\{\{?\s*lead\.name\b/.test(`${action.subject}\n${action.body}`)
      ? ready.filter((item) => item.name === null).length
      : 0
  const shown = emails[at]

  return (
    <>
      <ul>
        {ready.length === 0 && <li>{t('noneReady')}</li>}
        {preview.stage !== null && ready.length > 0 && (
          <li>
            <strong>{t('willMove', { count: ready.length, stage: preview.stage.name })}</strong>
          </li>
        )}
        {emails.length > drafts && (
          <li>
            <strong>{t('willSend', { count: emails.length - drafts })}</strong>
          </li>
        )}
        {drafts > 0 && (
          <li>
            <strong>{t('willDraft', { count: drafts })}</strong>
          </li>
        )}
        {tally(ready.map((item) => item.emailSkipped)).map(([reason, count]) => (
          <li key={`email:${reason}`}>{t('noStageEmail', { count, reason: reasonText(reason) })}</li>
        ))}
        {replaced > 0 && <li>{t('replaces', { count: replaced })}</li>}
        {tally(preview.items.map((item) => item.skipped)).map(([reason, count]) => (
          <li key={reason}>{t('leftOut', { count, reason: reasonText(reason) })}</li>
        ))}
      </ul>
      {preview.stage?.startsSequence === true && ready.length > 0 && <p className="notice notice-warn">{t('startsFollowUps')}</p>}
      {nameless > 0 && <p className="notice notice-warn">{t('blankName', { count: nameless })}</p>}

      {shown?.email != null && (
        <section className="bulk-email" aria-label={t('emailN', { n: at + 1, total: emails.length })}>
          <div className="bulk-email-head">
            <span className="hint">{t('emailN', { n: at + 1, total: emails.length })}</span>
            {emails.length > 1 && (
              <span>
                <button type="button" aria-label={t('previousEmail')} disabled={at === 0} onClick={() => setAt(at - 1)}>
                  ‹
                </button>{' '}
                <button type="button" aria-label={t('nextEmail')} disabled={at === emails.length - 1} onClick={() => setAt(at + 1)}>
                  ›
                </button>
              </span>
            )}
          </div>
          <p>
            {t('to')} <strong>{nameOf(shown)}</strong> <span className="muted">{shown.email.to}</span>
          </p>
          <p className="preview-subject">{shown.email.subject}</p>
          <p className="message-body">{shown.email.text}</p>
        </section>
      )}

      <details className="bulk-leads">
        <summary>{t('whichLeads')}</summary>
        <ul>
          {preview.items.map((item) => (
            <li key={item.leadId}>
              {nameOf(item)}{' '}
              <span className="muted">
                {item.skipped !== null
                  ? reasonText(item.skipped)
                  : item.stage !== null && t('fromStage', { stage: item.stage.name })}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </>
  )
}

function ResultSummary({ preview, result }: { preview: BulkPreview; result: BulkResult }) {
  const t = useT('bulk')
  const items = new Map(preview.items.map((item) => [item.leadId, item]))
  const named = (status: BulkResult['results'][number]['status']) =>
    result.results.filter((one) => one.status === status).map((one) => nameOf(items.get(one.leadId) ?? { leadId: one.leadId, name: null }))
  const sending = result.results.filter((one) => one.email === 'sending').length
  const drafted = result.results.filter((one) => one.email === 'draft').length
  // Skipped at the last moment (erased, say) reads as changed: the preview said it was ready.
  const changed = [...named('changed'), ...named('skipped')]
  const failed = named('failed')
  return (
    <ul role="status">
      {preview.stage !== null && <li>{t('moved', { count: result.done, stage: preview.stage.name })}</li>}
      {(sending > 0 || (preview.stage === null && drafted === 0)) && <li>{t('sending', { count: sending })}</li>}
      {drafted > 0 && <li>{t('drafted', { count: drafted })}</li>}
      {changed.length > 0 && <li>{t('changed', { count: changed.length, names: changed.join(', ') })}</li>}
      {failed.length > 0 && <li>{t('failed', { count: failed.length, names: failed.join(', ') })}</li>}
    </ul>
  )
}
