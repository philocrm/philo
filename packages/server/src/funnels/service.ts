import { randomBytes } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import type { Db } from '../db/index.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { intakeForms, leads, pipelines, stages } from '../db/schema.ts'
import { insertFunnelDefaults } from '../db/seed.ts'
import { MAX_NAME_LENGTH, normalizeEmailAddress } from '../email/settings.ts'
import { err, ok, type Result } from '../result.ts'

export const MAX_FUNNEL_NAME_LENGTH = 80
/** Far more intake flows than one business runs; a ceiling so the selector stays a list. */
export const MAX_FUNNELS = 20
export const MAX_NOTIFY_RECIPIENTS = 20

export type FunnelError =
  | 'not_found'
  | 'invalid_name'
  | 'invalid_from_name'
  | 'invalid_from_address'
  | 'invalid_reply_to'
  | 'invalid_notify_recipients'
  | 'invalid_approval'
  | 'too_many_funnels'
  | 'funnel_not_empty'
  | 'last_funnel'

export interface FunnelFormRecord {
  id: number
  name: string
  formKey: string
  /** Philo serves a page for it at /f/{formKey} — ADR-0032. */
  hasPage: boolean
}

/**
 * A funnel and its scoped settings — ADR-0009. Each setting is an override:
 * empty inherits the instance-wide value.
 */
export interface FunnelRecord {
  id: number
  name: string
  /** The lowest-numbered funnel: what every route that names none acts on. */
  isDefault: boolean
  fromName: string
  /** Empty inherits `email.from_address`. */
  fromAddress: string
  replyTo: string
  notifyRecipients: string[]
  /** Approve before send — ADR-0019. */
  approval: FunnelApproval
  /** Every lead in the funnel, spam included — so 0 means the same as deletable. */
  leadCount: number
  /**
   * The part of `leadCount` held in the spam quarantine. The lead list and the
   * board leave those out, so what they show is `leadCount - spamCount`.
   */
  spamCount: number
  forms: FunnelFormRecord[]
  createdAt: string
}

export const FUNNEL_APPROVALS = ['off', 'agents', 'everyone'] as const
export type FunnelApproval = (typeof FUNNEL_APPROVALS)[number]

/** What the send path needs from a lead's funnel. */
export interface FunnelEmailSettings {
  id: number
  name: string
  fromName: string
  /** Empty inherits `email.from_address`. */
  fromAddress: string
  replyTo: string
  notifyRecipients: string[]
  approval: FunnelApproval
}

export async function defaultFunnelId(db: Db): Promise<number | undefined> {
  const [row] = await db.select({ id: pipelines.id }).from(pipelines).orderBy(asc(pipelines.id)).limit(1)
  return row?.id
}

/**
 * The funnel a request means: the one it named, or the default when it named
 * none. Undefined when the named one does not exist — never the default in its
 * place, since acting on a funnel the caller did not ask for is the worse error.
 */
export async function resolveFunnelId(db: Db, requested: number | undefined): Promise<number | undefined> {
  if (requested === undefined) return await defaultFunnelId(db)
  const [row] = await db.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, requested)).limit(1)
  return row?.id
}

export async function funnelExists(db: Db, id: number): Promise<boolean> {
  return (await resolveFunnelId(db, id)) !== undefined
}

