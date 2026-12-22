import { and, asc, count, desc, eq, gt, inArray, isNull, lt } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { leadEvents, settings, sitePageViews, siteVisitors, siteVisits } from '../db/schema.ts'
import type { VisitRef } from '../events/feed.ts'
import { findLead } from '../leads/service.ts'
import { transaction } from '../db/transaction.ts'
import { ensureReplyToken, leadIdForToken } from '../inbound/tokens.ts'
import { extractAttribution, parseAttribution, type Attribution } from '../intake/attribution.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'

/*
 * Website activity — ADR-0037. Page views from the operator's own site,
 * grouped into visits and joined to a lead once the visitor gives themselves
 * away (a form, a tracked email link). No IP, user agent or title is kept.
 */

/** Page views further apart than this start a new visit. */
export const VISIT_GAP_MS = 30 * 60_000
export const MAX_PAGES_PER_VISIT = 100
export const MAX_VISITS_PER_VISITOR = 2_000
export const DEFAULT_RETENTION_DAYS = 30
export const MAX_ORIGINS = 20
const MAX_PATH = 500
const MAX_HOST = 253
export const VISITOR_ID = /^[A-Za-z0-9_-]{22,32}$/
/** The hidden input the script adds to forms that post to Philo. */
export const VISITOR_FIELD = '_vid'

const KEYS = {
  enabled: 'tracking.enabled',
  origins: 'tracking.origins',
  retentionDays: 'tracking.retention_days',
} as const

export interface TrackingSettings {
  enabled: boolean
  /** Site origins page views may come from, like `https://www.example.com`. */
  origins: string[]
  retentionDays: number
}

export type TrackingError = 'invalid_enabled' | 'invalid_origins' | 'invalid_retention_days'

export async function readTrackingSettings(db: Db): Promise<TrackingSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  let origins: string[] = []
  try {
    const parsed: unknown = JSON.parse(stored.get(KEYS.origins) ?? '[]')
    if (Array.isArray(parsed)) origins = parsed.filter((one): one is string => typeof one === 'string')
  } catch {
    origins = []
  }
  const days = Number(stored.get(KEYS.retentionDays))
  return {
    enabled: stored.get(KEYS.enabled) === 'true',
    origins,
    retentionDays: Number.isInteger(days) && days >= 1 && days <= 365 ? days : DEFAULT_RETENTION_DAYS,
  }
}

/** `https://www.example.com/anything` becomes `https://www.example.com`; anything else is refused. */
export function normalizeOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300) return undefined
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

export async function updateTrackingSettings(
  ctx: PhiloTenantContext,
  patch: Record<string, unknown>,
): Promise<Result<TrackingSettings, TrackingError>> {
  const writes: [string, string][] = []
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return err('invalid_enabled')
    writes.push([KEYS.enabled, String(patch['enabled'])])
  }
  if ('origins' in patch) {
    const list = patch['origins']
    if (!Array.isArray(list) || list.length > MAX_ORIGINS) return err('invalid_origins')
    const origins: string[] = []
    for (const one of list) {
      const origin = normalizeOrigin(one)
      if (origin === undefined) return err('invalid_origins')
      if (!origins.includes(origin)) origins.push(origin)
    }
    writes.push([KEYS.origins, JSON.stringify(origins)])
  }
  if ('retentionDays' in patch) {
    const days = patch['retentionDays']
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) {
      return err('invalid_retention_days')
    }
    writes.push([KEYS.retentionDays, String(days)])
  }
  await transaction(ctx, async (tx) => {
    for (const [key, value] of writes) {
      await tx
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
    }
  })
  return ok(await readTrackingSettings(ctx.db))
}

/** What `POST /api/t` carries, already parsed from JSON. */
export interface PageView {
  visitorId: string
  path: string
  referrerHost: string | undefined
  attribution: Attribution
  /** A lead's reply token from a tracked email link (`philo_t`). */
  token: string | undefined
}

