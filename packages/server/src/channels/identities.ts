import { and, eq, isNull } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { perTenant } from '../db/dialect.ts'
import type { Executor } from '../db/transaction.ts'
import { leadChannelIdentities } from '../db/schema.ts'

/*
 * Who a lead is on a chat channel — ADR-0034. Written only when a reply token
 * matched or a person filed the chat; never on a guess.
 */

const MAX_ADDRESS = 320

export function cleanAddress(raw: string): string | undefined {
  const address = raw.trim()
  return address === '' || address.length > MAX_ADDRESS ? undefined : address
}

/** Points the channel address at the lead; a later token or filing moves it. Keeps any opt-out. */
export async function linkIdentity(db: Executor, leadId: number, channel: string, address: string): Promise<void> {
  const clean = cleanAddress(address)
  if (clean === undefined) return
  await db
    .insert(leadChannelIdentities)
    .values({ leadId, channel, address: clean, createdAt: new Date() })
    .onConflictDoUpdate({
      target: perTenant<SQLiteColumn>(
        leadChannelIdentities,
        leadChannelIdentities.channel,
        leadChannelIdentities.address,
      ),
      set: { leadId },
    })
}

export interface ChannelIdentity {
  leadId: number
  address: string
  optedOut: boolean
}

export async function identityByAddress(
  db: Executor,
  channel: string,
  address: string,
): Promise<ChannelIdentity | undefined> {
  const [row] = await db
    .select({
      leadId: leadChannelIdentities.leadId,
      address: leadChannelIdentities.address,
      optedOutAt: leadChannelIdentities.optedOutAt,
    })
    .from(leadChannelIdentities)
    .where(and(eq(leadChannelIdentities.channel, channel), eq(leadChannelIdentities.address, address)))
    .limit(1)
  return row === undefined ? undefined : { leadId: row.leadId, address: row.address, optedOut: row.optedOutAt !== null }
}

/** The lead's identity on a channel, newest first, if it has one. */
export async function identityOfLead(
  db: Executor,
  leadId: number,
  channel: string,
): Promise<ChannelIdentity | undefined> {
  const rows = await db
    .select({
      leadId: leadChannelIdentities.leadId,
      address: leadChannelIdentities.address,
      optedOutAt: leadChannelIdentities.optedOutAt,
      id: leadChannelIdentities.id,
    })
    .from(leadChannelIdentities)
    .where(and(eq(leadChannelIdentities.leadId, leadId), eq(leadChannelIdentities.channel, channel)))
  const row = rows.toSorted((a, b) => b.id - a.id)[0]
  return row === undefined ? undefined : { leadId: row.leadId, address: row.address, optedOut: row.optedOutAt !== null }
}

/** An opt-out from the channel (`/stop`, STOP, a block). Returns the lead it applied to, if known. */
export async function optOut(db: Executor, channel: string, address: string, at: Date): Promise<number | undefined> {
  const [row] = await db
    .update(leadChannelIdentities)
    .set({ optedOutAt: at })
    .where(
      and(
        eq(leadChannelIdentities.channel, channel),
        eq(leadChannelIdentities.address, address),
        isNull(leadChannelIdentities.optedOutAt),
      ),
    )
    .returning({ leadId: leadChannelIdentities.leadId })
  return row?.leadId
}
