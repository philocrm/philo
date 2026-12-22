import { randomBytes } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { leads, portalLinks, settings, stages } from '../db/schema.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { trimTrailingSlashes } from '../trim-slashes.ts'

/*
 * The lead portal — ADR-0041. One live link per lead, carried by Philo's own
 * messages through `{{portal_link}}`, and kept as issued so later messages
 * repeat it. A link lives `link_days` after the last message that carried it.
 */

const KEYS = { enabled: 'portal.enabled', linkDays: 'portal.link_days' } as const
export const DEFAULT_LINK_DAYS = 30
export const MAX_LINK_DAYS = 365
const DAY_MS = 24 * 60 * 60 * 1000
export const PORTAL_PATH = '/p'

export interface PortalSettings {
  enabled: boolean
  linkDays: number
}

export async function readPortalSettings(db: Db): Promise<PortalSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  const days = Number(stored.get(KEYS.linkDays))
  return {
    enabled: stored.get(KEYS.enabled) === 'true',
    linkDays: Number.isInteger(days) && days >= 1 && days <= MAX_LINK_DAYS ? days : DEFAULT_LINK_DAYS,
  }
}

export type PortalSettingsError = 'invalid_enabled' | 'invalid_link_days'

export async function updatePortalSettings(
  db: Db,
  patch: Record<string, unknown>,
): Promise<{ ok: true; value: PortalSettings } | { ok: false; error: PortalSettingsError }> {
  const writes: [string, string][] = []
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return { ok: false, error: 'invalid_enabled' }
    writes.push([KEYS.enabled, String(patch['enabled'])])
  }
  if ('linkDays' in patch) {
    const days = patch['linkDays']
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_LINK_DAYS) {
      return { ok: false, error: 'invalid_link_days' }
    }
    writes.push([KEYS.linkDays, String(days)])
  }
  for (const [key, value] of writes) {
    await db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
  }
  return { ok: true, value: await readPortalSettings(db) }
}

function newToken(): string {
  return randomBytes(32).toString('base64url')
}

export function portalUrl(ctx: PhiloTenantContext, token: string): string {
  return `${trimTrailingSlashes(ctx.urls.publicBaseUrl)}${PORTAL_PATH}/${token}`
}

export interface PortalLinkState {
  url: string
  expiresAt: Date
  lastUsedAt: Date | null
}

async function liveLink(db: Db, leadId: number, now: Date) {
  const [row] = await db
    .select({
      id: portalLinks.id,
      token: portalLinks.token,
      expiresAt: portalLinks.expiresAt,
      lastUsedAt: portalLinks.lastUsedAt,
    })
    .from(portalLinks)
    .where(and(eq(portalLinks.leadId, leadId), isNull(portalLinks.revokedAt), gt(portalLinks.expiresAt, now)))
    .orderBy(desc(portalLinks.id))
    .limit(1)
  return row
}

/** The lead's live link, for staff to see. Undefined when there is none. */
export async function portalLinkState(
  ctx: PhiloTenantContext,
  leadId: number,
  now = new Date(),
): Promise<PortalLinkState | undefined> {
  const live = await liveLink(ctx.db, leadId, now)
  if (live === undefined) return undefined
  return { url: portalUrl(ctx, live.token), expiresAt: live.expiresAt, lastUsedAt: live.lastUsedAt }
}

async function leadExists(db: Db, leadId: number): Promise<boolean> {
  return (await db.select({ id: leads.id }).from(leads).where(eq(leads.id, leadId)).limit(1)).length > 0
}

/**
 * A new link for the lead, voiding any other: staff asked for a fresh one
 * (the old was forwarded, or lost). Undefined when the lead is gone.
 */