/** Parses a `?funnel=` value. `undefined` for absent; `null` for present but not an id. */
export function parseFunnelParam(raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** A malformed stored value reads as no override, so the send path never breaks on it. */
function parseRecipients(raw: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((address): address is string => typeof address === 'string')
}

const FUNNEL_COLUMNS = {
  id: pipelines.id,
  name: pipelines.name,
  fromName: pipelines.fromName,
  fromAddress: pipelines.fromAddress,
  replyTo: pipelines.replyTo,
  notifyRecipients: pipelines.notifyRecipients,
  approval: pipelines.approval,
  createdAt: pipelines.createdAt,
} as const

export async function readFunnelEmailSettings(db: Db, id: number): Promise<FunnelEmailSettings | undefined> {
  const [row] = await db.select(FUNNEL_COLUMNS).from(pipelines).where(eq(pipelines.id, id)).limit(1)
  if (row === undefined) return undefined
  return {
    id: row.id,
    name: row.name,
    fromName: row.fromName,
    fromAddress: row.fromAddress,
    replyTo: row.replyTo,
    notifyRecipients: parseRecipients(row.notifyRecipients),
    approval: row.approval,
  }
}

/** The funnel a lead is in: its current stage's. */
export async function funnelOfLead(db: Db, leadId: number): Promise<number | undefined> {
  const [row] = await db
    .select({ id: stages.pipelineId })
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .where(eq(leads.id, leadId))
    .limit(1)
  return row?.id
}

export async function listFunnels(ctx: PhiloTenantContext): Promise<FunnelRecord[]> {
  const { db } = ctx
  const rows = await db.select(FUNNEL_COLUMNS).from(pipelines).orderBy(asc(pipelines.id))
  const counts = new Map(
    (
      await db.select({
        pipelineId: stages.pipelineId,
        count: asNumber(sql<number>`count(${leads.id})`),
        spam: asNumber(sql<number>`coalesce(sum(CASE WHEN ${eq(leads.isSpam, true)} THEN 1 ELSE 0 END), 0)`),
      })
      .from(leads)
      .innerJoin(stages, eq(stages.id, leads.currentStageId))
      .groupBy(stages.pipelineId)
    ).map((row) => [row.pipelineId, row]),
  )
  const forms = await db
    .select({
      id: intakeForms.id,
      definition: intakeForms.definition,
      name: intakeForms.name,
      formKey: intakeForms.formKey,
      pipelineId: intakeForms.pipelineId,
    })
    .from(intakeForms)
    .orderBy(asc(intakeForms.id))
  const defaultId = rows[0]?.id

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    isDefault: row.id === defaultId,
    fromName: row.fromName,
    fromAddress: row.fromAddress,
    replyTo: row.replyTo,
    notifyRecipients: parseRecipients(row.notifyRecipients),
    approval: row.approval,
    leadCount: counts.get(row.id)?.count ?? 0,
    spamCount: counts.get(row.id)?.spam ?? 0,
    forms: forms
      .filter((form) => (form.pipelineId ?? defaultId) === row.id)
      .map(({ id, name, formKey, definition }) => ({ id, name, formKey, hasPage: definition !== null })),
    createdAt: row.createdAt.toISOString(),
  }))
}

export async function getFunnel(ctx: PhiloTenantContext, id: number): Promise<FunnelRecord | undefined> {
  return (await listFunnels(ctx)).find((funnel) => funnel.id === id)
}

function funnelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  if (name.length === 0 || name.length > MAX_FUNNEL_NAME_LENGTH) return undefined
  return name
}

/** Same intake-form key shape as migration 0002: 24 random bytes, hex. */
function newFormKey(): string {
  return randomBytes(24).toString('hex')
}

/**
 * Born usable: the default stages, both templates, and an intake form to post
 * to — in one transaction, so no funnel ever exists without a first stage.
 */
export async function createFunnel(
  ctx: PhiloTenantContext,
  input: { name?: unknown },
): Promise<Result<FunnelRecord, FunnelError>> {
  const name = funnelName(input.name)
  if (name === undefined) return err('invalid_name')

  const created = await transaction(ctx, async (tx) => {
    const count = (await tx.select({ id: pipelines.id }).from(pipelines)).length
    if (count >= MAX_FUNNELS) return undefined
    const [pipeline] = await tx.insert(pipelines).values({ name }).returning({ id: pipelines.id })
    if (pipeline === undefined) throw new Error('funnel insert returned no row')
    await insertFunnelDefaults(tx, pipeline.id)
    await tx.insert(intakeForms).values({ name, formKey: newFormKey(), allowedOrigins: '["*"]', pipelineId: pipeline.id })
    return pipeline.id
  })
  if (created === undefined) return err('too_many_funnels')

  const record = await getFunnel(ctx, created)
  return record === undefined ? err('not_found') : ok(record)
}

