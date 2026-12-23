import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { translate, useT, type TranslationKey } from './i18n/index.ts'
import {
  apiErrorMessage,
  exportLeadsCsv,
  fetchChecklist,
  fetchFields,
  fetchViews,
  fetchLeads,
  fetchStages,
  promoteLead,
  PAGE_SIZE,
} from './api.ts'
import { formatDateTime, formatDay, formatElapsed, formatNextStep, leadContact, leadTitle } from './format.ts'
import { NextStepBadge } from './LeadNextStep.tsx'
import type { LeadQuery } from './api.ts'
import { useFunnels, useSelectedFunnel } from './FunnelPicker.tsx'
import { useLiveChanges } from './live.ts'
import { firstFailure } from './http.ts'
import { Link } from './router.tsx'
import { useResource, useSessionGuard } from './useResource.ts'
import { saveBlob } from './saveBlob.ts'
import { funnelInView, removeToken, resolveSearch, tokenize, type SearchContext } from './leadSearch.ts'
import { LeadSearchBox } from './LeadSearchBox.tsx'
import { AiSearch } from './AiSearch.tsx'
import { LeadViews, type CurrentSearch } from './LeadViews.tsx'
import type { SavedView } from './api.ts'
import { BulkActions } from './BulkActions.tsx'
import { MAX_BULK_LEADS } from './api.ts'

export interface LeadListProps {
  /** The spam view is the same list over the quarantine — see DESIGN.md (Intake endpoint). */
  isSpam: boolean
  /**
   * The follow-up view — ADR-0017: the same list, opened on what is due today
   * or overdue, soonest first. Where the overdue badge, push and the digest link.
   */
  followUps?: boolean | undefined
  onSessionExpired: () => void
}

/** Long enough that typing a name is one query, short enough to feel live. */
const SEARCH_DEBOUNCE_MS = 250

/** What the follow-up view opens on — ADR-0017, written as the box would — ADR-0022. */
const FOLLOW_UPS_QUERY = 'next:due'

/** The orders the list offers — ADR-0014, ADR-0017. The first is the server's default. */
const SORTS: Record<string, { label: TranslationKey<'leads'>; query: Pick<LeadQuery, 'sort' | 'order'> }> = {
  newest: { label: 'sortNewest', query: {} },
  nextStep: { label: 'sortNextStep', query: { sort: 'nextStep', order: 'asc' } },
  longestInStage: { label: 'sortLongestInStage', query: { sort: 'stageEntered', order: 'asc' } },
  recentContact: { label: 'sortRecentContact', query: { sort: 'lastContact', order: 'desc' } },
  recentReply: { label: 'sortRecentReply', query: { sort: 'lastReply', order: 'desc' } },
}

/** The Sort entry a saved view's order means — ADR-0024. An order the dropdown lacks reads as the default. */
function sortKeyFor(view: Pick<SavedView, 'sort' | 'order'>): string {
  if (view.sort === null) return 'newest'
  const match = Object.entries(SORTS).find(
    ([, entry]) => entry.query.sort === view.sort && (view.order === null || entry.query.order === view.order),
  )
  return match?.[0] ?? 'newest'
}

/** The box's text as the URL carries it, so a filtered list can be bookmarked and gone back to — ADR-0022. */
function initialSearch(fallback: string): string {
  const params = new URLSearchParams(window.location.search)
  return params.get('q') ?? fallback
}

function writeSearchToUrl(text: string, fallback: string) {
  const url = new URL(window.location.href)
  if (text === fallback) url.searchParams.delete('q')
  else url.searchParams.set('q', text)
  const next = `${url.pathname}${url.search}${url.hash}`
  if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(window.history.state, '', next)
  }
}

