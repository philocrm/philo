/*
 * Conversion connections — ADR-0015. A funnel's link to one ad platform
 * account, configured by an admin. What a connection may send is decided by
 * the core (dispatch.ts), never by settings: these only choose which stages,
 * which intake keys hold platform ids, and which contact hashes go along.
 */

import { randomBytes } from 'node:crypto'
import { and, asc, eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import type { Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { conversionConnections, pipelines, settings, stages } from '../db/schema.ts'
import { err, ok, type Result } from '../result.ts'
import { googleProvider } from './google.ts'
import { metaProvider } from './meta.ts'
import type { ConversionProvider } from './provider.ts'

/** Every adapter this release ships. A connection can name nothing else. */
export const PROVIDERS: Readonly<Record<string, ConversionProvider>> = {
  meta: metaProvider as unknown as ConversionProvider,
  google: googleProvider as unknown as ConversionProvider,
}
export const PROVIDER_IDS = Object.keys(PROVIDERS)

/** The contact identifiers a connection may send, hashed — ADR-0023. */
export const CONTACT_FIELDS = ['email', 'phone'] as const
export type ContactField = (typeof CONTACT_FIELDS)[number]

export const MAX_INTAKE_KEY_LENGTH = 100
export const MAX_COUNTRY_CODE_LENGTH = 4
/** Stored per attempt; enough to say what went wrong, not a copy of the response. */
const MAX_ERROR_LENGTH = 300

export type ConversionError =
  | 'funnel_not_found'
  | 'connection_not_found'
  | 'invalid_provider'
  | 'provider_exists'
  | 'invalid_config'
  | 'invalid_secret'
  | 'invalid_stage_events'
  | 'invalid_click_id_keys'
  | 'invalid_consent_key'
  | 'invalid_phone_country_code'
  | 'invalid_flag'
  | 'invalid_contact_fields'
  | 'incomplete'

export interface StageEvent {
  stageId: number
  eventName: string
}

export interface ConversionOutcome {
  at: string
  status: number | null
  ok: boolean
  error: string | null
}

/** A connection as answered. Credentials never are: only whether there are any. */
export interface ConversionConnectionRecord {
  id: number
  funnelId: number
  provider: string
  enabled: boolean
  config: Record<string, unknown>
  hasSecret: boolean
  /** Who the credentials sign in as, where the platform has such a thing (Google's service account email). */
  credentialLabel: string | null
  stageEvents: StageEvent[]
  clickIdKeys: Record<string, string>
  contactFields: ContactField[]
  requirePlatformId: boolean
  consentKey: string
  phoneCountryCode: string
  actor: string
  createdAt: string
  lastOutcome: ConversionOutcome | null
  /** Counted in memory, so since the server last started. */
  sentSinceBoot: number
  skippedSinceBoot: number
}

/** What dispatch needs: the record's sending parts, with the provider and parsed settings. */
export interface ConversionTarget {
  id: number
  funnelId: number
  provider: ConversionProvider
  config: Record<string, unknown>
  secret: Record<string, unknown>
  stageEvents: Map<number, string>
  clickIdKeys: Record<string, string>
  contactFields: ContactField[]
  requirePlatformId: boolean
  consentKey: string
  phoneCountryCode: string
}

type Row = typeof conversionConnections.$inferSelect

interface Counts {
  sent: number
  skipped: number
}

/** Per database, so test instances in one process do not share counts. */
const COUNTS = new WeakMap<Db, Map<number, Counts>>()

function countsOf(db: Db, id: number): Counts {
  let byId = COUNTS.get(db)
  if (byId === undefined) COUNTS.set(db, (byId = new Map()))
  let counts = byId.get(id)
  if (counts === undefined) byId.set(id, (counts = { sent: 0, skipped: 0 }))
  return counts
}

export function countSent(db: Db, id: number, n: number): void {
  countsOf(db, id).sent += n
}

export function countSkipped(db: Db, id: number): void {
  countsOf(db, id).skipped += 1
}

function parseJson<T>(raw: string | null, fallback: T, check: (value: unknown) => boolean): T {
  if (raw === null) return fallback
  try {
    const value: unknown = JSON.parse(raw)
    return check(value) ? (value as T) : fallback
  } catch {
    return fallback
  }
}

const isObject = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value)

function storedStageEvents(row: Row): StageEvent[] {
  return parseJson<unknown[]>(row.stageEvents, [], Array.isArray).filter(
    (entry): entry is StageEvent =>
      isObject(entry) &&
      Number.isSafeInteger((entry as StageEvent).stageId) &&
      typeof (entry as StageEvent).eventName === 'string',
  )
}

function storedClickIdKeys(row: Row): Record<string, string> {
  const raw = parseJson<Record<string, unknown>>(row.clickIdKeys, {}, isObject)
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function storedContactFields(row: Row): ContactField[] {
  return parseContactFields(parseJson<unknown>(row.contactFields, [], Array.isArray)) ?? []
}

/** A list of known identifiers, each at most once, in a fixed order. */
function parseContactFields(raw: unknown): ContactField[] | undefined {
  if (!Array.isArray(raw)) return undefined
  if (!raw.every((entry) => (CONTACT_FIELDS as readonly unknown[]).includes(entry))) return undefined
  return CONTACT_FIELDS.filter((field) => raw.includes(field))
}

function credentialLabelOf(row: Row): string | null {
  const provider = PROVIDERS[row.provider]
  if (provider?.credentialLabel === undefined || row.secret === null) return null
  const secret = provider.parseSecret(parseJson<unknown>(row.secret, null, isObject))
  if (!secret.ok) return null
  const label = provider.credentialLabel(secret.value)
  return label === '' ? null : label
}

/** Whether stored credentials can send under `config`: parsed, and complete by the adapter's lights. */
function canSend(provider: ConversionProvider, config: Record<string, unknown>, secretJson: string | null): boolean {
  if (secretJson === null) return false
  const parsedConfig = provider.parseConfig(config)
  const secret = provider.parseSecret(parseJson<unknown>(secretJson, null, isObject))
  if (!parsedConfig.ok || !secret.ok) return false
  return provider.canSend?.(parsedConfig.value, secret.value) ?? true
}

function toRecord(db: Db, row: Row): ConversionConnectionRecord {
  const counts = countsOf(db, row.id)
  return {
    id: row.id,
    funnelId: row.pipelineId,
    provider: row.provider,
    enabled: row.enabled,
    config: parseJson<Record<string, unknown>>(row.config, {}, isObject),
    hasSecret: row.secret !== null,
    credentialLabel: credentialLabelOf(row),
    stageEvents: storedStageEvents(row),
    clickIdKeys: storedClickIdKeys(row),
    contactFields: storedContactFields(row),
    requirePlatformId: row.requirePlatformId,
    consentKey: row.consentKey,
    phoneCountryCode: row.phoneCountryCode,
    actor: row.actor,
    createdAt: row.createdAt.toISOString(),
    lastOutcome:
      row.lastAttemptAt === null
        ? null
        : {
            at: row.lastAttemptAt.toISOString(),
            status: row.lastStatus,
            ok: row.lastError === null,
            error: row.lastError,
          },
    sentSinceBoot: counts.sent,
    skippedSinceBoot: counts.skipped,
  }
}

/** Ready to send: the adapter accepts the settings and credentials, and some stage is reported. */
async function toTarget(db: Executor, row: Row): Promise<ConversionTarget | undefined> {
  const provider = PROVIDERS[row.provider]
  if (provider === undefined || row.secret === null) return undefined
  const config = provider.parseConfig(parseJson<Record<string, unknown>>(row.config, {}, isObject))
  const secret = provider.parseSecret(parseJson<unknown>(row.secret, null, isObject))
  if (!config.ok || !secret.ok) return undefined
  if (provider.canSend !== undefined && !provider.canSend(config.value, secret.value)) return undefined
  // Only stages still in the funnel: a deleted stage's entry is inert, not an error.
  const funnelStages = new Set(
    (await db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, row.pipelineId))).map((stage) => stage.id),
  )
  const stageEvents = new Map(
    storedStageEvents(row)
      .filter((entry) => funnelStages.has(entry.stageId))
      .map((entry) => [entry.stageId, entry.eventName] as const),
  )
  if (stageEvents.size === 0) return undefined
  return {
    id: row.id,
    funnelId: row.pipelineId,
    provider,
    config: config.value as Record<string, unknown>,
    secret: secret.value as Record<string, unknown>,
    stageEvents,
    clickIdKeys: storedClickIdKeys(row),
    contactFields: storedContactFields(row),
    requirePlatformId: row.requirePlatformId,
    consentKey: row.consentKey,
    phoneCountryCode: row.phoneCountryCode,
  }
}

