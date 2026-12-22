import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  deleteEmailTemplate,
  emailPreviewFrameUrl,
  fetchEmailTemplates,
  fetchStages,
  previewEmailTemplate,
  sendTemplateTestEmail,
  settingsErrorMessage,
  updateEmailTemplate,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  type EmailTemplate,
  type EmailTemplateDraft,
  type EmailTemplatePreview,
  type StageRecord,
} from './api.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/**
 * What each trigger is, in the words of someone who has to decide whether to
 * switch it off. Stage emails are labelled from their stage (`labelOf`), and
 * an unknown trigger falls back to its own name rather than vanishing.
 */
const TEMPLATE_LABELS: Record<string, { title: TranslationKey<'templates'>; when: TranslationKey<'templates'> }> = {
  new_lead_notify: { title: 'notifyTitle', when: 'notifyWhen' },
  new_lead_ack: { title: 'ackTitle', when: 'ackWhen' },
}

/** The variables a template may use — DESIGN.md (Email). Anything else renders empty. */
const VARIABLES = [
  '{{lead.name}}',
  '{{lead.email}}',
  '{{lead.phone}}',
  '{{lead.source}}',
  '{{lead.fields.<answer>}}',
  '{{business.name}}',
  '{{funnel.name}}',
  '{{lead_url}}',
]

const STAGE_PREFIX = 'stage_changed:'