function optionalText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return value.length > max ? undefined : value
}

/** Empty clears the override; anything else has to look like an address. */
function optionalAddress(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  return raw.trim() === '' ? '' : normalizeEmailAddress(raw)
}

function recipients(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_NOTIFY_RECIPIENTS) return undefined
  const addresses: string[] = []
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'string') return undefined
    const address = normalizeEmailAddress(entry)
    if (address === undefined) return undefined
    if (!addresses.includes(address)) addresses.push(address)
  }
  return addresses
}

/** Patch semantics: a key left out keeps its stored value; `""` or `[]` clears an override. */
export async function updateFunnel(
  ctx: PhiloTenantContext,
  id: number,
  patch: Record<string, unknown>,
): Promise<Result<FunnelRecord, FunnelError>> {
  const set: Partial<typeof pipelines.$inferInsert> = {}

  if ('name' in patch) {
    const name = funnelName(patch['name'])
    if (name === undefined) return err('invalid_name')
    set.name = name
  }
  if ('fromName' in patch) {
    const fromName = optionalText(patch['fromName'], MAX_NAME_LENGTH)
    if (fromName === undefined) return err('invalid_from_name')
    set.fromName = fromName
  }
  if ('fromAddress' in patch) {
    const fromAddress = optionalAddress(patch['fromAddress'])
    if (fromAddress === undefined) return err('invalid_from_address')
    set.fromAddress = fromAddress
  }
  if ('replyTo' in patch) {
    const replyTo = optionalAddress(patch['replyTo'])
    if (replyTo === undefined) return err('invalid_reply_to')
    set.replyTo = replyTo
  }
  if ('notifyRecipients' in patch) {
    const addresses = recipients(patch['notifyRecipients'])
    if (addresses === undefined) return err('invalid_notify_recipients')
    set.notifyRecipients = JSON.stringify(addresses)
  }
  if ('approval' in patch) {
    const approval = patch['approval']
    if (typeof approval !== 'string' || !(FUNNEL_APPROVALS as readonly string[]).includes(approval)) {
      return err('invalid_approval')
    }
    set.approval = approval as FunnelApproval
  }

  if (await resolveFunnelId(ctx.db, id) === undefined) return err('not_found')
  if (Object.keys(set).length > 0) await ctx.db.update(pipelines).set(set).where(eq(pipelines.id, id))

  const record = await getFunnel(ctx, id)
  return record === undefined ? err('not_found') : ok(record)
}

/**
 * Delete-if-empty, and never the last one: intake and every unscoped route need
 * a default funnel to land in. Its stages, templates and forms cascade with it,
 * so its form keys stop answering.
 */
export async function deleteFunnel(ctx: PhiloTenantContext, id: number): Promise<Result<FunnelRecord[], FunnelError>> {
  const outcome = await transaction(ctx, async (tx) => {
    const all = await tx.select({ id: pipelines.id }).from(pipelines)
    if (!all.some((row) => row.id === id)) return 'not_found' as const
    if (all.length <= 1) return 'last_funnel' as const

    const [occupant] = await tx
      .select({ id: leads.id })
      .from(leads)
      .innerJoin(stages, eq(stages.id, leads.currentStageId))
      .where(eq(stages.pipelineId, id))
      .limit(1)
    if (occupant !== undefined) return 'funnel_not_empty' as const

    // Forms written before ADR-0009 carry no funnel and mean the default; if
    // this is the default, they are this funnel's, and cascade with it too.
    if (await defaultFunnelId(tx) === id) {
      await tx.delete(intakeForms).where(sql`${intakeForms.pipelineId} IS NULL`)
    }
    await tx.delete(pipelines).where(eq(pipelines.id, id))
    return 'deleted' as const
  })

  if (outcome !== 'deleted') return err(outcome)
  return ok(await listFunnels(ctx))
}
