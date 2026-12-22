import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useMemo, useState, type ChangeEvent, type FormEvent } from 'react'
import { saveBlob } from './saveBlob.ts'
import {
  addLeadNote,
  apiErrorMessage,
  addSuppression,
  deleteLead,
  suppressionErrorMessage,
  downloadAttachment,
  fetchChecklist,
  fetchFields,
  fetchLead,
  fetchPeople,
  fetchStages,
  moveLeadStage,
  promoteLead,
  removeAttachment,
  updateLeadChecklist,
  updateLeadDetails,
  updateLeadFieldValues,
  updateLeadNextStep,
  uploadAttachment,
  CONTACT_KINDS,
  MAX_ATTACHMENT_BYTES,
  MAX_DETAIL_KEY_LENGTH,
  MAX_NOTE_LENGTH,
  type ContactKind,
  type Attribution,
  type LeadAttachmentRecord,
  fetchAiEnabled,
  suggestLeadFields,
  suggestLeadNextStep,
  type LeadDetail as LeadDetailRecord,
  type RelatedLead,
} from './api.ts'
import { ApiError, firstFailure, ShownError } from './http.ts'
import {
  actorLabel,
  describeEvent,
  formatBytes,
  formatDateTime,
  formatDay,
  formatElapsed,
  formatFieldValue,
  humanizeKey,
  leadTitle,
} from './format.ts'
import { useFunnels } from './FunnelPicker.tsx'
import { LeadBriefPanel } from './LeadBrief.tsx'
import { LeadChecklistPanel } from './LeadChecklist.tsx'
import { LeadFieldsPanel } from './LeadFields.tsx'
import { LeadMessagesPanel } from './LeadMessages.tsx'
import { LeadBookingsPanel } from './LeadBookings.tsx'
import { LeadPortalPanel } from './LeadPortal.tsx'
import { LeadSequencePanel } from './LeadSequence.tsx'
import { LeadVisitsPanel } from './LeadVisits.tsx'
import {
  EMPTY_NOTE_NEXT_STEP,
  NextStepPanel,
  NoteNextStepFields,
  noteNextStep,
  type NoteNextStepState,
} from './LeadNextStep.tsx'
import { Link, navigate } from './router.tsx'
import { useStageEmailMover } from './StageEmailPrompt.tsx'
import { useLiveChanges } from './live.ts'
import { useResource, useSessionGuard } from './useResource.ts'

export interface LeadDetailProps {
  leadId: number
  /** Timeline entries by this user read as "You" — see actorLabel. */
  currentUserId: number
  onSessionExpired: () => void
}

/**
 * Who each colleague is, for the timeline. Only a nicety: a failure leaves the
 * timeline saying "A user", and is no reason to put an error on the lead.
 */
function usePeopleNames(): ReadonlyMap<number, string> | undefined {
  const load = useCallback((signal: AbortSignal) => fetchPeople(signal), [])
  const people = useResource(load)
  return useMemo(
    () => (people.data === undefined ? undefined : new Map(people.data.users.map((person) => [person.id, person.name ?? person.email]))),
    [people.data],
  )
}

const CONTACT_KIND_LABELS: Record<ContactKind, TranslationKey<'lead'>> = {
  call: 'kindCall',
  email: 'kindEmail',
  text: 'kindText',
  meeting: 'kindMeeting',
}