export function LeadList({ isSpam, followUps = false, onSessionExpired }: LeadListProps) {
  const fallbackSearch = followUps ? FOLLOW_UPS_QUERY : ''
  const [searchInput, setSearchInput] = useState(() => initialSearch(fallbackSearch))
  /** The box's text once typing has settled: what is read into a query. */
  const [search, setSearch] = useState(() => searchInput.trim())
  const [paging, setPaging] = useState<{ key: string; offset: number }>({ key: '', offset: 0 })
  const [sortKey, setSortKey] = useState(followUps ? 'nextStep' : 'newest')
  const t = useT('leads')
  const shell = useT('shell')
  const [actionError, setActionError] = useState<unknown>(undefined)
  const [exporting, setExporting] = useState(false)
  const [promotingId, setPromotingId] = useState<number | undefined>(undefined)
  const [openedViewId, setOpenedViewId] = useState<number | undefined>(undefined)
  // Saved views belong to the lead list itself — ADR-0024: the spam view takes
  // words and dates, and the follow-up view is a fixed view of its own.
  const showViews = !isSpam && !followUps
  const loadViews = useCallback(
    (signal: AbortSignal) => (showViews ? fetchViews(signal) : Promise.resolve<SavedView[]>([])),
    [showViews],
  )
  const views = useResource(loadViews)

  /**
   * The search that is actually applied. Compared against before scheduling
   * anything, so the effect is inert on mount and on a StrictMode re-run —
   * without that, a timer fires 250ms after the list appears and resets the
   * page, throwing anyone who paged quickly back to the first one.
   */
  const applied = useRef(search)
  useEffect(() => {
    const next = searchInput.trim()
    if (next === applied.current) return
    const timer = window.setTimeout(() => {
      applied.current = next
      setSearch(next)
      writeSearchToUrl(next, fallbackSearch)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchInput, fallbackSearch])

  const funnels = useFunnels()
  const [selectedFunnel] = useSelectedFunnel(funnels.data)
  const multiFunnel = (funnels.data?.length ?? 0) > 1
  // `newer:` and `older:` count back from when the search was settled, not from
  // each render, or the query would change under the list every time it drew.
  const searchedAt = useMemo(() => (search === '' ? undefined : new Date()), [search])
  const baseContext: SearchContext = { isSpam, funnels: funnels.data, selectedFunnelId: selectedFunnel, now: searchedAt }
  // The funnel the box puts in view — `funnel:` or the top bar's. Stages,
  // fields and checklist items are named against it.
  const inView = funnelInView(tokenize(search), baseContext)
  const inViewLive = funnelInView(tokenize(searchInput), baseContext)
  // In a one-funnel instance the only funnel is the one in view.
  const namesFunnel = isSpam ? undefined : multiFunnel ? inView.funnelId : funnels.data?.[0]?.id
  const oneFunnel = !isSpam && funnels.data !== undefined && (!multiFunnel || inView.funnelId !== undefined)
  // Until the funnels are known, so the list does not flash every funnel's
  // leads before narrowing to the selected one.
  const ready = isSpam || funnels.data !== undefined || funnels.error !== undefined

  // Not fetched in the spam view, which names no stages — a request whose
  // answer nothing uses is one more thing that can fail for no reason.
  // Each answer is tagged with the funnel it was asked for: the hook keeps the
  // last answer on screen while the next loads, and a stage name must never be
  // read against another funnel's stages.
  const loadStages = useCallback(
    async (signal: AbortSignal) => ({
      funnelId: namesFunnel,
      items: oneFunnel ? await fetchStages(signal, multiFunnel ? namesFunnel : undefined) : [],
    }),
    [oneFunnel, multiFunnel, namesFunnel],
  )
  const stages = useResource(loadStages)
  // Fields and checklist items only matter once the box names one; until then
  // nothing is fetched for them.
  const wantsFields = oneFunnel && namesFunnel !== undefined && /(^|\s)(f\.|has:|no:)/i.test(searchInput)
  const wantsChecklist = oneFunnel && namesFunnel !== undefined && /(^|\s)check\./i.test(searchInput)
  const loadFields = useCallback(
    async (signal: AbortSignal) => ({
      funnelId: namesFunnel,
      items: wantsFields ? await fetchFields(namesFunnel!, signal) : undefined,
    }),
    [wantsFields, namesFunnel],
  )
  const fields = useResource(loadFields)
  const loadChecklist = useCallback(
    async (signal: AbortSignal) => ({
      funnelId: namesFunnel,
      items: wantsChecklist ? await fetchChecklist(namesFunnel!, signal) : undefined,
    }),
    [wantsChecklist, namesFunnel],
  )
  const checklist = useResource(loadChecklist)
  /** An answer for the funnel in view; `undefined` while that one is loading, `null` if it failed. */
  function current<T>(resource: { data?: { funnelId: number | undefined; items: T } | undefined; error?: unknown; loading: boolean }) {
    if (resource.error !== undefined && !resource.loading) return null
    const data = resource.data
    return data !== undefined && data.funnelId === namesFunnel ? data.items : undefined
  }

  const stageList = current(stages)
  const context: SearchContext = {
    ...baseContext,
    // A stage list that failed to load names no stages; the error says why.
    stages: stageList === null ? [] : stageList,
    fields: current(fields),
    checklist: current(checklist),
  }
  // Read twice: as typed, for the chips and suggestions, and as settled, for the
  // query. A query with a mistake in it is not run — ADR-0022.
  const live = resolveSearch(searchInput, inViewLive.funnelId === inView.funnelId ? context : baseContext)
  const settled = resolveSearch(search, context)
  // Compared as text: the resolved query is a new object every render.
  const settledQuery =
    !ready || settled.pending || settled.errors.length > 0 ? undefined : JSON.stringify(settled.query)
  const [goodQuery, setGoodQuery] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (settledQuery !== undefined) setGoodQuery(settledQuery)
  }, [settledQuery])
  // A page belongs to the query it was read under; a new query starts on page one.
  const queryKey = `${goodQuery ?? ''}|${sortKey}`
  const offset = paging.key === queryKey ? paging.offset : 0
  const setOffset = useCallback((next: number) => setPaging({ key: queryKey, offset: next }), [queryKey])

  const loadLeads = useCallback(
    (signal: AbortSignal) =>
      ready && goodQuery !== undefined
        ? fetchLeads(
            {
              isSpam,
              ...(JSON.parse(goodQuery) as Partial<LeadQuery>),
              // The quarantine is read newest first.
              ...(isSpam ? {} : SORTS[sortKey]?.query),
              limit: PAGE_SIZE,
              offset,
            },
            signal,
          )
        : new Promise<never>(() => undefined),
    [ready, isSpam, goodQuery, sortKey, offset],
  )
  const page = useResource(loadLeads)
  // Anything that changes a lead can change which page it is on, so the page is
  // refetched; a funnel renamed or restaged changes the labels and the filter.
  useLiveChanges((events) => {
    page.refresh()
    if (events.some((event) => event.type === 'funnel.changed')) {
      funnels.refresh()
      stages.refresh()
    }
  }, () => {
    page.refresh()
    funnels.refresh()
    stages.refresh()
  }, inView.funnelId)
  const funnelNames = new Map((funnels.data ?? []).map((funnel) => [funnel.id, funnel.name]))

  // One error for the screen. A failed funnel load counts: it leaves the stage
  // filter with nothing in it, and a filter that silently cannot filter is
  // worse than one that says why.
  const error = firstFailure(page.error, funnels.error, stages.error, views.error, actionError)
  useSessionGuard(error, onSessionExpired)

  // Promoting the last lead on a page leaves the caller looking at nothing;
  // step back rather than make them find the pagination control themselves.
  const pageData = page.data
  // A search that opened with a mistake (from a bookmark, say) has nothing to show yet.
  const blocked = goodQuery === undefined && settled.errors.length > 0
  useEffect(() => {
    if (pageData !== undefined && pageData.leads.length === 0 && pageData.offset > 0) {
      setOffset(Math.max(0, pageData.offset - PAGE_SIZE))
    }
  }, [pageData, setOffset])

  // Ticked leads — ADR-0042. They stay ticked from page to page, and go with
  // the search they were ticked under: acting on leads no longer in view is
  // how the wrong ones get closed.
  const [ticked, setTicked] = useState<{ query: string | undefined; ids: ReadonlySet<number> }>({ query: undefined, ids: new Set() })
  const [selecting, setSelecting] = useState(false)
  const selected: ReadonlySet<number> = ticked.query === goodQuery ? ticked.ids : new Set<number>()
  const select = (ids: Iterable<number>) => setTicked({ query: goodQuery, ids: new Set(ids) })

  /** Every lead the search matches, in the list's order, up to what one action takes. */
  async function selectMatching() {
    if (goodQuery === undefined) return
    setSelecting(true)
    setActionError(undefined)
    try {
      const all = await fetchLeads(
        { isSpam, ...(JSON.parse(goodQuery) as Partial<LeadQuery>), ...SORTS[sortKey]?.query, limit: MAX_BULK_LEADS, offset: 0 },
        new AbortController().signal,
      )
      select(all.leads.map((lead) => lead.id))
    } catch (caught) {
      setActionError(caught)
    } finally {
      setSelecting(false)
    }
  }

  const sortQuery = SORTS[sortKey]?.query ?? {}
  const currentSearch: CurrentSearch = { query: search, sort: sortQuery.sort ?? null, order: sortQuery.order ?? null }

  /** Opens a view, or the whole list: the box and the sort take its search at once, without the debounce. */
  function openView(view: SavedView | undefined) {
    const query = view?.query ?? ''
    setSearchInput(query)
    applied.current = query
    setSearch(query)
    writeSearchToUrl(query, fallbackSearch)
    setSortKey(view === undefined ? 'newest' : sortKeyFor(view))
    setOpenedViewId(view?.id)
  }

  async function handlePromote(id: number) {
    setPromotingId(id)
    setActionError(undefined)
    try {
      await promoteLead(id)
      // The lead leaves this list on success, so the page has to be refetched
      // rather than patched in place.
      page.reload()
    } catch (caught) {
      setActionError(caught)
    } finally {
      setPromotingId(undefined)
    }
  }

  const leads = page.data?.leads ?? []
  const total = page.data?.total ?? 0
  // The offset that produced the rows on screen, not the one being requested —
  // during an in-flight page change those differ, and the label describes what
  // the reader can actually see.
  const shown = page.data?.offset ?? offset
  const first = leads.length === 0 ? 0 : shown + 1
  const last = shown + leads.length

  /** The list's own query, every page of it — DESIGN.md (CSV import and export). */
  async function handleExport() {
    if (goodQuery === undefined) return
    setExporting(true)
    setActionError(undefined)
    try {
      const csv = await exportLeadsCsv({
        isSpam,
        ...(JSON.parse(goodQuery) as Partial<LeadQuery>),
        ...(isSpam ? {} : SORTS[sortKey]?.query),
      })
      const day = new Date().toLocaleDateString('en-CA')
      saveBlob(new Blob([csv], { type: 'text/csv' }), `leads-${day}.csv`)
    } catch (caught) {
      setActionError(caught)
    } finally {
      setExporting(false)
    }
  }

  return (
    <section className="screen">
      <header className="screen-head">
        <div className="screen-title">
          <h1>{isSpam ? shell('spam') : followUps ? shell('followUps') : shell('leads')}</h1>
          <p className="count" aria-live="polite">
            {blocked
              ? t('searchNotRun')
              : page.data === undefined
              ? page.error === undefined
                ? translate('common', 'loading')
                : ''
              : t('count', { count: total })}
          </p>
        </div>
        <button
          type="button"
          disabled={exporting || blocked || goodQuery === undefined || total === 0}
          onClick={() => void handleExport()}
        >
          {exporting ? t('exporting') : t('exportCsv')}
        </button>
      </header>

      {showViews && (
        <LeadViews
          views={views.data}
          current={currentSearch}
          openedId={openedViewId}
          savable={ready && !settled.pending && settled.errors.length === 0 && searchInput.trim() === search}
          onOpen={openView}
          onChanged={(id) => {
            setOpenedViewId(id)
            views.reload()
          }}
        />
      )}

      <div className="toolbar lead-toolbar">
        <LeadSearchBox
          value={searchInput}
          onChange={setSearchInput}
          context={context}
          chips={live.chips}
          // Mistakes show once typing has settled on them, not mid-word.
          showErrors={searchInput.trim() === search}
          onRemove={(chip) => {
            const next = removeToken(searchInput, chip)
            setSearchInput(next)
          }}
        />

        <AiSearch context={context} funnelId={inView.funnelId} onUse={setSearchInput} />

        {!isSpam && (
          <label className="field">
            <span className="field-label">{t('sort')}</span>
            <select value={sortKey} onChange={(event) => setSortKey(event.target.value)}>
              {Object.entries(SORTS).map(([key, sort]) => (
                <option key={key} value={key}>
                  {t(sort.label)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}

      {/* Under a mistake the list is the last search's, so an empty one does not speak for this
          search; and a list that failed to load is not an empty one. */}
      {blocked || (leads.length === 0 && !page.loading && (settled.errors.length > 0 || page.error !== undefined)) ? null : leads.length === 0 &&
        !page.loading ? (
        <p className="empty">
          {isSpam && search === ''
            ? t('noneQuarantined')
            : followUps && search === FOLLOW_UPS_QUERY
              ? t('nothingDue')
              : search !== ''
                ? t('noMatch')
                : t('noLeads')}
        </p>
      ) : (
        // Wrapped so a narrow screen scrolls the grid rather than the page.
        <div className="grid-scroll">
          <table className="grid">
            <thead>
              <tr>
                {!isSpam && (
                  <th scope="col" className="tick">
                    <input
                      type="checkbox"
                      aria-label={translate('bulk', 'selectPage')}
                      disabled={leads.length === 0}
                      checked={leads.length > 0 && leads.every((lead) => selected.has(lead.id))}
                      onChange={(event) => {
                        const next = new Set(selected)
                        for (const lead of leads) {
                          if (event.target.checked) next.add(lead.id)
                          else next.delete(lead.id)
                        }
                        select(next)
                      }}
                    />
                  </th>
                )}
                <th scope="col">{t('colLead')}</th>
                <th scope="col">{t('colContact')}</th>
                {!isSpam && <th scope="col">{t('colStage')}</th>}
                {!isSpam && <th scope="col">{t('colInStage')}</th>}
                {!isSpam && <th scope="col">{t('colLastContact')}</th>}
                {!isSpam && <th scope="col">{t('colLastReply')}</th>}
                {!isSpam && <th scope="col">{t('colNextStep')}</th>}
                <th scope="col">{t('colSource')}</th>
                <th scope="col">{t('colReceived')}</th>
                {isSpam && <th scope="col">{t('colAction')}</th>}
              </tr>
            </thead>
            <tbody>
              {leads.map((lead) => (
                <tr key={lead.id} className={selected.has(lead.id) ? 'ticked' : undefined}>
                  {!isSpam && (
                    <td className="tick">
                      <input
                        type="checkbox"
                        aria-label={translate('bulk', 'selectLead', { name: leadTitle(lead) })}
                        checked={selected.has(lead.id)}
                        onChange={(event) => {
                          const next = new Set(selected)
                          if (event.target.checked) next.add(lead.id)
                          else next.delete(lead.id)
                          select(next)
                        }}
                      />
                    </td>
                  )}
                  <td>
                    <Link to={`/leads/${lead.id}`}>{leadTitle(lead)}</Link>
                  </td>
                  <td className="muted">{leadContact(lead)}</td>
                  {!isSpam && (
                    <td>
                      <span className="tag">
                        {multiFunnel && inView.funnelId === undefined
                          ? `${funnelNames.get(lead.funnelId) ?? t('funnel')} · ${lead.stageName}`
                          : lead.stageName}
                      </span>
                    </td>
                  )}
                  {!isSpam && (
                    <td className="muted numeric" title={formatDateTime(lead.stageEnteredAt)}>
                      {formatElapsed(lead.stageEnteredAt)}
                    </td>
                  )}
                  {!isSpam && (
                    <td
                      className="muted numeric"
                      title={lead.lastContactAt === null ? undefined : formatDateTime(lead.lastContactAt)}
                    >
                      {lead.lastContactAt === null
                        ? t('none')
                        : t('ago', { time: formatElapsed(lead.lastContactAt) })}
                    </td>
                  )}
                  {!isSpam && (
                    <td
                      className="muted numeric"
                      title={lead.lastReplyAt === null ? undefined : formatDateTime(lead.lastReplyAt)}
                    >
                      {lead.lastReplyAt === null ? t('none') : t('ago', { time: formatElapsed(lead.lastReplyAt) })}
                    </td>
                  )}
                  {!isSpam && (
                    <td className="next-step-cell" title={lead.nextStep?.note ?? undefined}>
                      {lead.nextStep === null ? (
                        <span className="muted">—</span>
                      ) : (
                        <>
                          <span className="numeric">{formatNextStep(lead.nextStep.at)}</span>{' '}
                          <NextStepBadge nextStep={lead.nextStep} />
                        </>
                      )}
                    </td>
                  )}
                  <td className="muted">{lead.source ?? '—'}</td>
                  <td className="muted numeric" title={formatDateTime(lead.createdAt)}>
                    {formatDay(lead.createdAt)}
                  </td>
                  {isSpam && (
                    <td>
                      <button
                        type="button"
                        disabled={promotingId === lead.id}
                        onClick={() => void handlePromote(lead.id)}
                      >
                        {promotingId === lead.id ? t('promoting') : t('notSpam')}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > PAGE_SIZE && (
        <nav className="pager" aria-label={t('pagination')}>
          <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
            {t('previous')}
          </button>
          <span className="muted numeric">{t('range', { first, last, total })}</span>
          <button type="button" disabled={last >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>
            {t('next')}
          </button>
        </nav>
      )}

      {!isSpam && selected.size > 0 && (
        <BulkActions
          leadIds={[...selected]}
          total={total}
          funnels={funnels.data ?? []}
          funnelId={namesFunnel}
          selecting={selecting}
          onSelectAll={() => void selectMatching()}
          onClear={() => select([])}
          onApplied={() => {
            select([])
            page.refresh()
          }}
        />
      )}
    </section>
  )
}
