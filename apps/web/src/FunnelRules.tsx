import { useCallback, useState, type FormEvent } from 'react'
import {
  createRule,
  deleteRule,
  enableRule,
  fetchChecklist,
  fetchFields,
  fetchRules,
  fetchStages,
  previewRule,
  ruleErrorMessage,
  updateRule,
  MAX_RULE_ANSWERS,
  MAX_RULE_HOURS,
  type AnswerCondition,
  type ChecklistItem,
  type FieldAnswerOp,
  type FieldDefinition,
  type NewStageRule,
  type RuleCondition,
  type StageRecord,
  type StageRule,
  type StageRulePreview,
} from './api.ts'
import { formatElapsed } from './format.ts'
import { ApiError } from './http.ts'
import { CHECKLIST_STATUS_LABELS, describeAnswers, ITEM_RESULT_LABELS, opLabel, opsFor } from './ruleAnswers.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

const CONDITION_LABELS: Record<RuleCondition, string> = {
  time_in_stage: 'in the stage',
  no_contact: 'with no contact',
}

function hoursText(hours: number): string {
  return hours === 1 ? '1 hour' : `${hours.toLocaleString('en-US')} hours`
}

/**
 * "After 48 hours with no contact in New, move to Contacted." With answer
 * conditions (ADR-0016): "In New, when Years of experience is under 2, move to
 * Declined.", or "After 24 hours in the stage in New, if the checklist is
 * flagged, move to Review."
 */
export function ruleSentence(
  rule: Pick<StageRule, 'fromStageId' | 'toStageId' | 'condition' | 'hours'> & {
    answers?: StageRule['answers']
    visitPath?: string | null
  },
  stages: readonly StageRecord[],
  fields: readonly FieldDefinition[] = [],
  items: readonly ChecklistItem[] = [],
): string {
  const name = (id: number) => stages.find((stage) => stage.id === id)?.name ?? 'a deleted stage'
  const answers = [describeAnswers(rule.answers ?? [], fields, items), visitText(rule.visitPath ?? null)]
    .filter((part) => part !== '')
    .join(' and ')
  const move = `move to ${name(rule.toStageId)}`
  if (rule.condition === null || rule.hours === null) return `In ${name(rule.fromStageId)}, when ${answers}, ${move}.`
  const when = `After ${hoursText(rule.hours)} ${CONDITION_LABELS[rule.condition]} in ${name(rule.fromStageId)}`
  return answers === '' ? `${when}, ${move}.` : `${when}, if ${answers}, ${move}.`
}

/** A rule's visit condition in words — ADR-0037. */
function visitText(path: string | null): string {
  if (path === null) return ''
  return path === '/' ? 'the lead visits your website' : `the lead views a page under ${path}`
}

