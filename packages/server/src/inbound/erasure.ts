import { and, eq, or } from 'drizzle-orm'
import type { Executor } from '../db/transaction.ts'
import { leadMessages } from '../db/schema.ts'

/**
 * Erasure — ADR-0019: a lead asking to be forgotten is not kept in the queue
 * either. Called with the lead's address before its row goes.
 */
export async function deleteUnmatchedFrom(db: Executor, email: string | null): Promise<void> {
  if (email === null || email.trim() === '') return
  await db.delete(leadMessages)
    .where(
      and(
        eq(leadMessages.status, 'unmatched'),
        or(eq(leadMessages.fromAddr, email.trim().toLowerCase()), eq(leadMessages.fromAddr, email.trim())),
      ),
    )
}
