import { and, asc, eq } from 'drizzle-orm'
import type { Executor } from '../db/transaction.ts'
import { leadEvents, leadSequenceRuns, sequenceSteps, stageSequences } from '../db/schema.ts'

/*
 * Starting and stopping a lead's run — ADR-0035. Called inside the
 * transaction that moves the lead, so a run never outlives its stage.
 */

export type StopReason =
  | 'stage_changed'
  | 'replied'
  | 'unreachable'
  | 'spam'
  | 'render_failed'
  | 'stopped_by_person'
  | 'sequence_off'

/** Stops the lead's active run, if any, and says so on the timeline. */
export async function stopRunInTx(tx: Executor, leadId: number, reason: StopReason, actor: string, at = new Date()) {
  const stopped = await tx
    .update(leadSequenceRuns)
    .set({ status: 'stopped', stopReason: reason, nextAt: null, endedAt: at })
    .where(and(eq(leadSequenceRuns.leadId, leadId), eq(leadSequenceRuns.status, 'active')))
    .returning({ id: leadSequenceRuns.id, stageId: leadSequenceRuns.stageId })
  for (const run of stopped) {
    await tx.insert(leadEvents).values({
      leadId,
      type: 'sequence_stopped',
      payload: JSON.stringify({ runId: run.id, stageId: run.stageId, reason }),
      actor,
      createdAt: at,
    })
  }
  return stopped.length > 0
}

/**
 * The lead just entered `stageId`: any run elsewhere stops, and the stage's
 * sequence starts if it is on and has steps.
 */
export async function enterStageInTx(tx: Executor, leadId: number, stageId: number, at = new Date()): Promise<void> {
  await stopRunInTx(tx, leadId, 'stage_changed', 'system', at)
  const [sequence] = await tx
    .select({ enabled: stageSequences.enabled })
    .from(stageSequences)
    .where(eq(stageSequences.stageId, stageId))
    .limit(1)
  if (sequence === undefined || !sequence.enabled) return
  const [first] = await tx
    .select({ delayMinutes: sequenceSteps.delayMinutes })
    .from(sequenceSteps)
    .where(eq(sequenceSteps.stageId, stageId))
    .orderBy(asc(sequenceSteps.position))
    .limit(1)
  if (first === undefined) return
  const [run] = await tx
    .insert(leadSequenceRuns)
    .values({
      leadId,
      stageId,
      nextStep: 0,
      nextAt: new Date(at.getTime() + first.delayMinutes * 60_000),
      status: 'active',
      startedAt: at,
    })
    .returning({ id: leadSequenceRuns.id })
  await tx.insert(leadEvents).values({
    leadId,
    type: 'sequence_started',
    payload: JSON.stringify({ runId: run!.id, stageId }),
    actor: 'system',
    createdAt: at,
  })
}