async function funnelExists(db: Executor, funnelId: number): Promise<boolean> {
  return (await db.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, funnelId)).limit(1)).length > 0
}

async function findRow(db: Executor, funnelId: number, id: number): Promise<Row | undefined> {
  const [row] = await db
    .select()
    .from(conversionConnections)
    .where(and(eq(conversionConnections.id, id), eq(conversionConnections.pipelineId, funnelId)))
    .limit(1)
  return row
}

export async function listConnections(ctx: PhiloTenantContext, funnelId: number): Promise<Result<ConversionConnectionRecord[], ConversionError>> {
  const { db } = ctx
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')
  const rows = await db
    .select()
    .from(conversionConnections)
    .where(eq(conversionConnections.pipelineId, funnelId))
    .orderBy(asc(conversionConnections.id))
  return ok(rows.map((row) => toRecord(db, row)))
}

export interface ConnectionInput {
  provider?: unknown
  enabled?: unknown
  config?: unknown
  secret?: unknown
  stageEvents?: unknown
  clickIdKeys?: unknown
  contactFields?: unknown
  /** Before ADR-0023: true is both identifiers, false none. */
  sendContact?: unknown
  requirePlatformId?: unknown
  consentKey?: unknown
  phoneCountryCode?: unknown
}

/** An intake key as it appears in `fields`: any non-empty key up to the bound, trimmed. */
function intakeKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim()
  return key.length > MAX_INTAKE_KEY_LENGTH ? undefined : key
}

