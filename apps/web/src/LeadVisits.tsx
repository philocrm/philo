import { translate } from './i18n/index.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchLeadVisits, type SiteVisit } from './api.ts'
import { formatDateTime } from './format.ts'
import { useResource } from './useResource.ts'

export interface LeadVisitsPanelProps {
  leadId: number
  /** Changes whenever the lead might have been back, to reload. */
  version: string
}

/** How many visits show before "Show all". */
const FIRST_VISITS = 5

/**
 * The lead's visits to the operator's website — ADR-0037. Hidden when there
 * are none, so a business without website tracking never sees it.
 */
export function LeadVisitsPanel({ leadId, version }: LeadVisitsPanelProps) {
  const visits = useResource(useCallback((signal: AbortSignal) => fetchLeadVisits(leadId, signal), [leadId]))
  const { refresh } = visits
  const first = useRef(version)
  useEffect(() => {
    if (version !== first.current) refresh()
  }, [version, refresh])
  const [all, setAll] = useState(false)
  const [open, setOpen] = useState<number | undefined>(undefined)

  const rows = visits.data ?? []
  if (rows.length === 0) return null
  const shown = all ? rows : rows.slice(0, FIRST_VISITS)
  return (
    <div className="panel lead-visits">
      <h2>{translate('visits', 'title')}</h2>
      <ul className="lead-visits-list">
        {shown.map((visit) => (
          <li key={visit.id}>
            <button
              type="button"
              className="link-button"
              aria-expanded={open === visit.id}
              onClick={() => setOpen(open === visit.id ? undefined : visit.id)}
            >
              {formatDateTime(visit.startedAt)}: {visitSummary(visit)}
            </button>
            {open === visit.id && (
              <ol className="lead-visit-pages">
                {visit.pages.map((page, index) => (
                  <li key={`${page.at}-${index}`}>
                    <code>{page.path}</code>
                  </li>
                ))}
                {visit.pageCount > visit.pages.length && (
                  <li>{translate('visits', 'andMore', { count: visit.pageCount - visit.pages.length })}</li>
                )}
              </ol>
            )}
          </li>
        ))}
      </ul>
      {rows.length > FIRST_VISITS && !all && (
        <button type="button" onClick={() => setAll(true)}>
          {translate('visits', 'showAll', { count: rows.length })}
        </button>
      )}
    </div>
  )
}

/** "3 pages, landed on /pricing from news.example.org (utm: winter)". */
export function visitSummary(visit: SiteVisit): string {
  const pages = translate('visits', 'pages', { count: visit.pageCount })
  const from = visit.referrerHost === null ? '' : translate('visits', 'fromHost', { host: visit.referrerHost })
  const campaign = visit.attribution.utmCampaign ?? visit.attribution.utmSource
  return translate('visits', 'summary', {
    pages,
    path: visit.landingPath,
    from,
    campaign: campaign === undefined ? '' : ` (${campaign})`,
  })
}