/** What the server takes as a visit path: starts with `/`, no query, fragment or spaces. */
const VISIT_PATH = /^\/[^?#\s]*$/

/**
 * A funnel's stage rules — ADR-0014 and ADR-0016. A rule waits a time, tests
 * the lead's answers (typed fields and checklist), or both. It is created off,
 * and turned on only from a preview of the leads it would move straight away:
 * the count the person saw goes to the server, which refuses if more would
 * move now.
 */
export function FunnelRules({ funnelId, onSessionExpired }: { funnelId: number; onSessionExpired: () => void }) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [rules, stages, fields, items] = await Promise.all([
        fetchRules(funnelId, signal),
        fetchStages(signal, funnelId),
        fetchFields(funnelId, signal),
        fetchChecklist(funnelId, signal),
      ])
      return { rules, stages, fields, items }
    },
    [funnelId],
  )
  const data = useResource(load)
  const [error, setError] = useState<unknown>(undefined)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<{ ruleId: number; result: StageRulePreview } | undefined>(undefined)
  useSessionGuard(data.error ?? error, onSessionExpired)

  async function run(action: () => Promise<string | undefined>) {
    if (busy) return false
    setBusy(true)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
      data.reload()
      return true
    } catch (caught) {
      setError(caught)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function showPreview(ruleId: number) {
    await run(async () => {
      setPreview({ ruleId, result: await previewRule(funnelId, ruleId) })
      return undefined
    })
  }

  const rules = data.data?.rules ?? []
  const stages = data.data?.stages ?? []
  const fields = data.data?.fields ?? []
  const items = data.data?.items ?? []

  return (
    <SettingsSection
      title="Rules"
      description="Move leads automatically after a while in a stage, after a while with no contact, or by their answers in this funnel's fields and checklist. Time without contact counts from the later of the last contact and when the lead entered the stage. A rule with no wait moves a lead within a minute of its answers fitting. A rule starts off: preview who it would move right away, then turn it on."
    >
      {(error ?? data.error) !== undefined && (
        <p className="notice notice-error" role="alert">
          {ruleErrorMessage(error ?? data.error)}
        </p>
      )}
      {status !== undefined && (
        <p className="notice notice-ok" role="status">
          {status}
        </p>
      )}

      {data.data !== undefined && rules.length === 0 && <p className="empty">This funnel has no rules yet.</p>}
      {rules.length > 0 && (
        <ul className="fielddef-list">
          {rules.map((rule) => {
            const sentence = ruleSentence(rule, stages, fields, items)
            const shown = preview?.ruleId === rule.id ? preview.result : undefined
            return (
              <li key={rule.id} className="panel">
                <div className="fielddef-row">
                  <div>
                    <p className="fielddef-title">
                      <strong>{sentence}</strong>
                    </p>
                    <p className="hint">{rule.enabled ? 'On' : 'Off'}</p>
                  </div>
                  <div className="row-actions">
                    {rule.enabled ? (
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Turn off: ${sentence}`}
                        onClick={() =>
                          void run(async () => {
                            await updateRule(funnelId, rule.id, { enabled: false })
                            return 'Rule turned off.'
                          })
                        }
                      >
                        Turn off
                      </button>
                    ) : (
                      <button type="button" disabled={busy} aria-label={`Preview: ${sentence}`} onClick={() => void showPreview(rule.id)}>
                        Preview
                      </button>
                    )}
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      aria-label={`Delete: ${sentence}`}
                      onClick={() => {
                        if (!window.confirm(`Delete this rule? Moves it already made stay.\n\n${sentence}`)) return
                        void run(async () => {
                          await deleteRule(funnelId, rule.id)
                          if (preview?.ruleId === rule.id) setPreview(undefined)
                          return 'Rule deleted.'
                        })
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {shown !== undefined && !rule.enabled && (
                  <PreviewPanel
                    preview={shown}
                    busy={busy}
                    onCancel={() => setPreview(undefined)}
                    onEnable={() =>
                      void run(async () => {
                        try {
                          await enableRule(funnelId, rule.id, shown.total)
                        } catch (caught) {
                          // Refreshed so the person sees who would move now.
                          if (caught instanceof ApiError && caught.code === 'preview_changed') {
                            setPreview({ ruleId: rule.id, result: await previewRule(funnelId, rule.id) })
                          }
                          throw caught
                        }
                        setPreview(undefined)
                        return 'Rule turned on. It checks every minute.'
                      })
                    }
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}

      {stages.length >= 2 && (
        <NewRuleForm
          stages={stages}
          fields={fields}
          items={items}
          busy={busy}
          onCreate={(rule) =>
            run(async () => {
              const created = await createRule(funnelId, rule)
              setPreview({ ruleId: created.id, result: await previewRule(funnelId, created.id) })
              return 'Rule added. It is off until you turn it on.'
            })
          }
        />
      )}
    </SettingsSection>
  )
}

function PreviewPanel({
  preview,
  busy,
  onEnable,
  onCancel,
}: {
  preview: StageRulePreview
  busy: boolean
  onEnable: () => void
  onCancel: () => void
}) {
  const more = preview.total - preview.leads.length
  return (
    <section className="fields" aria-label="Rule preview">
      <p>
        {preview.total === 0
          ? 'No leads would move right now.'
          : preview.total === 1
            ? '1 lead would move as soon as you turn this on:'
            : `${preview.total.toLocaleString('en-US')} leads would move as soon as you turn this on:`}
      </p>
      {preview.leads.length > 0 && (
        <ul>
          {preview.leads.map((lead) => (
            <li key={lead.id}>
              {lead.name ?? 'Unnamed lead'} <span className="hint">({formatElapsed(lead.stageEnteredAt)} in the stage)</span>
            </li>
          ))}
          {more > 0 && <li className="hint">and {more.toLocaleString('en-US')} more</li>}
        </ul>
      )}
      <div className="form-footer">
        <button type="button" onClick={onCancel}>
          Not now
        </button>
        <button type="button" disabled={busy} onClick={onEnable}>
          {preview.total === 0 ? 'Turn on' : `Turn on and move ${preview.total.toLocaleString('en-US')}`}
        </button>
      </div>
    </section>
  )
}

/** A condition being written: what it tests, how, and the value as typed. */
interface DraftAnswer {
  /** `field:<key>`, `checklist`, or `check:<item key>`. */
  subject: string
  /** A field operator, or the checklist result wanted. */
  op: string
  value: string
  values: string[]
}

function firstSubject(fields: readonly FieldDefinition[], items: readonly ChecklistItem[]): string {
  if (fields[0] !== undefined) return `field:${fields[0].key}`
  return items.length > 0 ? 'checklist' : ''
}

function freshAnswer(subject: string, fields: readonly FieldDefinition[]): DraftAnswer {
  if (subject === 'checklist' || subject.startsWith('check:')) return { subject, op: 'flag', value: '', values: [] }
  const field = fields.find((candidate) => `field:${candidate.key}` === subject)
  return { subject, op: field === undefined ? 'set' : opsFor(field.type)[0]!, value: field?.type === 'boolean' ? 'yes' : '', values: [] }
}

/** The condition as the API takes it, or undefined while it is incomplete. The server checks it again. */
function toAnswer(draft: DraftAnswer, fields: readonly FieldDefinition[]): AnswerCondition | undefined {
  if (draft.subject === 'checklist') return { checklist: draft.op as 'pass' | 'flag' | 'pending' }
  if (draft.subject.startsWith('check:')) return { check: draft.subject.slice('check:'.length), result: draft.op as 'pass' | 'flag' | 'unknown' }
  const field = fields.find((candidate) => `field:${candidate.key}` === draft.subject)
  if (field === undefined) return undefined
  const op = draft.op as FieldAnswerOp
  if (op === 'set' || op === 'empty') return { field: field.key, op }
  if (op === 'in' || op === 'includes') return draft.values.length > 0 ? { field: field.key, op, value: draft.values } : undefined
  switch (field.type) {
    case 'number': {
      const number = draft.value.trim() === '' ? Number.NaN : Number(draft.value)
      return Number.isFinite(number) ? { field: field.key, op, value: number } : undefined
    }
    case 'boolean':
      return { field: field.key, op, value: draft.value === 'yes' }
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(draft.value) ? { field: field.key, op, value: draft.value } : undefined
    default:
      return draft.value.trim() === '' ? undefined : { field: field.key, op, value: draft.value }
  }
}

function NewRuleForm({
  stages,
  fields,
  items,
  busy,
  onCreate,
}: {
  stages: readonly StageRecord[]
  fields: readonly FieldDefinition[]
  items: readonly ChecklistItem[]
  busy: boolean
  onCreate: (rule: NewStageRule) => Promise<boolean>
}) {
  const [fromStageId, setFrom] = useState(stages[0]!.id)
  const [toStageId, setTo] = useState(stages[1]!.id)
  const [wait, setWait] = useState<RuleCondition | 'none'>('no_contact')
  const [hours, setHours] = useState('48')
  const [drafts, setDrafts] = useState<DraftAnswer[]>([])
  const [visit, setVisit] = useState('')
  const visitPath = visit.trim()
  const visitValid = visitPath === '' || (VISIT_PATH.test(visitPath) && visitPath.length <= 200)
  const parsed = /^\d+$/.test(hours.trim()) ? Number(hours.trim()) : Number.NaN
  const hoursValid = wait === 'none' || (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_RULE_HOURS)
  const answers = drafts.map((draft) => toAnswer(draft, fields))
  const complete = answers.every((answer) => answer !== undefined)
  const testsSomething = wait !== 'none' || drafts.length > 0 || visitPath !== ''
  const valid = hoursValid && complete && visitValid && testsSomething && fromStageId !== toStageId
  const canAnswer = fields.length > 0 || items.length > 0

  function change(index: number, next: Partial<DraftAnswer>) {
    setDrafts((current) => current.map((draft, at) => (at === index ? { ...draft, ...next } : draft)))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !valid) return
    const rule: NewStageRule = {
      fromStageId,
      toStageId,
      ...(wait === 'none' ? {} : { condition: wait, hours: parsed }),
      ...(drafts.length === 0 ? {} : { answers: answers as AnswerCondition[] }),
      ...(visitPath === '' ? {} : { visitPath }),
    }
    if (await onCreate(rule)) {
      setDrafts([])
      setVisit('')
    }
  }

  return (
    <form className="panel fields" aria-label="Add a rule" onSubmit={handleSubmit}>
      <h3>Add a rule</h3>
      <label className="field">
        <span className="field-label">For leads in</span>
        <select value={fromStageId} onChange={(event) => setFrom(Number(event.target.value))}>
          {stages.map((stage) => (
            <option key={stage.id} value={stage.id}>
              {stage.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">Wait</span>
        <select value={wait} onChange={(event) => setWait(event.target.value as RuleCondition | 'none')}>
          <option value="no_contact">Hours with no contact</option>
          <option value="time_in_stage">Hours in the stage</option>
          <option value="none">No wait: act on the conditions below</option>
        </select>
      </label>
      {wait !== 'none' && (
        <label className="field">
          <span className="field-label">Hours</span>
          <input value={hours} inputMode="numeric" onChange={(event) => setHours(event.target.value)} />
        </label>
      )}

      {canAnswer && (
        <fieldset className="field">
          <legend className="field-label">{drafts.length === 0 ? 'Only if the lead’s answers fit (optional)' : 'Only if all of these hold'}</legend>
          {drafts.map((draft, index) => (
            <AnswerRow
              key={index}
              index={index}
              draft={draft}
              fields={fields}
              items={items}
              onChange={(next) => change(index, next)}
              onRemove={() => setDrafts((current) => current.filter((_, at) => at !== index))}
            />
          ))}
          {drafts.length < MAX_RULE_ANSWERS && (
            <div>
              <button type="button" onClick={() => setDrafts((current) => [...current, freshAnswer(firstSubject(fields, items), fields)])}>
                Add a condition
              </button>
            </div>
          )}
        </fieldset>
      )}

      <label className="field">
        <span className="field-label">Only once the lead views a page on your website (optional)</span>
        <input
          value={visit}
          placeholder="/pricing, or / for any page"
          onChange={(event) => setVisit(event.target.value)}
        />
        <span className="hint">Counts pages viewed after the lead entered the stage. Needs website tracking.</span>
      </label>

      <label className="field">
        <span className="field-label">Move to</span>
        <select value={toStageId} onChange={(event) => setTo(Number(event.target.value))}>
          {stages.map((stage) => (
            <option key={stage.id} value={stage.id}>
              {stage.name}
            </option>
          ))}
        </select>
      </label>
      {!hoursValid && (
        <p className="hint" role="status">
          Hours must be a whole number from 1 to {MAX_RULE_HOURS.toLocaleString('en-US')}.
        </p>
      )}
      {!testsSomething && (
        <p className="hint" role="status">
          With no wait, add at least one condition or a page to view.
        </p>
      )}
      {!visitValid && (
        <p className="hint" role="status">
          A page starts with / and has no ? or # in it.
        </p>
      )}
      {!complete && (
        <p className="hint" role="status">
          Finish each condition, or remove it.
        </p>
      )}
      {fromStageId === toStageId && (
        <p className="hint" role="status">
          Pick a different stage to move to.
        </p>
      )}
      <div className="form-footer">
        <button type="submit" disabled={busy || !valid}>
          Add rule
        </button>
      </div>
    </form>
  )
}

function AnswerRow({
  index,
  draft,
  fields,
  items,
  onChange,
  onRemove,
}: {
  index: number
  draft: DraftAnswer
  fields: readonly FieldDefinition[]
  items: readonly ChecklistItem[]
  onChange: (next: Partial<DraftAnswer>) => void
  onRemove: () => void
}) {
  const field = fields.find((candidate) => `field:${candidate.key}` === draft.subject)
  const isChecklist = draft.subject === 'checklist' || draft.subject.startsWith('check:')
  const n = index + 1
  return (
    <div className="condition-row" role="group" aria-label={`Condition ${n}`}>
      <label className="field">
        <span className="field-label">Condition {n}</span>
        <select value={draft.subject} onChange={(event) => onChange(freshAnswer(event.target.value, fields))}>
          {fields.map((candidate) => (
            <option key={candidate.key} value={`field:${candidate.key}`}>
              {candidate.label}
            </option>
          ))}
          {items.length > 0 && <option value="checklist">The checklist overall</option>}
          {items.map((item) => (
            <option key={item.key} value={`check:${item.key}`}>
              Checklist: {item.question}
            </option>
          ))}
        </select>
      </label>

      {isChecklist && (
        <label className="field">
          <span className="field-label">Is</span>
          <select value={draft.op} onChange={(event) => onChange({ op: event.target.value })}>
            {Object.entries(draft.subject === 'checklist' ? CHECKLIST_STATUS_LABELS : ITEM_RESULT_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {field !== undefined && (
        <>
          <label className="field">
            <span className="field-label">Test</span>
            <select value={draft.op} onChange={(event) => onChange({ op: event.target.value })}>
              {opsFor(field.type).map((op) => (
                <option key={op} value={op}>
                  {opLabel(op, field.type)}
                </option>
              ))}
            </select>
          </label>
          <AnswerValue field={field} draft={draft} onChange={onChange} />
        </>
      )}
      <button type="button" className="condition-remove" onClick={onRemove}>
        Remove condition {n}
      </button>
    </div>
  )
}

function AnswerValue({ field, draft, onChange }: { field: FieldDefinition; draft: DraftAnswer; onChange: (next: Partial<DraftAnswer>) => void }) {
  if (draft.op === 'set' || draft.op === 'empty') return null
  if (draft.op === 'in' || draft.op === 'includes') {
    return (
      <fieldset className="field">
        <legend className="field-label">Choices</legend>
        {field.options.map((option) => (
          <label key={option.value} className="check">
            <input
              type="checkbox"
              checked={draft.values.includes(option.value)}
              onChange={(event) =>
                onChange({
                  values: event.target.checked ? [...draft.values, option.value] : draft.values.filter((value) => value !== option.value),
                })
              }
            />{' '}
            {option.label}
          </label>
        ))}
      </fieldset>
    )
  }
  if (field.type === 'boolean') {
    return (
      <label className="field">
        <span className="field-label">Value</span>
        <select value={draft.value} onChange={(event) => onChange({ value: event.target.value })}>
          <option value="yes">yes</option>
          <option value="no">no</option>
        </select>
      </label>
    )
  }
  return (
    <label className="field">
      <span className="field-label">Value</span>
      <input
        type={field.type === 'date' ? 'date' : 'text'}
        inputMode={field.type === 'number' ? 'decimal' : undefined}
        value={draft.value}
        onChange={(event) => onChange({ value: event.target.value })}
      />
    </label>
  )
}