async function parseStageEvents(
  db: Executor,
  funnelId: number,
  provider: ConversionProvider,
  raw: unknown,
): Promise<StageEvent[] | undefined> {
  if (!Array.isArray(raw)) return undefined
  const funnelStages = new Map(
    (await db
      .select({ id: stages.id, name: stages.name })
      .from(stages)
      .where(eq(stages.pipelineId, funnelId)))
      .map((stage) => [stage.id, stage.name]),
  )
  const seen = new Set<number>()
  const out: StageEvent[] = []
  for (const entry of raw as unknown[]) {
    if (!isObject(entry)) return undefined
    const { stageId, eventName } = entry as Record<string, unknown>
    if (typeof stageId !== 'number' || !funnelStages.has(stageId) || seen.has(stageId)) return undefined
    seen.add(stageId)
    const given = eventName === undefined || eventName === null || eventName === '' ? undefined : eventName
    if (given !== undefined && typeof given !== 'string') return undefined
    const name = provider.normalizeEventName(given ?? provider.defaultEventName(funnelStages.get(stageId)!))
    if (name === undefined) return undefined
    out.push({ stageId, eventName: name })
  }
  return out
}

function parseClickIdKeys(provider: ConversionProvider, raw: unknown): Record<string, string> | undefined {
  if (!isObject(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [type, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!provider.idTypes.includes(type)) return undefined
    const key = intakeKey(value)
    if (key === undefined) return undefined
    if (key !== '') out[type] = key
  }
  return out
}

function parseFlag(raw: unknown, fallback: boolean): boolean | undefined {
  if (raw === undefined) return fallback
  return typeof raw === 'boolean' ? raw : undefined
}

interface Draft {
  enabled: boolean
  config: Record<string, unknown>
  secret: string | null
  stageEvents: StageEvent[]
  clickIdKeys: Record<string, string>
  contactFields: ContactField[]
  requirePlatformId: boolean
  consentKey: string
  phoneCountryCode: string
}

/**
 * Applies `input` over `base`. A key left out keeps its value. Credentials are
 * cleared when the account they belong to changes, unless new ones come with it.
 */
async function applyInput(
  db: Executor,
  funnelId: number,
  provider: ConversionProvider,
  base: Draft,
  input: ConnectionInput,
  creating: boolean,
): Promise<Result<Draft, ConversionError>> {
  const next: Draft = { ...base }

  if (input.config !== undefined || creating) {
    if (input.config !== undefined && !isObject(input.config)) return err('invalid_config')
    const merged = { ...base.config, ...(input.config as Record<string, unknown> | undefined) }
    const parsed = provider.parseConfig(merged)
    if (!parsed.ok) return err('invalid_config')
    const config = parsed.value as Record<string, unknown>
    if (!creating) {
      const before = provider.parseConfig(base.config)
      if (!before.ok || provider.accountOf(before.value) !== provider.accountOf(config)) next.secret = null
    }
    next.config = config
  }

  if (input.secret !== undefined) {
    if (input.secret === null) next.secret = null
    else {
      const parsed = provider.parseSecret(input.secret)
      if (!parsed.ok) return err('invalid_secret')
      next.secret = JSON.stringify(parsed.value)
    }
  }

  if (input.stageEvents !== undefined) {
    const parsed = await parseStageEvents(db, funnelId, provider, input.stageEvents)
    if (parsed === undefined) return err('invalid_stage_events')
    next.stageEvents = parsed
  }

  if (input.clickIdKeys !== undefined) {
    const parsed = parseClickIdKeys(provider, input.clickIdKeys)
    if (parsed === undefined) return err('invalid_click_id_keys')
    next.clickIdKeys = parsed
  }

  if (input.consentKey !== undefined) {
    const key = intakeKey(input.consentKey)
    if (key === undefined) return err('invalid_consent_key')
    next.consentKey = key
  }

  if (input.phoneCountryCode !== undefined) {
    if (typeof input.phoneCountryCode !== 'string') return err('invalid_phone_country_code')
    const code = input.phoneCountryCode.trim().replace(/^\+/, '')
    if (code !== '' && !/^[1-9]\d{0,3}$/.test(code)) return err('invalid_phone_country_code')
    next.phoneCountryCode = code
  }

  if (input.contactFields !== undefined) {
    const parsed = parseContactFields(input.contactFields)
    if (parsed === undefined) return err('invalid_contact_fields')
    next.contactFields = parsed
  } else if (input.sendContact !== undefined) {
    if (typeof input.sendContact !== 'boolean') return err('invalid_flag')
    next.contactFields = input.sendContact ? [...CONTACT_FIELDS] : []
  }
  const requirePlatformId = parseFlag(input.requirePlatformId, next.requirePlatformId)
  // Created off, always: turning a connection on is its own step — ADR-0015.
  const enabled = creating ? false : parseFlag(input.enabled, next.enabled)
  if (requirePlatformId === undefined || enabled === undefined) return err('invalid_flag')
  next.requirePlatformId = requirePlatformId
  next.enabled = enabled

  // An enabled connection must stay able to send: credentials, and a stage to report.
  if (next.enabled && (!canSend(provider, next.config, next.secret) || next.stageEvents.length === 0)) return err('incomplete')
  return ok(next)
}

function toValues(draft: Draft) {
  return {
    enabled: draft.enabled,
    config: JSON.stringify(draft.config),
    secret: draft.secret,
    stageEvents: JSON.stringify(draft.stageEvents),
    clickIdKeys: JSON.stringify(draft.clickIdKeys),
    contactFields: JSON.stringify(draft.contactFields),
    requirePlatformId: draft.requirePlatformId,
    consentKey: draft.consentKey,
    phoneCountryCode: draft.phoneCountryCode,
  }
}

export async function createConnection(
  ctx: PhiloTenantContext,
  funnelId: number,
  input: ConnectionInput,
  actor: string,
): Promise<Result<ConversionConnectionRecord, ConversionError>> {
  const { db } = ctx
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')
  if (typeof input.provider !== 'string' || PROVIDERS[input.provider] === undefined) return err('invalid_provider')
  const providerId = input.provider
  const provider = PROVIDERS[providerId]!
  const base: Draft = {
    enabled: false,
    config: {},
    secret: null,
    stageEvents: [],
    clickIdKeys: {},
    contactFields: [...CONTACT_FIELDS],
    requirePlatformId: true,
    consentKey: '',
    phoneCountryCode: '',
  }
  const draft = await applyInput(db, funnelId, provider, base, input, true)
  if (!draft.ok) return draft
  if (await findByProvider(db, funnelId, providerId) !== undefined) return err('provider_exists')
  const [row] = await db
    .insert(conversionConnections)
    .values({ pipelineId: funnelId, provider: providerId, actor, ...toValues(draft.value) })
    .returning()
  if (row === undefined) throw new Error('conversion connection insert returned no row')
  return ok(toRecord(db, row))
}

async function findByProvider(db: Executor, funnelId: number, provider: string): Promise<Row | undefined> {
  const [row] = await db
    .select()
    .from(conversionConnections)
    .where(and(eq(conversionConnections.pipelineId, funnelId), eq(conversionConnections.provider, provider)))
    .limit(1)
  return row
}

function draftOf(row: Row): Draft {
  return {
    enabled: row.enabled,
    config: parseJson<Record<string, unknown>>(row.config, {}, isObject),
    secret: row.secret,
    stageEvents: storedStageEvents(row),
    clickIdKeys: storedClickIdKeys(row),
    contactFields: storedContactFields(row),
    requirePlatformId: row.requirePlatformId,
    consentKey: row.consentKey,
    phoneCountryCode: row.phoneCountryCode,
  }
}

/** Patch semantics. The provider is fixed: another platform is another connection. */
export async function updateConnection(
  ctx: PhiloTenantContext,
  funnelId: number,
  id: number,
  input: ConnectionInput,
): Promise<Result<ConversionConnectionRecord, ConversionError>> {
  const { db } = ctx
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')
  const row = await findRow(db, funnelId, id)
  if (row === undefined) return err('connection_not_found')
  const provider = PROVIDERS[row.provider]
  if (provider === undefined) return err('invalid_provider')
  if (input.provider !== undefined && input.provider !== row.provider) return err('invalid_provider')
  const draft = await applyInput(db, funnelId, provider, draftOf(row), input, false)
  if (!draft.ok) return draft
  const [updated] = await db
    .update(conversionConnections)
    .set(toValues(draft.value))
    .where(eq(conversionConnections.id, id))
    .returning()
  return updated === undefined ? err('connection_not_found') : ok(toRecord(db, updated))
}

export async function deleteConnection(ctx: PhiloTenantContext, funnelId: number, id: number): Promise<Result<ConversionConnectionRecord[], ConversionError>> {
  const { db } = ctx
  if (!(await funnelExists(db, funnelId))) return err('funnel_not_found')
  const deleted = await db
    .delete(conversionConnections)
    .where(and(eq(conversionConnections.id, id), eq(conversionConnections.pipelineId, funnelId)))
    .returning({ id: conversionConnections.id })
  if (deleted.length === 0) return err('connection_not_found')
  return listConnections(ctx, funnelId)
}

/** For Test: ready or not, as long as it has what a request needs. */
export async function findTarget(ctx: PhiloTenantContext, funnelId: number, id: number): Promise<Result<ConversionTarget, ConversionError>> {
  const { db } = ctx
  const row = await findRow(db, funnelId, id)
  if (row === undefined) return err('connection_not_found')
  const provider = PROVIDERS[row.provider]
  if (provider === undefined) return err('invalid_provider')
  const config = provider.parseConfig(parseJson<Record<string, unknown>>(row.config, {}, isObject))
  const secret = provider.parseSecret(parseJson<unknown>(row.secret, null, isObject))
  if (!config.ok || !secret.ok) return err('incomplete')
  return ok({
    ...((await toTarget(db, row)) ?? {
      id: row.id,
      funnelId: row.pipelineId,
      provider,
      stageEvents: new Map(),
      clickIdKeys: storedClickIdKeys(row),
      contactFields: storedContactFields(row),
      requirePlatformId: row.requirePlatformId,
      consentKey: row.consentKey,
      phoneCountryCode: row.phoneCountryCode,
    }),
    config: config.value as Record<string, unknown>,
    secret: secret.value as Record<string, unknown>,
  })
}

/** The funnel's enabled connections that can send. */
export async function enabledTargets(db: Executor, funnelId: number): Promise<ConversionTarget[]> {
  const rows = await db
    .select()
    .from(conversionConnections)
    .where(and(eq(conversionConnections.pipelineId, funnelId), eq(conversionConnections.enabled, true)))
    .orderBy(asc(conversionConnections.id))
  const targets: ConversionTarget[] = []
  for (const row of rows) {
    const target = await toTarget(db, row)
    if (target !== undefined) targets.push(target)
  }
  return targets
}

/** The connection as it now stands, if it is still enabled and able to send. */
export async function currentTarget(db: Executor, id: number): Promise<ConversionTarget | undefined> {
  const [row] = await db.select().from(conversionConnections).where(eq(conversionConnections.id, id)).limit(1)
  return row !== undefined && row.enabled ? await toTarget(db, row) : undefined
}

export async function recordOutcome(db: Executor, id: number, status: number | null, error: string | null): Promise<void> {
  await db.update(conversionConnections)
    .set({ lastAttemptAt: new Date(), lastStatus: status, lastError: error?.slice(0, MAX_ERROR_LENGTH) ?? null })
    .where(eq(conversionConnections.id, id))
}

const SALT_KEY = 'conversions.external_id_salt'

/**
 * A random value made once per instance. Hashed with a lead id, it gives a
 * platform an external id that ties one lead's conversions together without
 * exposing Philo's numbering, and that survives a change of the instance's URL.
 */
export async function externalIdSalt(db: Executor): Promise<string> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SALT_KEY)).limit(1)
  if (row !== undefined) return row.value
  await db.insert(settings).values({ key: SALT_KEY, value: randomBytes(32).toString('hex') }).onConflictDoNothing()
  const [stored] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SALT_KEY)).limit(1)
  return stored!.value
}

/**
 * Writes credentials worked out by Philo itself — a Google sign-in's refresh
 * token (ADR-0021) — onto the connection, without touching anything else.
 */
export async function storeSecret(ctx: PhiloTenantContext, funnelId: number, id: number, secret: Record<string, unknown>): Promise<boolean> {
  const { db } = ctx
  const result = await db
    .update(conversionConnections)
    .set({ secret: JSON.stringify(secret) })
    .where(and(eq(conversionConnections.id, id), eq(conversionConnections.pipelineId, funnelId)))
    .returning({ id: conversionConnections.id })
  return result.length > 0
}

/** The stored credentials as written, null when there are none or no such connection. */
export async function storedSecret(ctx: PhiloTenantContext, funnelId: number, id: number): Promise<{ provider: ConversionProvider; secret: unknown } | null> {
  const { db } = ctx
  const row = await findRow(db, funnelId, id)
  const provider = row === undefined ? undefined : PROVIDERS[row.provider]
  if (row === undefined || provider === undefined || row.secret === null) return null
  return { provider, secret: parseJson<unknown>(row.secret, null, isObject) }
}
