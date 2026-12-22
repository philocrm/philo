import { inArray } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { settings } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { trimTrailingSlashes } from '../trim-slashes.ts'

/** The instance's AI settings — ADR-0033. Admin-only, like the mail server's. */
export interface AiSettings {
  enabled: boolean
  baseUrl: string
  model: string
  /** Write-only: never returned by the API. Empty is allowed (local models). */
  apiKey: string
  dailyLimit: number
}

export const DEFAULT_DAILY_LIMIT = 500
export const MAX_DAILY_LIMIT = 100_000
const MAX_URL_LENGTH = 500
const MAX_MODEL_LENGTH = 200
const MAX_KEY_LENGTH = 1000

const KEYS = {
  enabled: 'ai.enabled',
  baseUrl: 'ai.base_url',
  model: 'ai.model',
  apiKey: 'ai.api_key',
  dailyLimit: 'ai.daily_limit',
} as const

export type AiSettingsError =
  | 'invalid_enabled'
  | 'invalid_base_url'
  | 'invalid_model'
  | 'invalid_api_key'
  | 'invalid_daily_limit'
  | 'not_configured'

export async function readAiSettings(db: Db): Promise<AiSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const stored = new Map(rows.map((row) => [row.key, row.value]))
  const limit = Number(stored.get(KEYS.dailyLimit))
  return {
    enabled: stored.get(KEYS.enabled) === 'true',
    baseUrl: stored.get(KEYS.baseUrl) ?? '',
    model: stored.get(KEYS.model) ?? '',
    apiKey: stored.get(KEYS.apiKey) ?? '',
    dailyLimit: Number.isInteger(limit) && limit >= 0 && limit <= MAX_DAILY_LIMIT ? limit : DEFAULT_DAILY_LIMIT,
  }
}

/** Enough to make a call: AI on, and an endpoint and a model to ask. */
export function isAiReady(config: AiSettings): boolean {
  return config.enabled && config.baseUrl !== '' && config.model !== ''
}

/** `https://host/v1` or `http://localhost:11434/v1`, without a trailing slash. */
export function normalizeBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed.length > MAX_URL_LENGTH) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  return trimTrailingSlashes(url.href)
}

/**
 * PATCH semantics: a key left out keeps its stored value. A new base URL
 * clears the stored key unless the same body sets one, so a key is never sent
 * to a host it was not entered for. Turning AI on needs an endpoint and a model.
 */
export function validateAiSettings(
  current: AiSettings,
  patch: Record<string, unknown>,
): Result<AiSettings, AiSettingsError> {
  const next = { ...current }
  if ('enabled' in patch) {
    if (typeof patch['enabled'] !== 'boolean') return err('invalid_enabled')
    next.enabled = patch['enabled']
  }
  if ('baseUrl' in patch) {
    const raw = patch['baseUrl']
    const url = typeof raw === 'string' ? normalizeBaseUrl(raw) : undefined
    if (url === undefined) return err('invalid_base_url')
    if (url !== current.baseUrl) next.apiKey = ''
    next.baseUrl = url
  }
  if ('model' in patch) {
    const raw = patch['model']
    if (typeof raw !== 'string' || raw.trim().length > MAX_MODEL_LENGTH) return err('invalid_model')
    next.model = raw.trim()
  }
  if ('apiKey' in patch) {
    const raw = patch['apiKey']
    if (typeof raw !== 'string' || raw.length > MAX_KEY_LENGTH || /[\r\n]/.test(raw)) return err('invalid_api_key')
    next.apiKey = raw.trim()
  }
  if ('dailyLimit' in patch) {
    const raw = patch['dailyLimit']
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_DAILY_LIMIT) {
      return err('invalid_daily_limit')
    }
    next.dailyLimit = raw
  }
  if (next.enabled && (next.baseUrl === '' || next.model === '')) return err('not_configured')
  return ok(next)
}

export async function writeAiSettings(ctx: PhiloTenantContext, config: AiSettings): Promise<void> {
  const values = [
    { key: KEYS.enabled, value: String(config.enabled) },
    { key: KEYS.baseUrl, value: config.baseUrl },
    { key: KEYS.model, value: config.model },
    { key: KEYS.apiKey, value: config.apiKey },
    { key: KEYS.dailyLimit, value: String(config.dailyLimit) },
  ]
  await transaction(ctx, async (tx) => {
    for (const row of values) {
      await tx
        .insert(settings)
        .values(row)
        .onConflictDoUpdate({
          target: perTenant(settings, settings.key),
          set: { value: row.value, updatedAt: new Date() },
        })
    }
  })
}