/** A page view from its JSON body, or undefined when it is not one. Unknown keys are ignored. */
export function readPageView(body: unknown): PageView | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const input = body as Record<string, unknown>
  const visitorId = input['v']
  if (typeof visitorId !== 'string' || !VISITOR_ID.test(visitorId)) return undefined
  const rawPath = input['p']
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return undefined
  const path = rawPath.split(/[?#]/)[0]!.slice(0, MAX_PATH)
  const rawHost = input['r']
  const referrerHost =
    typeof rawHost === 'string' && /^[a-z0-9.-]{1,253}$/i.test(rawHost)
      ? rawHost.toLowerCase().slice(0, MAX_HOST)
      : undefined
  const tags = input['u']
  const attribution =
    typeof tags === 'object' && tags !== null && !Array.isArray(tags)
      ? extractAttribution(tags as Record<string, unknown>)
      : {}
  const token = typeof input['t'] === 'string' && input['t'].length <= 64 ? input['t'] : undefined
  return { visitorId, path, referrerHost, attribution, token }
}

async function leadOfVisitor(db: Db, visitorId: string): Promise<number | undefined> {
  return (
    await db
      .select({ leadId: siteVisitors.leadId })
      .from(siteVisitors)
      .where(eq(siteVisitors.visitorId, visitorId))
      .limit(1)
  )[0]?.leadId
}

/**
 * Joins a visitor id to a lead — ADR-0037: their anonymous visits so far, and
 * every visit from now on. An id already joined to another lead moves to this
 * one for visits from now on; visits already joined stay where they are.
 */
export async function joinVisitor(ctx: PhiloTenantContext, visitorId: string, leadId: number): Promise<void> {
  if (!VISITOR_ID.test(visitorId)) return
  await transaction(ctx, async (tx) => {
    await tx
      .insert(siteVisitors)
      .values({ visitorId, leadId })
      .onConflictDoUpdate({ target: perTenant(siteVisitors, siteVisitors.visitorId), set: { leadId } })
    await tx
      .update(siteVisits)
      .set({ leadId })
      .where(and(eq(siteVisits.visitorId, visitorId), isNull(siteVisits.leadId)))
  })
}

export type RecordResult = 'recorded' | 'counted' | 'dropped'

/**
 * Files one page view into the visitor's open visit, or starts a new one.
 * Past the per-visit page cap the view is only counted; past the per-visitor
 * visit cap it is dropped.
 */
export async function recordPageView(ctx: PhiloTenantContext, view: PageView, now: Date): Promise<RecordResult> {
  if (view.token !== undefined) {
    const leadId = await leadIdForToken(ctx.db, view.token)
    if (leadId !== undefined) await joinVisitor(ctx, view.visitorId, leadId)
  }
  let started: { leadId: number; funnelId: number; visit: VisitRef } | undefined
  const result = await transaction(ctx, async (tx): Promise<RecordResult> => {
    const [open] = await tx
      .select({ id: siteVisits.id, lastAt: siteVisits.lastAt, pageCount: siteVisits.pageCount })
      .from(siteVisits)
      .where(eq(siteVisits.visitorId, view.visitorId))
      .orderBy(desc(siteVisits.lastAt), desc(siteVisits.id))
      .limit(1)
    const leadId = await leadOfVisitor(tx, view.visitorId)
    if (open !== undefined && now.getTime() - open.lastAt.getTime() < VISIT_GAP_MS) {
      await tx
        .update(siteVisits)
        .set({ lastAt: now, pageCount: open.pageCount + 1, ...(leadId === undefined ? {} : { leadId }) })
        .where(eq(siteVisits.id, open.id))
      if (open.pageCount >= MAX_PAGES_PER_VISIT) return 'counted'
      await tx.insert(sitePageViews).values({ visitId: open.id, path: view.path, at: now })
      return 'recorded'
    }
    const [visits] = await tx.select({ n: count() }).from(siteVisits).where(eq(siteVisits.visitorId, view.visitorId))
    if (Number(visits?.n ?? 0) >= MAX_VISITS_PER_VISITOR) return 'dropped'
    const [visit] = await tx
      .insert(siteVisits)
      .values({
        visitorId: view.visitorId,
        leadId: leadId ?? null,
        startedAt: now,
        lastAt: now,
        landingPath: view.path,
        referrerHost: view.referrerHost ?? null,
        attribution: JSON.stringify(view.attribution),
      })
      .returning({ id: siteVisits.id })
    await tx.insert(sitePageViews).values({ visitId: visit!.id, path: view.path, at: now })
    if (leadId !== undefined) started = await noteVisit(tx, leadId, visit!.id, view, now)
    return 'recorded'
  })
  // A known lead is back: the timeline has it already; tell the live stream,
  // webhooks and the "back on site" alert — ADR-0037, 16.2.
  if (started !== undefined) {
    ctx.feed.publish('lead.visited', started.funnelId, 'system', { leadId: started.leadId, visit: started.visit })
  }
  return result
}

/** The lead's last "back on site" alert must be this long ago for another. */
export const VISIT_ALERT_GAP_MS = 24 * 60 * 60_000

/**
 * A visit a known lead started: on its timeline, and an alert when none went
 * out for this lead in the last day. Nothing for a quarantined lead.
 */
async function noteVisit(
  tx: Db,
  leadId: number,
  visitId: number,
  view: PageView,
  now: Date,
): Promise<{ leadId: number; funnelId: number; visit: VisitRef } | undefined> {
  const lead = await findLead(tx, leadId)
  if (lead === undefined || lead.isSpam) return undefined
  const recent = await tx
    .select({ payload: leadEvents.payload })
    .from(leadEvents)
    .where(
      and(
        eq(leadEvents.leadId, leadId),
        eq(leadEvents.type, 'site_visited'),
        gt(leadEvents.createdAt, new Date(now.getTime() - VISIT_ALERT_GAP_MS)),
      ),
    )
  const alert = !recent.some((row) => readAlert(row.payload))
  const visit: VisitRef = {
    id: visitId,
    landingPath: view.path,
    referrerHost: view.referrerHost ?? null,
    startedAt: now.toISOString(),
    alert,
  }
  await tx.insert(leadEvents).values({
    leadId,
    type: 'site_visited',
    payload: JSON.stringify({ visitId, landingPath: visit.landingPath, referrerHost: visit.referrerHost, alert }),
    actor: 'lead',
    createdAt: now,
  })
  return { leadId, funnelId: lead.funnelId, visit }
}

function readAlert(payload: string): boolean {
  try {
    return (JSON.parse(payload) as { alert?: unknown }).alert === true
  } catch {
    return false
  }
}

export interface VisitRecord {
  id: number
  startedAt: string
  lastAt: string
  landingPath: string
  referrerHost: string | null
  attribution: Attribution
  pageCount: number
  pages: { path: string; at: string }[]
}

/** A lead's visits, newest first, each with the pages kept for it. */
export async function leadVisits(db: Db, leadId: number, limit = 50): Promise<VisitRecord[]> {
  const visits = await db
    .select()
    .from(siteVisits)
    .where(eq(siteVisits.leadId, leadId))
    .orderBy(desc(siteVisits.startedAt), desc(siteVisits.id))
    .limit(limit)
  if (visits.length === 0) return []
  const pages = await db
    .select({ visitId: sitePageViews.visitId, path: sitePageViews.path, at: sitePageViews.at })
    .from(sitePageViews)
    .where(
      inArray(
        sitePageViews.visitId,
        visits.map((visit) => visit.id),
      ),
    )
    .orderBy(asc(sitePageViews.at), asc(sitePageViews.id))
  return visits.map((visit) => ({
    id: visit.id,
    startedAt: visit.startedAt.toISOString(),
    lastAt: visit.lastAt.toISOString(),
    landingPath: visit.landingPath,
    referrerHost: visit.referrerHost,
    attribution: parseAttribution(visit.attribution),
    pageCount: visit.pageCount,
    pages: pages
      .filter((page) => page.visitId === visit.id)
      .map((page) => ({ path: page.path, at: page.at.toISOString() })),
  }))
}

/** Deletes anonymous visits idle longer than the retention period. Answers how many went. */
export async function pruneAnonymousVisits(ctx: PhiloTenantContext, now: Date = new Date()): Promise<number> {
  const { retentionDays } = await readTrackingSettings(ctx.db)
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60_000)
  const gone = await ctx.db
    .delete(siteVisits)
    .where(and(isNull(siteVisits.leadId), lt(siteVisits.lastAt, cutoff)))
    .returning({ id: siteVisits.id })
  return gone.length
}

/** The lead's token for `{{track_link}}`, only when a template uses it. `leadId` null is a preview. */
export async function siteTokenContext(
  ctx: PhiloTenantContext,
  leadId: number | null,
  sources: readonly string[],
): Promise<string | undefined> {
  if (leadId === null || !sources.some((source) => source.includes('track_link'))) return undefined
  return ensureReplyToken(ctx.db, leadId)
}

/** Anonymous visits past the retention period go once an hour — ADR-0037. */
export function startVisitUpkeep(tenants: Tenants, intervalMs = 60 * 60_000): () => void {
  return startTenantJob(tenants, 'tracking: prune visits', (ctx) => pruneAnonymousVisits(ctx), intervalMs)
}
