import { useCallback, useState } from 'react'
import { apiErrorMessage, fetchFunnelReport, type FunnelReport, type FunnelReportQuery } from './api.ts'
import { formatDuration } from './format.ts'
import { useFunnels, useSelectedFunnel } from './FunnelPicker.tsx'
import { firstFailure } from './http.ts'
import { useResource, useSessionGuard } from './useResource.ts'

// Funnel reports — ADR-0031. One report per funnel, read from the server; the
// change against the previous period is a second request, as the ADR says.

export const REPORTS_PATH = '/reports'

const RANGES = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
] as const
type RangeDays = (typeof RANGES)[number]['days']

const BREAKDOWNS = [
  { by: 'form', label: 'Intake form' },
  { by: 'utm_source', label: 'UTM source' },
  { by: 'utm_medium', label: 'UTM medium' },
  { by: 'utm_campaign', label: 'UTM campaign' },
  { by: 'platform', label: 'Ad platform' },
] as const
type Breakdown = (typeof BREAKDOWNS)[number]['by']

/** Credit models across a lead's website visits — ADR-0037. */
const MODELS = [
  { model: 'lead', label: 'As the lead arrived' },
  { model: 'first_touch', label: 'First website visit' },
  { model: 'last_touch', label: 'Last website visit' },
  { model: 'linear', label: 'Shared across visits' },
] as const
type Model = (typeof MODELS)[number]['model']

const DAY_MS = 86_400_000

