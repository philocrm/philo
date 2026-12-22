import { and, asc, desc, eq, gt, gte, isNotNull, lte } from 'drizzle-orm'
import type { ChannelDriver } from '@philo/contracts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import type { Tenants } from '../tenancy/jobs.ts'
import { startTenantJob } from '../tenancy/jobs.ts'
import { leadEvents, leadMessages, leadSequenceRuns, sequenceSteps, siteVisits, stageSequences } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import { findLead } from '../leads/service.ts'
import { composeMessage, type MessageError } from '../messages/service.ts'
import { channelsOf } from '../channels/registry.ts'
import { nextBusinessTime, readTimezone } from '../settings/zone.ts'
import { renderStep } from './render.ts'
import { stopRunInTx, type StopReason } from './runs.ts'

/** Due runs are checked every minute — ADR-0035. */
export const SEQUENCE_SWEEP_MS = 60_000
/** A pass takes at most this many runs; the rest wait a minute. */
const BATCH = 100
/** A step waiting for a visit looks again this often — ADR-0037. */
export const VISIT_RECHECK_MS = 5 * 60_000
/** A step that hit an error before anything was queued is tried again after this. */
const RETRY_MS = 5 * 60_000

export interface SequenceDeps {
  tenant: PhiloTenantContext
  channels?: ReadonlyMap<string, ChannelDriver>
  now?: () => Date
}

export function sequenceActor(stageId: number): string {
  return `sequence:${stageId}`
}

async function stop(ctx: PhiloTenantContext, leadId: number, reason: StopReason, at: Date): Promise<void> {
  await transaction(ctx, (tx) => stopRunInTx(tx, leadId, reason, 'system', at))
}

const UNREACHABLE: ReadonlySet<MessageError> = new Set(['no_email', 'not_configured', 'not_on_channel', 'opted_out'])

/** One pass: every due run takes its next step or stops. Returns the runs it looked at. */
export async function runDueSequences(deps: SequenceDeps): Promise<number> {
  const ctx = deps.tenant
  const now = deps.now?.() ?? new Date()
  const due = await ctx.db
    .select()
    .from(leadSequenceRuns)
    .where(
      and(eq(leadSequenceRuns.status, 'active'), isNotNull(leadSequenceRuns.nextAt), lte(leadSequenceRuns.nextAt, now)),
    )
    .orderBy(asc(leadSequenceRuns.nextAt))
    .limit(BATCH)
  let timezone: string | undefined
  for (const run of due) {
    try {
      timezone ??= await readTimezone(ctx.db)
      await step(deps, run, now, timezone)
    } catch (error: unknown) {
      console.error(`sequence run ${run.id}: step failed`, error)
    }
  }
  return due.length
}

