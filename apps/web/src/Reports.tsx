import { currentLanguage, translate } from './i18n/index.ts'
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
  { days: 30, label: 'last30' },
  { days: 90, label: 'last90' },
  { days: 365, label: 'last12m' },
] as const
type RangeDays = (typeof RANGES)[number]['days']

const BREAKDOWNS = [
  { by: 'form', label: 'intakeForm' },
  { by: 'utm_source', label: 'utmSource' },
  { by: 'utm_medium', label: 'utmMedium' },
  { by: 'utm_campaign', label: 'utmCampaign' },
  { by: 'platform', label: 'adPlatform' },
] as const
type Breakdown = (typeof BREAKDOWNS)[number]['by']

/** Credit models across a lead's website visits — ADR-0037. */
const MODELS = [
  { model: 'lead', label: 'asArrived' },
  { model: 'first_touch', label: 'firstVisit' },
  { model: 'last_touch', label: 'lastVisit' },
  { model: 'linear', label: 'shared' },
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
  return date.toLocaleDateString(currentLanguage(), {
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
  const period = days === 365 ? translate('reports', 'months12') : translate('reports', 'days', { count: days })
  if (before === 0) return translate('reports', now === 0 ? 'noneEither' : 'noneBefore', { period })
  const change = Math.round(((now - before) / before) * 100)
  if (change === 0) return translate('reports', 'same', { period })
  return translate('reports', 'change', { change: `${change > 0 ? '+' : ''}${change}%`, period, before })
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
        <h1>
          {funnel !== undefined && (funnels.data?.length ?? 0) > 1
            ? translate('reports', 'titleOf', { funnel: funnel.name })
            : translate('reports', 'title')}
        </h1>
      </div>

      <div className="toolbar">
        <label className="field">
          <span className="field-label">{translate('reports', 'range')}</span>
          <select value={String(days)} onChange={(event) => setDays(Number(event.target.value) as RangeDays)}>
            {RANGES.map((range) => (
              <option key={range.days} value={String(range.days)}>
                {translate('reports', range.label)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">{translate('reports', 'breakDown')}</span>
          <select value={by} onChange={(event) => setBy(event.target.value as Breakdown)}>
            {BREAKDOWNS.map((breakdown) => (
              <option key={breakdown.by} value={breakdown.by}>
                {translate('reports', breakdown.label)}
              </option>
            ))}
          </select>
        </label>
        {by !== 'form' && (
          <label className="field">
            <span className="field-label">{translate('reports', 'credit')}</span>
            <select value={model} onChange={(event) => setModel(event.target.value as Model)}>
              {MODELS.map((option) => (
                <option key={option.model} value={option.model}>
                  {translate('reports', option.label)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span className="field-label">{translate('reports', 'conversionTo')}</span>
          <select
            value={target === undefined ? '' : String(target)}
            onChange={(event) => handleTarget(event.target.value)}
          >
            <option value="">{translate('reports', 'noStage')}</option>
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
        <p className="empty">{translate('reports', 'loading')}</p>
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
          <strong>{report.leads}</strong> {translate('reports', 'newLeads', { count: report.leads })}
        </p>
        <p className="hint">
          {translate('reports', 'between', { from: dayLabel(report.from, year), to: dayLabel(report.to, year), zone: report.timezone })}
          {previous !== undefined && <> · {changeText(report.leads, previous.leads, days)}</>}
        </p>
      </div>

      <section className="report-section" aria-labelledby="report-weeks">
        <h2 id="report-weeks">{translate('reports', 'byWeek')}</h2>
        <ul className="report-bars">
          {report.weeks.map((week) => (
            <li key={week.start}>
              <span className="report-bar-label">
                {dayLabel(week.start, year)}
                {week.partial && <span className="hint"> {translate('reports', 'part')}</span>}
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
        <h2 id="report-stages">{translate('reports', 'stages')}</h2>
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">{translate('reports', 'stage')}</th>
                <th scope="col">{translate('reports', 'reached')}</th>
                <th scope="col">{translate('reports', 'inNow')}</th>
                <th scope="col">{translate('reports', 'median')}</th>
                <th scope="col">{translate('reports', 'within90')}</th>
                <th scope="col">{translate('reports', 'stillWaiting')}</th>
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
                      : translate('reports', 'waitingFor', {
                          count: stage.timeInStage.open,
                          span: formatDuration(stage.timeInStage.openMedianSeconds ?? 0),
                        })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">
          {translate('reports', 'stagesHint')}
        </p>
      </section>

      <section className="report-section" aria-labelledby="report-moves">
        <h2 id="report-moves">{translate('reports', 'whoMoved')}</h2>
        {totalMoves === 0 ? (
          <p className="empty">{translate('reports', 'noMoves')}</p>
        ) : (
          <dl className="report-stats">
            <div>
              <dt>{translate('reports', 'people')}</dt>
              <dd>{moves.person}</dd>
            </div>
            <div>
              <dt>{translate('reports', 'rules')}</dt>
              <dd>{moves.rule}</dd>
            </div>
            <div>
              <dt>{translate('reports', 'agents')}</dt>
              <dd>{moves.agent}</dd>
            </div>
            <div>
              <dt>{translate('reports', 'system')}</dt>
              <dd>{moves.system}</dd>
            </div>
          </dl>
        )}
      </section>

      <section className="report-section" aria-labelledby="report-breakdown">
        <h2 id="report-breakdown">
          {translate('reports', BREAKDOWNS.find((breakdown) => breakdown.by === report.breakdown.by)?.label ?? 'breakdown')}
        </h2>
        {report.breakdown.groups.length === 0 ? (
          <p className="empty">{translate('reports', 'noLeads')}</p>
        ) : (
          <div className="grid-scroll">
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">{translate('reports', 'group')}</th>
                  <th scope="col">{translate('reports', 'leads')}</th>
                  {hasTarget && <th scope="col">{translate('reports', 'reachedStage', { stage: report.breakdown.target?.name ?? '' })}</th>}
                  {hasTarget && <th scope="col">{translate('reports', 'conversion')}</th>}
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
          <p className="hint">{translate('reports', 'noneHint')}</p>
        )}
        {report.breakdown.by !== 'form' && report.breakdown.model !== 'lead' && (
          <p className="hint">
            {translate('reports', 'creditFrom')}
            {report.breakdown.model === 'linear' ? ` ${translate('reports', 'linearNote')}` : ''}
          </p>
        )}
      </section>

      {report.closeReasons.map((reasons) => (
        <section key={reasons.stageId} className="report-section" aria-labelledby={`report-reasons-${reasons.stageId}`}>
          <h2 id={`report-reasons-${reasons.stageId}`}>
            {translate('reports', 'fieldIn', { field: reasons.fieldLabel, stage: reasons.stageName })}
          </h2>
          {reasons.counts.length === 0 ? (
            <p className="empty">{translate('reports', 'noneIn', { stage: reasons.stageName })}</p>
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
        {translate('reports', 'footer')}
      </p>
    </div>
  )
}