/** `YYYY-MM-DD` moved by whole calendar days; no time zone involved. */
export function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** `2026-12-14` as `Dec 14`, or `Dec 14, 2025` in another year than `year`. */
function dayLabel(day: string, year?: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(year !== undefined && day.slice(0, 4) !== year ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  })
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`
}

/** "+12% on the previous 30 days", or how it compares when there was nothing before. */
export function changeText(now: number, before: number, days: number): string {
  const period = days === 365 ? '12 months' : `${days} days`
  if (before === 0) return now === 0 ? `None in the previous ${period} either` : `None in the previous ${period}`
  const change = Math.round(((now - before) / before) * 100)
  if (change === 0) return `Same as the previous ${period}`
  return `${change > 0 ? '+' : ''}${change}% on the previous ${period} (${before})`
}

export interface ReportsProps {
  onSessionExpired: () => void
}

export function Reports({ onSessionExpired }: ReportsProps) {
  const funnels = useFunnels()
  const [funnelId] = useSelectedFunnel(funnels.data)
  const [days, setDays] = useState<RangeDays>(90)
  const [by, setBy] = useState<Breakdown>('form')
  const [model, setModel] = useState<Model>('lead')
  // A stage belongs to one funnel: switching funnels drops the choice.
  const [targetChoice, setTargetChoice] = useState<{ funnelId: number; stageId: number } | undefined>(undefined)
  const target = targetChoice !== undefined && targetChoice.funnelId === funnelId ? targetChoice.stageId : undefined
  // The business's "today", learned from the first report: the browser's own
  // clock can sit on another day than the business's time zone.
  const [today, setToday] = useState<string | undefined>(undefined)

  // The default range needs no dates; any other is counted back from the
  // business's today, so it waits for the first answer to learn it.
  const anchor = days === 90 ? undefined : today
  const loadReport = useCallback(
    async (signal: AbortSignal) => {
      if (funnelId === undefined) return undefined
      const query: FunnelReportQuery =
        anchor === undefined
          ? { by, model, target }
          : { from: shiftDay(anchor, -(days - 1)), to: anchor, by, model, target }
      const report = await fetchFunnelReport(funnelId, query, signal)
      setToday((known) => known ?? report.to)
      return report
    },
    [funnelId, days, by, model, target, anchor],
  )
  const current = useResource(loadReport)

  const report = current.data
  const loadPrevious = useCallback(
    (signal: AbortSignal) =>
      funnelId === undefined || report === undefined
        ? Promise.resolve(undefined)
        : fetchFunnelReport(funnelId, { from: shiftDay(report.from, -days), to: shiftDay(report.from, -1) }, signal),
    [funnelId, report, days],
  )
  const previous = useResource(loadPrevious)

  const error = firstFailure(funnels.error, current.error)
  useSessionGuard(error, onSessionExpired)

  const funnel = funnels.data?.find((candidate) => candidate.id === funnelId)
  // Stages come with the report; the target picker keeps the last list while a new one loads.
  const stages = report?.stages ?? []

  function handleTarget(value: string) {
    setTargetChoice(value === '' || funnelId === undefined ? undefined : { funnelId, stageId: Number(value) })
  }

  return (
    <section className="screen reports">
      <div className="screen-head">
        <h1>Reports{funnel !== undefined && (funnels.data?.length ?? 0) > 1 ? `: ${funnel.name}` : ''}</h1>
      </div>

      <div className="toolbar">
        <label className="field">
          <span className="field-label">Range</span>
          <select value={String(days)} onChange={(event) => setDays(Number(event.target.value) as RangeDays)}>
            {RANGES.map((range) => (
              <option key={range.days} value={String(range.days)}>
                {range.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Break down by</span>
          <select value={by} onChange={(event) => setBy(event.target.value as Breakdown)}>
            {BREAKDOWNS.map((breakdown) => (
              <option key={breakdown.by} value={breakdown.by}>
                {breakdown.label}
              </option>
            ))}
          </select>
        </label>
        {by !== 'form' && (
          <label className="field">
            <span className="field-label">Credit</span>
            <select value={model} onChange={(event) => setModel(event.target.value as Model)}>
              {MODELS.map((option) => (
                <option key={option.model} value={option.model}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span className="field-label">Conversion to</span>
          <select
            value={target === undefined ? '' : String(target)}
            onChange={(event) => handleTarget(event.target.value)}
          >
            <option value="">No stage</option>
            {stages.map((stage) => (
              <option key={stage.id} value={String(stage.id)}>
                {stage.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error !== undefined ? (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      ) : report === undefined ? (
        <p className="empty">Loading the report…</p>
      ) : (
        <ReportBody report={report} previous={previous.data} days={days} stale={current.loading} />
      )}
    </section>
  )
}

interface ReportBodyProps {
  report: FunnelReport
  previous: FunnelReport | undefined
  days: number
  stale: boolean
}

function ReportBody({ report, previous, days, stale }: ReportBodyProps) {
  const year = report.to.slice(0, 4)
  const busiestWeek = Math.max(1, ...report.weeks.map((week) => week.leads))
  const moves = report.moves
  const totalMoves = moves.person + moves.rule + moves.agent + moves.system
  const hasTarget = report.breakdown.target !== null

  return (
    <div className="report" aria-busy={stale}>
      <div className="report-summary">
        <p className="report-total">
          <strong>{report.leads}</strong> new {report.leads === 1 ? 'lead' : 'leads'}
        </p>
        <p className="hint">
          {dayLabel(report.from, year)} to {dayLabel(report.to, year)} ({report.timezone})
          {previous !== undefined && <> · {changeText(report.leads, previous.leads, days)}</>}
        </p>
      </div>

      <section className="report-section" aria-labelledby="report-weeks">
        <h2 id="report-weeks">New leads by week</h2>
        <ul className="report-bars">
          {report.weeks.map((week) => (
            <li key={week.start}>
              <span className="report-bar-label">
                {dayLabel(week.start, year)}
                {week.partial && <span className="hint"> (part)</span>}
              </span>
              <span className="report-bar-track" aria-hidden="true">
                <span className="report-bar" style={{ width: `${(week.leads / busiestWeek) * 100}%` }} />
              </span>
              <span className="report-bar-value">{week.leads}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="report-section" aria-labelledby="report-stages">
        <h2 id="report-stages">Stages</h2>
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col">Reached</th>
                <th scope="col">In it now</th>
                <th scope="col">Median time</th>
                <th scope="col">90% within</th>
                <th scope="col">Still waiting</th>
              </tr>
            </thead>
            <tbody>
              {report.stages.map((stage) => (
                <tr key={stage.id}>
                  <th scope="row">{stage.name}</th>
                  <td className="numeric">
                    {stage.reached} <span className="hint">({percent(stage.reachedShare)})</span>
                  </td>
                  <td className="numeric">{stage.current}</td>
                  <td className="numeric">
                    {stage.isTerminal || stage.timeInStage.medianSeconds === null
                      ? '—'
                      : formatDuration(stage.timeInStage.medianSeconds)}
                  </td>
                  <td className="numeric">
                    {stage.isTerminal || stage.timeInStage.p90Seconds === null
                      ? '—'
                      : formatDuration(stage.timeInStage.p90Seconds)}
                  </td>
                  <td className="numeric">
                    {stage.isTerminal || stage.timeInStage.open === 0
                      ? '—'
                      : `${stage.timeInStage.open} for ${formatDuration(stage.timeInStage.openMedianSeconds ?? 0)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">
          Reached counts each lead once per stage it has been in, so it need not fall from stage to stage. Times are for
          stays that ended with a move; still waiting shows the leads there now and their typical wait so far.
        </p>
      </section>

      <section className="report-section" aria-labelledby="report-moves">
        <h2 id="report-moves">Who moved leads</h2>
        {totalMoves === 0 ? (
          <p className="empty">No moves yet.</p>
        ) : (
          <dl className="report-stats">
            <div>
              <dt>People</dt>
              <dd>{moves.person}</dd>
            </div>
            <div>
              <dt>Rules</dt>
              <dd>{moves.rule}</dd>
            </div>
            <div>
              <dt>Agents</dt>
              <dd>{moves.agent}</dd>
            </div>
            <div>
              <dt>System</dt>
              <dd>{moves.system}</dd>
            </div>
          </dl>
        )}
      </section>

      <section className="report-section" aria-labelledby="report-breakdown">
        <h2 id="report-breakdown">
          {BREAKDOWNS.find((breakdown) => breakdown.by === report.breakdown.by)?.label ?? 'Breakdown'}
        </h2>
        {report.breakdown.groups.length === 0 ? (
          <p className="empty">No leads in this range.</p>
        ) : (
          <div className="grid-scroll">
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Group</th>
                  <th scope="col">Leads</th>
                  {hasTarget && <th scope="col">Reached {report.breakdown.target?.name}</th>}
                  {hasTarget && <th scope="col">Conversion</th>}
                </tr>
              </thead>
              <tbody>
                {report.breakdown.groups.map((group) => (
                  <tr key={group.value}>
                    <th scope="row">{group.value}</th>
                    <td className="numeric">{group.leads}</td>
                    {hasTarget && <td className="numeric">{group.reachedTarget}</td>}
                    {hasTarget && <td className="numeric">{percent(group.share ?? 0)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {report.breakdown.by !== 'form' && (
          <p className="hint">Leads from before tracking was added, or with nothing to track, show as (none).</p>
        )}
        {report.breakdown.by !== 'form' && report.breakdown.model !== 'lead' && (
          <p className="hint">
            Credit comes from each lead’s visits to your website before it became a lead; a lead with none counts as it
            arrived.{report.breakdown.model === 'linear' ? ' Shared credit splits each lead evenly across its visits.' : ''}
          </p>
        )}
      </section>

      {report.closeReasons.map((reasons) => (
        <section key={reasons.stageId} className="report-section" aria-labelledby={`report-reasons-${reasons.stageId}`}>
          <h2 id={`report-reasons-${reasons.stageId}`}>
            {reasons.fieldLabel} in {reasons.stageName}
          </h2>
          {reasons.counts.length === 0 ? (
            <p className="empty">No leads in {reasons.stageName} yet.</p>
          ) : (
            <ul className="report-bars">
              {reasons.counts.map((count) => (
                <li key={count.value}>
                  <span className="report-bar-label">{count.value}</span>
                  <span className="report-bar-track" aria-hidden="true">
                    <span
                      className="report-bar"
                      style={{ width: `${(count.leads / Math.max(1, reasons.counts[0]!.leads)) * 100}%` }}
                    />
                  </span>
                  <span className="report-bar-value">{count.leads}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}

      <p className="hint">
        Counts the leads created in the range that entered this funnel. Spam is left out, and erased leads are gone from
        every count.
      </p>
    </div>
  )
}