async function step(
  deps: SequenceDeps,
  run: typeof leadSequenceRuns.$inferSelect,
  now: Date,
  timezone: string,
): Promise<void> {
  const ctx = deps.tenant
  const lead = await findLead(ctx.db, run.leadId)
  if (lead === undefined) return
  if (lead.isSpam) return stop(ctx, run.leadId, 'spam', now)
  if (lead.stageId !== run.stageId) return stop(ctx, run.leadId, 'stage_changed', now)

  // Anything the lead wrote since the run began ends it, whatever the channel.
  const [reply] = await ctx.db
    .select({ id: leadMessages.id })
    .from(leadMessages)
    .where(
      and(
        eq(leadMessages.leadId, run.leadId),
        eq(leadMessages.direction, 'in'),
        gt(leadMessages.createdAt, run.startedAt),
      ),
    )
    .limit(1)
  if (reply !== undefined) return stop(ctx, run.leadId, 'replied', now)

  const [sequence] = await ctx.db.select().from(stageSequences).where(eq(stageSequences.stageId, run.stageId)).limit(1)
  if (sequence === undefined || !sequence.enabled) return stop(ctx, run.leadId, 'sequence_off', now)

  if (sequence.businessHours) {
    const open = nextBusinessTime(timezone, now)
    if (open.getTime() > now.getTime()) {
      await ctx.db.update(leadSequenceRuns).set({ nextAt: open }).where(eq(leadSequenceRuns.id, run.id))
      return
    }
  }

  const steps = await ctx.db
    .select()
    .from(sequenceSteps)
    .where(eq(sequenceSteps.stageId, run.stageId))
    .orderBy(asc(sequenceSteps.position))
  const current = steps[run.nextStep]
  if (current === undefined) {
    await finish(ctx, run.id, now)
    return
  }

  // A step that waits for the lead to come back to the site holds until a
  // visit starts after the run's last step (or its start) — ADR-0037.
  if (current.waitForVisit && !(await visitedSince(ctx, run, now))) {
    await ctx.db
      .update(leadSequenceRuns)
      .set({ nextAt: new Date(now.getTime() + VISIT_RECHECK_MS) })
      .where(and(eq(leadSequenceRuns.id, run.id), eq(leadSequenceRuns.status, 'active')))
    return
  }

  // Claimed before sending, so a second pass never takes the same step twice.
  const claimed = await ctx.db
    .update(leadSequenceRuns)
    .set({ nextAt: null })
    .where(
      and(
        eq(leadSequenceRuns.id, run.id),
        eq(leadSequenceRuns.status, 'active'),
        eq(leadSequenceRuns.nextStep, run.nextStep),
        isNotNull(leadSequenceRuns.nextAt),
      ),
    )
    .returning({ id: leadSequenceRuns.id })
  if (claimed.length === 0) return

  let sent: Awaited<ReturnType<typeof composeMessage>>
  try {
    const rendered = await renderStep(ctx, lead, current)
    if (!rendered.ok) return await stop(ctx, run.leadId, 'render_failed', now)

    sent = await composeMessage(
      ctx,
      run.leadId,
      {
        channel: current.channel,
        subject: rendered.subject,
        body: rendered.body,
        draft: current.sendMode === 'draft',
      },
      sequenceActor(run.stageId),
      deps.channels ?? channelsOf(ctx),
    )
  } catch (error: unknown) {
    // Nothing was queued: give the claim back, or the run would wait forever.
    await ctx.db
      .update(leadSequenceRuns)
      .set({ nextAt: new Date(now.getTime() + RETRY_MS) })
      .where(and(eq(leadSequenceRuns.id, run.id), eq(leadSequenceRuns.status, 'active')))
    throw error
  }
  if (!sent.ok) {
    const reason: StopReason =
      sent.error === 'spam' ? 'spam' : UNREACHABLE.has(sent.error) ? 'unreachable' : 'render_failed'
    return stop(ctx, run.leadId, reason, now)
  }

  const following = steps[run.nextStep + 1]
  await transaction(ctx, async (tx) => {
    await tx
      .update(leadSequenceRuns)
      .set(
        following === undefined
          ? { nextStep: run.nextStep + 1, status: 'done', endedAt: now }
          : { nextStep: run.nextStep + 1, nextAt: new Date(now.getTime() + following.delayMinutes * 60_000) },
      )
      .where(and(eq(leadSequenceRuns.id, run.id), eq(leadSequenceRuns.status, 'active')))
    await tx.insert(leadEvents).values({
      leadId: run.leadId,
      type: 'sequence_step',
      payload: JSON.stringify({
        runId: run.id,
        stageId: run.stageId,
        step: run.nextStep + 1,
        of: steps.length,
        messageId: sent.value.id,
        draft: sent.value.status === 'draft',
      }),
      actor: sequenceActor(run.stageId),
      createdAt: now,
    })
  })
  await ctx.feed.publishMessages(ctx.db, run.leadId, [sent.value.id])
}

/** Whether the lead started a visit after the run's last step, or its start when none yet. */
async function visitedSince(
  ctx: PhiloTenantContext,
  run: typeof leadSequenceRuns.$inferSelect,
  now: Date,
): Promise<boolean> {
  const [last] = await ctx.db
    .select({ at: leadEvents.createdAt })
    .from(leadEvents)
    .where(
      and(
        eq(leadEvents.leadId, run.leadId),
        eq(leadEvents.type, 'sequence_step'),
        gte(leadEvents.createdAt, run.startedAt),
      ),
    )
    .orderBy(desc(leadEvents.createdAt))
    .limit(1)
  const since = last?.at ?? run.startedAt
  const [visit] = await ctx.db
    .select({ id: siteVisits.id })
    .from(siteVisits)
    .where(and(eq(siteVisits.leadId, run.leadId), gt(siteVisits.startedAt, since), lte(siteVisits.startedAt, now)))
    .limit(1)
  return visit !== undefined
}

async function finish(ctx: PhiloTenantContext, runId: number, now: Date): Promise<void> {
  await ctx.db
    .update(leadSequenceRuns)
    .set({ status: 'done', nextAt: null, endedAt: now })
    .where(eq(leadSequenceRuns.id, runId))
}

export function startSequenceRunner(
  tenants: Tenants,
  depsFor: (ctx: PhiloTenantContext) => SequenceDeps,
  intervalMs = SEQUENCE_SWEEP_MS,
): () => void {
  return startTenantJob(tenants, 'sequences: sweep', (ctx) => runDueSequences(depsFor(ctx)), intervalMs)
}