export async function issuePortalLink(
  ctx: PhiloTenantContext,
  leadId: number,
  now = new Date(),
): Promise<PortalLinkState | undefined> {
  if (!(await leadExists(ctx.db, leadId))) return undefined
  await revokePortalLinks(ctx.db, leadId, now)
  const { linkDays } = await readPortalSettings(ctx.db)
  const token = newToken()
  const expiresAt = new Date(now.getTime() + linkDays * DAY_MS)
  await ctx.db.insert(portalLinks).values({ leadId, token, expiresAt, createdAt: now })
  return { url: portalUrl(ctx, token), expiresAt, lastUsedAt: null }
}

export async function revokePortalLinks(db: Db, leadId: number, now = new Date()): Promise<void> {
  await db
    .update(portalLinks)
    .set({ revokedAt: now })
    .where(and(eq(portalLinks.leadId, leadId), isNull(portalLinks.revokedAt)))
}

/**
 * The link a message is about to carry: the live one, its life moved
 * forward, or a new one. Undefined when the portal is off or the lead is gone.
 */
export async function portalLinkForMessage(
  ctx: PhiloTenantContext,
  leadId: number,
  now = new Date(),
): Promise<string | undefined> {
  const config = await readPortalSettings(ctx.db)
  if (!config.enabled) return undefined
  const live = await liveLink(ctx.db, leadId, now)
  if (live === undefined) return (await issuePortalLink(ctx, leadId, now))?.url
  const expiresAt = new Date(now.getTime() + config.linkDays * DAY_MS)
  if (expiresAt > live.expiresAt) {
    await ctx.db.update(portalLinks).set({ expiresAt }).where(eq(portalLinks.id, live.id))
  }
  return portalUrl(ctx, live.token)
}

/**
 * `{{portal_link}}` for a template — only looked up when one of its texts
 * asks, so a message without the tag never issues a link. Empty for a
 * preview (no lead) and when the portal is off: a template naming it still
 * renders.
 */
export async function portalLinkContext(
  ctx: PhiloTenantContext,
  leadId: number | null,
  sources: readonly string[],
): Promise<string | undefined> {
  if (!sources.some((source) => source.includes('portal_link'))) return undefined
  if (leadId === null) return `${trimTrailingSlashes(ctx.urls.publicBaseUrl)}${PORTAL_PATH}/…`
  return (await portalLinkForMessage(ctx, leadId)) ?? ''
}

/** Bounds a token before it reaches the index: 32 bytes base64url is 43 characters. */
const TOKEN_SHAPE = /^[\w-]{43}$/

export interface PortalVisit {
  leadId: number
  linkId: number
}

/** The lead a live token opens, recording the visit. Undefined for anything else, all alike. */
export async function openPortal(db: Db, token: string, now = new Date()): Promise<PortalVisit | undefined> {
  if (!TOKEN_SHAPE.test(token)) return undefined
  if (!(await readPortalSettings(db)).enabled) return undefined
  const [row] = await db
    .select({ id: portalLinks.id, leadId: portalLinks.leadId })
    .from(portalLinks)
    .where(and(eq(portalLinks.token, token), isNull(portalLinks.revokedAt), gt(portalLinks.expiresAt, now)))
    .limit(1)
  if (row === undefined) return undefined
  await db.update(portalLinks).set({ lastUsedAt: now }).where(eq(portalLinks.id, row.id))
  return { leadId: row.leadId, linkId: row.id }
}

export interface PortalStatus {
  name: string | null
  /** The stage's own words for leads, or null for the neutral line. */
  label: string | null
  message: string | null
}

/** What the status block shows: never the stage's internal name. */
export async function portalStatus(db: Db, leadId: number): Promise<PortalStatus | undefined> {
  const [row] = await db
    .select({ name: leads.name, label: stages.portalLabel, message: stages.portalMessage })
    .from(leads)
    .leftJoin(stages, eq(stages.id, leads.currentStageId))
    .where(eq(leads.id, leadId))
    .limit(1)
  if (row === undefined) return undefined
  const label = row.label?.trim() ?? ''
  const message = row.message?.trim() ?? ''
  return { name: row.name, label: label === '' ? null : label, message: message === '' ? null : message }
}