/** `<input type="datetime-local">` speaks the reader's own zone with no offset; the API wants one. */
function localInputToIso(value: string): string | undefined {
  if (value === '') return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function LeadDetail({ leadId, currentUserId, onSessionExpired }: LeadDetailProps) {
  const [note, setNote] = useState('')
  /** Empty: a plain note. Set: the note records reaching the lead — ADR-0014. */
  const [contactKind, setContactKind] = useState<ContactKind | ''>('')
  /** Empty: it happened now. */
  const [contactedAt, setContactedAt] = useState('')
  /** What a contact note does to the next step — ADR-0017. */
  const [noteStep, setNoteStep] = useState<NoteNextStepState>(EMPTY_NOTE_NEXT_STEP)
  const [actionError, setActionError] = useState<unknown>(undefined)
  const [busy, setBusy] = useState(false)
  const stageMover = useStageEmailMover()

  const loadLead = useCallback((signal: AbortSignal) => fetchLead(leadId, signal), [leadId])
  const lead = useResource(loadLead)

  // The stages of the lead's own funnel — ADR-0009 — so nothing is fetched until
  // the lead says which funnel that is.
  const funnelId = lead.data?.funnelId
  const loadStages = useCallback(
    (signal: AbortSignal) => (funnelId === undefined ? Promise.resolve(undefined) : fetchStages(signal, funnelId)),
    [funnelId],
  )
  const stages = useResource(loadStages)
  const loadFields = useCallback(
    (signal: AbortSignal) => (funnelId === undefined ? Promise.resolve(undefined) : fetchFields(funnelId, signal)),
    [funnelId],
  )
  const fieldDefinitions = useResource(loadFields)
  const loadAi = useCallback((signal: AbortSignal) => fetchAiEnabled(signal), [])
  const aiEnabled = useResource(loadAi)
  const loadChecklist = useCallback(
    (signal: AbortSignal) => (funnelId === undefined ? Promise.resolve(undefined) : fetchChecklist(funnelId, signal)),
    [funnelId],
  )
  const checklistItems = useResource(loadChecklist)
  const funnels = useFunnels()
  const people = usePeopleNames()
  const [deletedElsewhere, setDeletedElsewhere] = useState(false)

  function refreshFunnel() {
    stages.refresh()
    funnels.refresh()
    fieldDefinitions.refresh()
    checklistItems.refresh()
  }

  // Somebody else — an agent, a teammate, another tab — changing this lead or
  // its funnel while it is open.
  useLiveChanges((events) => {
    const touched = events.filter((event) => (event.data.lead?.id ?? event.data.leadId) === leadId)
    if (touched.some((event) => event.type === 'lead.deleted')) setDeletedElsewhere(true)
    else if (touched.length > 0) lead.refresh()
    if (events.some((event) => event.type === 'funnel.changed' || event.type === 'lead.stage_changed')) refreshFunnel()
    // The overall checklist result is derived from the funnel's items on the
    // server, so a change to the items changes the lead as read.
    if (touched.length === 0 && events.some((event) => event.type === 'funnel.changed')) lead.refresh()
  }, () => {
    lead.refresh()
    refreshFunnel()
  })

  // A 401 anywhere wins over an earlier non-401, so a blip on the funnel
  // request cannot leave the reader stranded on an authenticated screen.
  const error = firstFailure(lead.error, stages.error, funnels.error, fieldDefinitions.error, checklistItems.error, actionError)
  useSessionGuard(error, onSessionExpired)

  /** Every mutation answers with the whole lead, so the screen updates from the response. */
  async function run(action: () => Promise<LeadDetailRecord>) {
    setBusy(true)
    setActionError(undefined)
    try {
      const next = await action()
      // Only a read carries the repeat-applicant hint; keep it across an edit.
      const known = lead.data?.related
      lead.set(next.related === undefined && known !== undefined ? { ...next, related: known } : next)
      return true
    } catch (caught) {
      setActionError(caught)
      return false
    } finally {
      setBusy(false)
    }
  }

  /** Into another funnel, at its first stage — how a lead that came in the wrong door is corrected. */
  function handleMoveFunnel(target: number) {
    void run(async () => {
      const [first] = await fetchStages(undefined, target)
      if (first === undefined) throw new Error('that funnel has no stages')
      return moveLeadStage(leadId, first.id)
    })
  }

  async function handleNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = note.trim()
    if (busy || trimmed === '') return
    const nextStep = contactKind === '' || record === undefined ? undefined : noteNextStep(noteStep, record.nextStep)
    const input =
      contactKind === ''
        ? trimmed
        : { note: trimmed, contact: contactKind, contactedAt: localInputToIso(contactedAt), nextStep }
    // Cleared only on success, so a failed send does not lose what was typed.
    if (await run(() => addLeadNote(leadId, input))) {
      setNote('')
      setContactKind('')
      setContactedAt('')
      setNoteStep(EMPTY_NOTE_NEXT_STEP)
    }
  }

  const record = lead.data
  const missing = lead.error instanceof ApiError && lead.error.status === 404

  if (record === undefined) {
    if (lead.error !== undefined) {
      return (
        <section className="screen">
          <p className="notice notice-error" role="alert">
            {apiErrorMessage(lead.error)}
          </p>
          <p>
            <Link to={missing ? '/' : `/leads/${leadId}`}>
              {missing ? translate('lead', 'backToLeads') : translate('lead', 'tryAgain')}
            </Link>
          </p>
        </section>
      )
    }
    return (
      <section className="screen">
        <p className="empty">{translate('lead', 'loading')}</p>
      </section>
    )
  }

  // Heard as it happened, or found gone on a later read.
  if (deletedElsewhere || missing) {
    return (
      <section className="screen">
        <p className="notice notice-error" role="alert">
          {translate('lead', 'justDeleted')}
        </p>
        <p>
          <Link to="/">{translate('lead', 'backToLeads')}</Link>
        </p>
      </section>
    )
  }

  const fieldEntries = Object.entries(record.fields)
  // Newest first: the reason to open a lead is almost always what just happened.
  const events = record.events.toReversed()

  return (
    <section className="screen">
      <p className="breadcrumb">
        <Link to={record.isSpam ? '/spam' : '/'}>
          ← {record.isSpam ? translate('shell', 'spam') : translate('shell', 'leads')}
        </Link>
      </p>

      <header className="screen-head">
        <h1>{leadTitle(record)}</h1>
        {!record.isSpam && (funnels.data?.length ?? 0) > 1 && (
          <label className="field">
            <span className="field-label">{translate('lead', 'funnel')}</span>
            <select
              value={String(record.funnelId)}
              disabled={busy}
              onChange={(event) => handleMoveFunnel(Number(event.target.value))}
            >
              {(funnels.data ?? []).map((funnel) => (
                <option key={funnel.id} value={String(funnel.id)}>
                  {funnel.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {!record.isSpam && (
          <label className="field">
            <span className="field-label">{translate('lead', 'stage')}</span>
            <select
              value={String(record.stageId)}
              disabled={busy}
              onChange={(event) => {
                const stageId = Number(event.target.value)
                // An option that is not a stage yet, picked before the funnel loaded.
                if (!Number.isSafeInteger(stageId) || stageId <= 0) return
                const target = stages.data?.find((stage) => stage.id === stageId)
                const stageName = target?.name ?? translate('lead', 'stageWord')
                // Cancelled at the email prompt: nothing moved, and the select
                // snaps back to the stage the record still names.
                void run(async () => (await stageMover.move(leadId, stageId, stageName, target?.askFieldId)) ?? fetchLead(leadId))
              }}
            >
              {/* Until the funnel loads, the only option is where the lead already is. */}
              {stages.data === undefined ? (
                <option value={String(record.stageId)}>{record.stageName}</option>
              ) : (
                stages.data.map((stage) => (
                  <option key={stage.id} value={String(stage.id)}>
                    {stage.name}
                  </option>
                ))
              )}
            </select>
          </label>
        )}
      </header>

      {record.isSpam && (
        <div className="notice notice-warn">
          <p>{translate('lead', 'quarantined')}</p>
          <button type="button" disabled={busy} onClick={() => void run(() => promoteLead(leadId))}>
            {translate('lead', 'notSpam')}
          </button>
        </div>
      )}

      {!record.isSpam && <RelatedLeadsNotice related={record.related ?? []} />}

      {!record.isSpam && <LeadBriefPanel leadId={leadId} />}

      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
      {stageMover.prompt}

      <div className="panels">
        <div className="panel">
          <h2>{translate('lead', 'contact')}</h2>
          <dl className="pairs">
            <dt>{translate('lead', 'email')}</dt>
            <dd>{record.email === null ? '—' : <a href={`mailto:${record.email}`}>{record.email}</a>}</dd>
            <dt>{translate('lead', 'phone')}</dt>
            <dd>{record.phone === null ? '—' : <a href={`tel:${record.phone}`}>{record.phone}</a>}</dd>
            <dt>{translate('lead', 'source')}</dt>
            <dd>{record.source ?? '—'}</dd>
            <dt>{translate('lead', 'received')}</dt>
            <dd className="numeric">{formatDateTime(record.createdAt)}</dd>
            {!record.isSpam && (
              <>
                <dt>{translate('lead', 'inStage')}</dt>
                <dd className="numeric" title={formatDateTime(record.stageEnteredAt)}>
                  {formatElapsed(record.stageEnteredAt)}
                </dd>
                <dt>{translate('lead', 'lastContact')}</dt>
                <dd className="numeric" title={record.lastContactAt === null ? undefined : formatDateTime(record.lastContactAt)}>
                  {record.lastContactAt === null
                    ? translate('lead', 'noneLogged')
                    : translate('leads', 'ago', { time: formatElapsed(record.lastContactAt) })}
                </dd>
              </>
            )}
            <dt>{translate('lead', 'updated')}</dt>
            <dd className="numeric">{formatDateTime(record.updatedAt)}</dd>
          </dl>
        </div>

        <div className="panel">
          <h2>{translate('lead', 'answers')}</h2>
          {fieldEntries.length === 0 ? (
            <p className="empty">{translate('lead', 'noAnswers')}</p>
          ) : (
            <dl className="pairs">
              {fieldEntries.map(([key, value]) => (
                // The key is the raw submitted one; React needs it unique, and
                // Object.entries guarantees that.
                <div key={key} className="pair">
                  <dt>{humanizeKey(key)}</dt>
                  <dd>{formatFieldValue(value)}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>

      {!record.isSpam && (
        <NextStepPanel
          nextStep={record.nextStep}
          busy={busy}
          onSave={(nextStep) => run(() => updateLeadNextStep(leadId, nextStep))}
          suggest={aiEnabled.data === true ? () => suggestLeadNextStep(leadId) : undefined}
        />
      )}

      <LeadSequencePanel leadId={leadId} version={`${record.stageId}:${record.updatedAt}`} />
      <LeadBookingsPanel leadId={leadId} version={`${record.stageId}:${record.updatedAt}`} />
      <LeadPortalPanel leadId={leadId} />
      <LeadVisitsPanel leadId={leadId} version={`${record.stageId}:${record.updatedAt}`} />

      <AttributionPanel attribution={record.attribution} />

      <LeadFieldsPanel
        fields={fieldDefinitions.data}
        values={record.fieldValues}
        issues={record.fieldIssues}
        busy={busy}
        onSave={(fieldValues) => run(() => updateLeadFieldValues(leadId, fieldValues))}
        suggest={aiEnabled.data === true && !record.isSpam ? () => suggestLeadFields(leadId) : undefined}
      />

      <LeadChecklistPanel
        items={checklistItems.data}
        checklist={record.checklist}
        status={record.checklistStatus}
        busy={busy}
        currentUserId={currentUserId}
        people={people}
        onSave={(checklist) => run(() => updateLeadChecklist(leadId, checklist))}
      />

      <div className="panels">
        <DetailsPanel
          details={record.details}
          busy={busy}
          onChange={(details) => run(() => updateLeadDetails(leadId, details))}
        />
        <AttachmentsPanel
          attachments={record.attachments}
          busy={busy}
          onUpload={(file) => run(() => uploadAttachment(leadId, file))}
          onDownload={async (attachment) => {
            setActionError(undefined)
            try {
              saveBlob(await downloadAttachment(leadId, attachment.id), attachment.filename)
            } catch (caught) {
              setActionError(caught)
            }
          }}
          onRemove={(attachment) => run(() => removeAttachment(leadId, attachment.id))}
          onRejected={(message) => setActionError(new ShownError(message))}
        />
      </div>

      <LeadMessagesPanel
        leadId={leadId}
        email={record.email}
        version={record.events.filter((event) => event.type.startsWith('message_')).length}
        currentUserId={currentUserId}
        people={people}
      />

      <div className="panel">
        <h2>{translate('lead', 'timeline')}</h2>
        <form className="note-form" onSubmit={handleNote}>
          <label className="field">
            <span className="field-label">{translate('lead', 'addANote')}</span>
            <textarea
              value={note}
              rows={3}
              maxLength={MAX_NOTE_LENGTH}
              placeholder={translate('lead', 'notePlaceholder')}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="note-contact">
            <label className="field">
              <span className="field-label">{translate('lead', 'contact')}</span>
              <select
                value={contactKind}
                onChange={(event) => setContactKind(event.target.value as ContactKind | '')}
              >
                <option value="">{translate('lead', 'notAContact')}</option>
                {CONTACT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {translate('lead', CONTACT_KIND_LABELS[kind])}
                  </option>
                ))}
              </select>
            </label>
            {contactKind !== '' && (
              <label className="field">
                <span className="field-label">{translate('lead', 'when')}</span>
                <input
                  type="datetime-local"
                  value={contactedAt}
                  max={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16)}
                  onChange={(event) => setContactedAt(event.target.value)}
                />
              </label>
            )}
          </div>
          {contactKind !== '' && !record.isSpam && (
            <NoteNextStepFields current={record.nextStep} state={noteStep} onChange={setNoteStep} />
          )}
          <button type="submit" disabled={busy || note.trim() === ''}>
            {busy ? translate('lead', 'saving') : translate('lead', 'addNote')}
          </button>
        </form>

        <ol className="timeline">
          {events.map((event) => {
            const summary = describeEvent(event)
            return (
              <li key={event.id}>
                <p className="timeline-head">
                  <span className="timeline-label">{summary.label}</span>
                  {summary.detail !== undefined && <span className="muted"> {summary.detail}</span>}
                </p>
                {summary.body !== undefined && <p className="timeline-body">{summary.body}</p>}
                <p className="timeline-meta muted">
                  <span className="numeric">{formatDateTime(event.createdAt)}</span>
                  {' · '}
                  <span>{actorLabel(event.actor, currentUserId, people)}</span>
                </p>
              </li>
            )
          })}
        </ol>
      </div>

      {(record.email !== null || record.phone !== null) && <AdOptOutPanel leadId={leadId} />}

      <DeletePanel
        busy={busy}
        onDelete={async () => {
          setBusy(true)
          setActionError(undefined)
          try {
            await deleteLead(leadId)
            navigate(record.isSpam ? '/spam' : '/')
          } catch (caught) {
            setActionError(caught)
            setBusy(false)
          }
        }}
      />
    </section>
  )
}

/**
 * One action to honor "don't share me with ad platforms" — ADR-0023. It adds
 * hashes of the lead's email and phone to the opt-out list, which outlives the lead.
 */
function AdOptOutPanel({ leadId }: { leadId: number }) {
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<unknown>(undefined)

  async function optOut() {
    setBusy(true)
    setError(undefined)
    try {
      await addSuppression({ leadId })
      setDone(true)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel">
      <h2>{translate('lead', 'adPlatforms')}</h2>
      {done ? (
        <p className="notice notice-ok" role="status">
          {translate('lead', 'optedOut')}
        </p>
      ) : (
        <>
          <p className="muted">
            {translate('lead', 'optOutHint')}
          </p>
          {error !== undefined && (
            <p className="notice notice-error" role="alert">
              {suppressionErrorMessage(error)}
            </p>
          )}
          <button type="button" className="secondary" disabled={busy} onClick={() => void optOut()}>
            {busy ? translate('lead', 'adding') : translate('lead', 'dontShare')}
          </button>
        </>
      )}
    </div>
  )
}

/** What has to be typed before a lead is erased. */
const DELETE_CONFIRMATION = 'delete'

/**
 * Erasure, behind a typed confirmation: unlike moving a lead to a closing stage,
 * nothing about it can be undone, and a stray click must not be enough.
 */
function DeletePanel({ busy, onDelete }: { busy: boolean; onDelete: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')

  if (!open) {
    return (
      <div className="panel">
        <h2>{translate('lead', 'deleteLead')}</h2>
        <p className="muted">{translate('lead', 'deleteHint')}</p>
        <button type="button" className="danger" disabled={busy} onClick={() => setOpen(true)}>
          {translate('lead', 'deleteLeadEllipsis')}
        </button>
      </div>
    )
  }

  return (
    <form
      className="panel delete-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (typed.trim().toLowerCase() === DELETE_CONFIRMATION) void onDelete()
      }}
    >
      <h2>{translate('lead', 'deleteLead')}</h2>
      <p className="notice notice-error">
        {translate('lead', 'deleteWarning')}
      </p>
      <label className="field">
        <span className="field-label">{translate('lead', 'typeToConfirm', { word: DELETE_CONFIRMATION })}</span>
        <input value={typed} autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
      </label>
      <div className="delete-actions">
        <button
          type="submit"
          className="danger"
          disabled={busy || typed.trim().toLowerCase() !== DELETE_CONFIRMATION}
        >
          {busy ? translate('lead', 'deleting') : translate('lead', 'deleteForGood')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setOpen(false)
            setTyped('')
          }}
        >
          {translate('lead', 'cancel')}
        </button>
      </div>
    </form>
  )
}


interface DetailsPanelProps {
  details: Record<string, unknown>
  busy: boolean
  onChange: (details: Record<string, unknown>) => Promise<boolean>
}

/** What was learned after intake — ADR-0008. Saving a name that exists replaces its value. */
function DetailsPanel({ details, busy, onChange }: DetailsPanelProps) {
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')
  const entries = Object.entries(details)

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = key.trim()
    if (busy || name === '' || value.trim() === '') return
    // Cleared only on success, so a failed save does not lose what was typed.
    if (await onChange({ [name]: value.trim() })) {
      setKey('')
      setValue('')
    }
  }

  return (
    <div className="panel">
      <h2>{translate('lead', 'details')}</h2>
      {entries.length === 0 ? (
        <p className="empty">{translate('lead', 'noDetails')}</p>
      ) : (
        <dl className="pairs">
          {entries.map(([name, stored]) => (
            <div key={name} className="pair">
              <dt>{humanizeKey(name)}</dt>
              <dd className="pair-value">
                <span>{formatFieldValue(stored)}</span>
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  aria-label={translate('lead', 'removeNamed', { name: humanizeKey(name) })}
                  onClick={() => void onChange({ [name]: null })}
                >
                  {translate('lead', 'remove')}
                </button>
              </dd>
            </div>
          ))}
        </dl>
      )}
      <form className="detail-form" onSubmit={handleAdd}>
        <label className="field">
          <span className="field-label">{translate('lead', 'name')}</span>
          <input
            value={key}
            maxLength={MAX_DETAIL_KEY_LENGTH}
            placeholder="start_date"
            onChange={(event) => setKey(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('lead', 'value')}</span>
          <input value={value} onChange={(event) => setValue(event.target.value)} />
        </label>
        <button type="submit" disabled={busy || key.trim() === '' || value.trim() === ''}>
          {translate('lead', 'saveDetail')}
        </button>
      </form>
    </div>
  )
}

interface AttachmentsPanelProps {
  attachments: LeadAttachmentRecord[]
  busy: boolean
  onUpload: (file: File) => Promise<boolean>
  onDownload: (attachment: LeadAttachmentRecord) => Promise<void>
  onRemove: (attachment: LeadAttachmentRecord) => Promise<boolean>
  onRejected: (message: string) => void
}

function AttachmentsPanel({ attachments, busy, onUpload, onDownload, onRemove, onRejected }: AttachmentsPanelProps) {
  function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.target
    const file = input.files?.[0]
    // Reset so choosing the same file again still fires a change.
    input.value = ''
    if (file === undefined) return
    if (file.size > MAX_ATTACHMENT_BYTES) {
      onRejected(
        translate('lead', 'tooLarge', {
          name: file.name,
          size: formatBytes(file.size),
          max: formatBytes(MAX_ATTACHMENT_BYTES),
        }),
      )
      return
    }
    void onUpload(file)
  }

  function handleRemove(attachment: LeadAttachmentRecord) {
    // Removal deletes the bytes for good, so it asks first.
    const question = translate('lead', 'removeFileConfirm', { name: attachment.filename })
    if (window.confirm(question)) void onRemove(attachment)
  }

  return (
    <div className="panel">
      <h2>{translate('lead', 'files')}</h2>
      {attachments.length === 0 ? (
        <p className="empty">{translate('lead', 'noFiles')}</p>
      ) : (
        <ul className="attachments">
          {attachments.map((attachment) => (
            <li key={attachment.id}>
              <button type="button" className="link-button" onClick={() => void onDownload(attachment)}>
                {attachment.filename}
              </button>
              <span className="muted numeric"> {formatBytes(attachment.size)}</span>
              <button
                type="button"
                className="link-button"
                disabled={busy}
                aria-label={translate('lead', 'removeNamed', { name: attachment.filename })}
                onClick={() => handleRemove(attachment)}
              >
                {translate('lead', 'remove')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <label className="field">
        <span className="field-label">{translate('lead', 'attachFile')}</span>
        <input type="file" disabled={busy} onChange={handleFile} />
      </label>
    </div>
  )
}

/** What each captured attribution key is called on the lead page, in reading order — ADR-0018. */
const ATTRIBUTION_LABELS: ReadonlyArray<[keyof Attribution, TranslationKey<'lead'>]> = [
  ['utmSource', 'attrSource'],
  ['utmMedium', 'attrMedium'],
  ['utmCampaign', 'attrCampaign'],
  ['utmTerm', 'attrTerm'],
  ['utmContent', 'attrContent'],
  ['referrerHost', 'attrReferrer'],
  ['landingPath', 'attrLanding'],
  ['fbclid', 'attrFbclid'],
  ['gclid', 'attrGclid'],
  ['gbraid', 'attrGbraid'],
  ['wbraid', 'attrWbraid'],
  ['ttclid', 'attrTtclid'],
  ['liFatId', 'attrLiFatId'],
]

/**
 * Where the lead came from, as captured at intake: read-only, and hidden when
 * the website sent nothing for it. Click ids are long opaque strings, so they
 * say only that one was captured, with the id itself on hover.
 */
function AttributionPanel({ attribution }: { attribution: Attribution }) {
  const rows = ATTRIBUTION_LABELS.filter(([key]) => attribution[key] !== undefined)
  if (rows.length === 0) return null
  return (
    <div className="panel">
      <h2>{translate('lead', 'whereFrom')}</h2>
      <dl className="pairs">
        {rows.map(([key, label]) => {
          const value = attribution[key]!
          const isClickId = key !== 'landingPath' && key !== 'referrerHost' && !key.startsWith('utm')
          return (
            <div key={key} className="pair">
              <dt>{translate('lead', label)}</dt>
              <dd title={isClickId ? value : undefined}>{isClickId ? translate('lead', 'captured') : value}</dd>
            </div>
          )
        })}
      </dl>
      <p className="hint">{translate('lead', 'landingHint')}</p>
    </div>
  )
}

/**
 * Earlier or later leads with the same email or phone — DESIGN.md (Repeat
 * applicants). A hint to read them; nothing is merged.
 */
export function RelatedLeadsNotice({ related }: { related: RelatedLead[] }) {
  if (related.length === 0) return null
  return (
    <div className="notice notice-ok related-leads" role="note">
      <p>
        {translate('lead', 'related', { count: related.length })}
      </p>
      <ul>
        {related.map((other) => (
          <li key={other.id}>
            <Link to={`/leads/${other.id}`}>{other.name ?? translate('lead', 'leadHash', { id: other.id })}</Link>
            {translate('lead', 'relatedLine', {
              funnel: other.funnelName,
              stage: other.stageName,
              day: formatDay(other.createdAt),
              matched: other.matchedOn.join(translate('lead', 'and')),
            })}
          </li>
        ))}
      </ul>
    </div>
  )
}
