import type { ModelProvider, ModelRequest } from '@philo/contracts'
import { and, gte, lt, ne, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import { isOpen } from '../db/index.ts'
import { aiRequests } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import { localClock, localDayBounds, readTimezone } from '../settings/zone.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { perTenantState } from '../tenancy/state.ts'
import { openAiCompatible } from './client.ts'
import { isAiReady, readAiSettings, type AiSettings } from './settings.ts'

/** The features that may call a model — ADR-0033. Written to the request log. */
export type AiFeature = 'test' | 'brief' | 'reply' | 'fields' | 'search' | 'next_step' | 'chat'

export interface AiDeps {
  tenant: PhiloTenantContext
  /** A provider in place of the settings-built one: the hosted seam, and tests. */
  modelProvider?: ModelProvider | undefined
  /** For the settings-built provider; tests point it at a fake endpoint. */
  fetch?: typeof fetch | undefined
  /** The deployment locked AI off — `PHILO_AI=off`. Wins over the settings and over `modelProvider`. */
  locked?: boolean | undefined
}

export type AiError = 'ai_locked' | 'ai_off' | 'busy' | 'limit_reached' | 'model_failed'

export interface AiCall {
  feature: AiFeature
  leadId?: number | null
  userId?: number | null
  request: ModelRequest
}

/** Log rows older than this are removed — ADR-0033. */
export const AI_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** One call at a time per user, per business: a second click waits for the first. */
const inFlight = perTenantState(() => new Set<number>())

/** Whether AI is on for this business, for routes that only need to know. */
export async function aiReady(deps: AiDeps): Promise<boolean> {
  if (deps.locked === true) return false
  return deps.modelProvider !== undefined
    ? (await readAiSettings(deps.tenant.db)).enabled
    : isAiReady(await readAiSettings(deps.tenant.db))
}

export function providerFor(deps: AiDeps, config: AiSettings): ModelProvider {
  return deps.modelProvider ?? openAiCompatible(config, deps.fetch)
}

/**
 * Ask the model, within the instance's limits, and log the call — ADR-0033.
 * Answers the model's text, which callers treat as a proposal: shown as plain
 * text, or checked by the same code that checks a person's input.
 */
export async function callModel(
  deps: AiDeps,
  call: AiCall,
  options: { config?: AiSettings } = {},
): Promise<Result<string, AiError> & { detail?: string }> {
  // Before anything else, the connection test included: locked means no request leaves.
  if (deps.locked === true) return err('ai_locked')
  const config = options.config ?? (await readAiSettings(deps.tenant.db))
  const ready = deps.modelProvider !== undefined ? config.enabled : isAiReady(config)
  if (!ready && call.feature !== 'test') return err('ai_off')

  const userId = call.userId ?? null
  const users = inFlight(deps.tenant)
  if (userId !== null && users.has(userId)) return err('busy')

  const provider = providerFor(deps, config)
  const log = async (outcome: 'ok' | 'error' | 'limit', durationMs: number, tokens: [number | null, number | null]) => {
    await deps.tenant.db.insert(aiRequests).values({
      feature: call.feature,
      leadId: call.leadId ?? null,
      userId,
      model: provider.model,
      inputTokens: tokens[0],
      outputTokens: tokens[1],
      durationMs,
      outcome,
    })
  }

  // Taken before anything is awaited, so two clicks at once are still one call.
  if (userId !== null) users.add(userId)
  try {
    if ((await callsToday(deps.tenant)) >= config.dailyLimit) {
      await log('limit', 0, [null, null])
      return err('limit_reached')
    }
    const started = Date.now()
    const result = await provider.complete(call.request)
    const duration = Date.now() - started
    if (!result.ok) {
      await log('error', duration, [null, null])
      return { ...err('model_failed'), detail: result.error }
    }
    await log('ok', duration, [result.inputTokens, result.outputTokens])
    return ok(result.text)
  } finally {
    if (userId !== null) users.delete(userId)
  }
}

/** Calls made today in the business's time zone, not counting refused ones. */
export async function callsToday(ctx: PhiloTenantContext, now = new Date()): Promise<number> {
  const timezone = await readTimezone(ctx.db)
  const bounds = localDayBounds(localClock(timezone, now).today, timezone)
  if (bounds === undefined) return 0
  const [row] = await ctx.db
    .select({ count: asNumber(sql<number>`count(*)`) })
    .from(aiRequests)
    .where(
      and(
        gte(aiRequests.createdAt, bounds.start),
        lt(aiRequests.createdAt, bounds.end),
        ne(aiRequests.outcome, 'limit'),
      ),
    )
  return row?.count ?? 0
}

export async function pruneAiLog(ctx: PhiloTenantContext, now = new Date()): Promise<void> {
  await ctx.db.delete(aiRequests).where(lt(aiRequests.createdAt, new Date(now.getTime() - AI_LOG_RETENTION_MS)))
}

/** Daily, per business — ADR-0033. */
export function startAiLogUpkeep(tenants: Tenants): () => void {
  return startTenantJob(
    tenants,
    'ai: prune request log',
    async (ctx) => {
      if (isOpen(ctx.db)) await pruneAiLog(ctx)
    },
    24 * 60 * 60 * 1000,
  )
}