function stageIdOf(trigger: string): number | undefined {
  if (!trigger.startsWith(STAGE_PREFIX)) return undefined
  const id = Number(trigger.slice(STAGE_PREFIX.length))
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function labelOf(trigger: string, stages: StageRecord[]): { title: string; when: string } {
  const stageId = stageIdOf(trigger)
  if (stageId === undefined) {
    const known = TEMPLATE_LABELS[trigger]
    if (known === undefined) return { title: trigger, when: '' }
    return { title: translate('templates', known.title), when: translate('templates', known.when) }
  }
  const name = stages.find((stage) => stage.id === stageId)?.name ?? translate('templates', 'stageN', { id: stageId })
  return { title: translate('templates', 'stageTitle', { name }), when: translate('templates', 'stageWhen', { name }) }
}

/** A stage email added on this screen and not saved yet. */
function blankTemplate(trigger: string): EmailTemplate {
  return { trigger, subject: '', body: '', textBody: null, enabled: true, updatedAt: '' }
}

export interface EmailTemplatesProps {
  /** Whose templates. Omitted, the server answers for the default funnel. */
  funnelId?: number
  onSessionExpired: () => void
}

export function EmailTemplates({ funnelId, onSessionExpired }: EmailTemplatesProps) {
  const load = useCallback((signal: AbortSignal) => fetchEmailTemplates(signal, funnelId), [funnelId])
  const templates = useResource(load)
  const loadStages = useCallback((signal: AbortSignal) => fetchStages(signal, funnelId), [funnelId])
  const stages = useResource(loadStages)
  const error = templates.error ?? stages.error
  useSessionGuard(error, onSessionExpired)
  /** Stage emails added here and not yet saved — ADR-0019. */
  const [added, setAdded] = useState<string[]>([])
  const [adding, setAdding] = useState('')

  const stored = templates.data ?? []
  const shown = [
    ...stored,
    ...added.filter((trigger) => !stored.some((template) => template.trigger === trigger)).map(blankTemplate),
  ]
  const stageList = stages.data ?? []
  const free = stageList.filter((stage) => !shown.some((template) => template.trigger === `${STAGE_PREFIX}${stage.id}`))

  function handleAdd() {
    if (adding === '') return
    setAdded((current) => [...current, `${STAGE_PREFIX}${adding}`])
    setAdding('')
  }

  function handleDeleted(trigger: string) {
    setAdded((current) => current.filter((candidate) => candidate !== trigger))
    templates.refresh()
  }

  return (
    <SettingsSection title={translate('templates', 'title')}>
      {templates.data === undefined || templates.loading ? (
        error === undefined ? (
          <p className="empty">{translate('common', 'loading')}</p>
        ) : (
          <p className="notice notice-error" role="alert">
            {settingsErrorMessage(error)}
          </p>
        )
      ) : (
        <>
          <p className="hint templates-help">
            {translate('templates', 'variables')}{' '}
            {VARIABLES.map((variable, index) => (
              <span key={variable}>
                {index === 0 ? '' : ', '}
                <code>{variable}</code>
              </span>
            ))}
            . {translate('templates', 'variablesAfter')}
          </p>
          {/* Keyed by funnel too: each editor reads its template once, at mount. */}
          {shown.map((template) => (
            <TemplateEditor
              key={`${funnelId}:${template.trigger}`}
              template={template}
              funnelId={funnelId}
              label={labelOf(template.trigger, stageList)}
              onDeleted={stageIdOf(template.trigger) === undefined ? undefined : () => handleDeleted(template.trigger)}
            />
          ))}
          {free.length > 0 && (
            <div className="panel template-add">
              <label className="field">
                <span className="field-label">{translate('templates', 'addStage')}</span>
                <select value={adding} onChange={(event) => setAdding(event.target.value)}>
                  <option value="">{translate('templates', 'chooseStage')}</option>
                  {free.map((stage) => (
                    <option key={stage.id} value={String(stage.id)}>
                      {stage.name}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" disabled={adding === ''} onClick={handleAdd}>
                {translate('templates', 'addStageButton')}
              </button>
              <p className="hint">
                {translate('templates', 'addHint')}
              </p>
            </div>
          )}
        </>
      )}
    </SettingsSection>
  )
}

interface TemplateEditorProps {
  /** Read once, at mount. Everything after that is the editor's own state. */
  template: EmailTemplate
  funnelId: number | undefined
  label: { title: string; when: string }
  /** Stage emails only: they can be removed, the arrival pair cannot. */
  onDeleted?: (() => void) | undefined
}

function TemplateEditor({ template, funnelId, label, onDeleted }: TemplateEditorProps) {
  const [subject, setSubject] = useState(template.subject)
  const [body, setBody] = useState(template.body)
  /** The plain-text part's own source, or null: made from the HTML when sent — #175. */
  const [textBody, setTextBody] = useState<string | null>(template.textBody)
  const [tab, setTab] = useState<'html' | 'text'>('html')
  /** What the Plain text tab shows while the text is made from the HTML. */
  const [madeText, setMadeText] = useState<EmailTemplatePreview | undefined>(undefined)
  const [enabled, setEnabled] = useState(template.enabled)
  /** Empty means the server's sample lead. A string, so a half-typed id is not a number. */
  const [leadId, setLeadId] = useState('')
  const [preview, setPreview] = useState<EmailTemplatePreview | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)

  const [saved, setSaved] = useState(template.updatedAt !== '')

  /** The boxes as they stand, so preview and test-send never need a save first. */
  function draft(): EmailTemplateDraft {
    const id = Number(leadId)
    return {
      subject,
      body,
      textBody,
      ...(leadId.trim() !== '' && Number.isInteger(id) && id > 0 ? { leadId: id } : {}),
    }
  }

  async function run(action: () => Promise<string>) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void run(async () => {
      const stored = await updateEmailTemplate(template.trigger, { subject, body, textBody, enabled }, funnelId)
      // Answered with what was stored, so the boxes show the trimmed subject the
      // server actually kept rather than what was typed at it.
      setSubject(stored.subject)
      setBody(stored.body)
      setTextBody(stored.textBody)
      setEnabled(stored.enabled)
      setSaved(true)
      // A preview describes the boxes it was taken from. Leaving one up next to
      // "Template saved." would let it be read as a picture of what was stored.
      setPreview(undefined)
      return translate('templates', 'saved')
    })
  }

  function handlePreview() {
    void run(async () => {
      // Dropped before the round trip, so a refused draft leaves an error rather
      // than an error next to the output of the source it replaced.
      setPreview(undefined)
      setPreview(await previewEmailTemplate(template.trigger, draft(), funnelId))
      return translate('templates', 'previewUpdated')
    })
  }

  /**
   * The text made from the boxes as they stand. Asked of the server rather
   * than worked out here, so the tab shows exactly what would be sent.
   */
  async function makeText(): Promise<EmailTemplatePreview> {
    const made = await previewEmailTemplate(template.trigger, { ...draft(), textBody: null }, funnelId)
    setMadeText(made)
    return made
  }

  function showTab(next: 'html' | 'text') {
    setTab(next)
    if (next !== 'text' || textBody !== null) return
    setMadeText(undefined)
    setError(undefined)
    makeText().catch(setError)
  }

  function handleEditText() {
    void run(async () => {
      // Started from the body's source, so every {{variable}} is still in it.
      setTextBody((madeText ?? (await makeText())).generatedTextSource)
      return translate('templates', 'editingText')
    })
  }

  function handleUseMadeText() {
    setTextBody(null)
    setStatus(undefined)
    setMadeText(undefined)
    setError(undefined)
    makeText().catch(setError)
  }

  function handleDelete() {
    if (onDeleted === undefined) return
    if (!saved) {
      onDeleted()
      return
    }
    void run(async () => {
      await deleteEmailTemplate(template.trigger, funnelId)
      onDeleted()
      return translate('templates', 'deleted')
    })
  }

  function handleTest() {
    void run(async () => translate('templates', 'testSent', { to: await sendTemplateTestEmail(template.trigger, draft(), funnelId) }))
  }

  return (
    <form className="panel template-editor" aria-label={label.title} onSubmit={handleSave}>
      <h3>{label.title}</h3>
      {label.when !== '' && <p className="hint">{label.when}</p>}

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

      <div className="fields">
        <label className="check">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>{translate('templates', 'send')}</span>
        </label>
        <label className="field">
          <span className="field-label">{translate('templates', 'subject')}</span>
          <input
            value={subject}
            maxLength={MAX_TEMPLATE_SUBJECT_LENGTH}
            autoComplete="off"
            onChange={(event) => setSubject(event.target.value)}
          />
        </label>
        <div className="template-parts">
          <div className="template-tabs" role="tablist" aria-label={translate('templates', 'body')}>
            <button
              type="button"
              role="tab"
              id={`${template.trigger}-tab-html`}
              aria-selected={tab === 'html'}
              aria-controls={`${template.trigger}-panel`}
              onClick={() => showTab('html')}
            >
              {translate('templates', 'html')}
            </button>
            <button
              type="button"
              role="tab"
              id={`${template.trigger}-tab-text`}
              aria-selected={tab === 'text'}
              aria-controls={`${template.trigger}-panel`}
              onClick={() => showTab('text')}
            >
              {translate('templates', 'plain')}
            </button>
          </div>
          <div
            role="tabpanel"
            id={`${template.trigger}-panel`}
            aria-labelledby={`${template.trigger}-tab-${tab}`}
            className="template-part"
          >
            {tab === 'html' ? (
              <label className="field">
                <span className="field-label">{translate('templates', 'bodyHtml')}</span>
                <textarea
                  className="template-body"
                  value={body}
                  rows={10}
                  maxLength={MAX_TEMPLATE_BODY_LENGTH}
                  onChange={(event) => setBody(event.target.value)}
                />
              </label>
            ) : textBody === null ? (
              <>
                <p className="hint">
                  {translate('templates', 'plainCopy', {
                    lead:
                      madeText?.leadId == null
                        ? translate('templates', 'sampleLead')
                        : translate('templates', 'leadN', { id: madeText.leadId }),
                  })}
                </p>
                {madeText === undefined ? (
                  <p className="empty">{translate('templates', 'making')}</p>
                ) : (
                  <pre className="template-text" aria-label={translate('templates', 'asSent')}>
                    {madeText.text}
                  </pre>
                )}
                <div>
                  <button type="button" disabled={busy} onClick={handleEditText}>
                    {translate('templates', 'editPlain')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <label className="field">
                  <span className="field-label">{translate('templates', 'plain')}</span>
                  <textarea
                    className="template-body"
                    value={textBody}
                    rows={10}
                    maxLength={MAX_TEMPLATE_BODY_LENGTH}
                    onChange={(event) => setTextBody(event.target.value)}
                  />
                </label>
                <p className="hint">
                  {translate('templates', 'plainHint')}
                </p>
                <div>
                  <button type="button" className="link-button" disabled={busy} onClick={handleUseMadeText}>
                    {translate('templates', 'remake')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
        <label className="field template-lead">
          <span className="field-label">{translate('templates', 'previewAgainst')}</span>
          <input
            type="number"
            min={1}
            value={leadId}
            placeholder={translate('templates', 'sample')}
            onChange={(event) => setLeadId(event.target.value)}
          />
        </label>
      </div>

      <div className="settings-actions">
        <button type="submit" disabled={busy}>
          {busy ? translate('templates', 'working') : translate('templates', 'saveTemplate')}
        </button>
        <button type="button" disabled={busy} onClick={handlePreview}>
          {translate('templates', 'preview')}
        </button>
        <button type="button" disabled={busy} onClick={handleTest}>
          {translate('templates', 'testMe')}
        </button>
        {onDeleted !== undefined && (
          <button type="button" className="link-button" disabled={busy} onClick={handleDelete}>
            {saved ? translate('templates', 'delete') : translate('templates', 'discard')}
          </button>
        )}
        <span className="hint">{translate('templates', 'previewHint')}</span>
      </div>

      {preview !== undefined && <Preview preview={preview} title={label.title} />}
    </form>
  )
}

function Preview({ preview, title }: { preview: EmailTemplatePreview; title: string }) {
  return (
    <div className="template-preview">
      <p className="field-label">{translate('templates', 'subject')}</p>
      <p className="preview-subject">{preview.subject}</p>
      <p className="field-label">{translate('templates', 'body')}</p>
      <PreviewFrame html={preview.body} title={translate('templates', 'previewTitle', { title })} />
      <p className="field-label">{preview.textGenerated ? translate('templates', 'plainMade') : translate('templates', 'plain')}</p>
      <pre className="template-text" aria-label={translate('templates', 'plainTitle', { title })}>
        {preview.text}
      </pre>
      <p className="hint">
        {preview.leadId === null
          ? translate('templates', 'renderedSample')
          : translate('templates', 'renderedLead', { id: preview.leadId })}
      </p>
    </div>
  )
}

const FRAME_READY = 'philo:email-preview-ready'
const FRAME_RENDER = 'philo:email-preview'

/**
 * The body is HTML an operator wrote and a lead's answers were rendered into,
 * so it must not run against this origin's session. It is not a `srcdoc` frame
 * here: that would inherit this page's Content-Security-Policy, which strips
 * the inline styles and remote images an email is made of. Instead the
 * server's preview page is framed (packages/server/src/email/preview-frame.ts)
 * and handed the HTML; it renders it in a `sandbox=""` frame of its own, under
 * a policy that allows styles and images and no script.
 *
 * `allow-scripts` alone, never `allow-same-origin`: the page's own script runs
 * in an opaque origin and can reach nothing of this one. Being opaque, it can
 * only be addressed as `'*'`, which is safe because the window is the one this
 * frame loaded and nothing in it can navigate it elsewhere.
 */
export function PreviewFrame({ html, title }: { html: string; title: string }) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const ready = useRef(false)

  useEffect(() => {
    const frame = frameRef.current
    const send = () => frame?.contentWindow?.postMessage({ type: FRAME_RENDER, html }, '*')
    const onMessage = (event: MessageEvent) => {
      if (frame === null || event.source !== frame.contentWindow) return
      if ((event.data as { type?: unknown } | null)?.type !== FRAME_READY) return
      ready.current = true
      send()
    }
    window.addEventListener('message', onMessage)
    // A new preview while the page is already up: it will not ask again.
    if (ready.current) send()
    return () => window.removeEventListener('message', onMessage)
  }, [html])

  return (
    <iframe
      ref={frameRef}
      className="preview-body"
      title={title}
      sandbox="allow-scripts"
      src={emailPreviewFrameUrl()}
    />
  )
}
