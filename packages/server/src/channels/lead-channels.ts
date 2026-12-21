import type { ChannelCapabilities, ChannelDriver } from '@philo/contracts'
import type { Db } from '../db/index.ts'
import { ensureReplyToken } from '../inbound/tokens.ts'
import { findLead } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import { identityOfLead } from './identities.ts'
import { readTelegramSettings } from './telegram.ts'

/** A chat channel as the lead page sees it — ADR-0034. */
export interface LeadChannel {
  channel: string
  capabilities: ChannelCapabilities
  /** The lead's identity on it, once they started a chat or a person filed one. */
  address: string | null
  optedOut: boolean
}

/** The chat channels this business has, and where the lead stands on each. Email is not listed. */
export async function leadChannels(
  db: Db,
  leadId: number,
  channels: ReadonlyMap<string, ChannelDriver>,
): Promise<Result<LeadChannel[], 'not_found'>> {
  const lead = await findLead(db, leadId)
  if (lead === undefined) return err('not_found')
  const out: LeadChannel[] = []
  for (const [channel, driver] of [...channels].toSorted(([a], [b]) => a.localeCompare(b))) {
    const identity = await identityOfLead(db, leadId, channel)
    out.push({
      channel,
      capabilities: driver.capabilities,
      address: identity?.address ?? null,
      optedOut: identity?.optedOut ?? false,
    })
  }
  return ok(out)
}

/**
 * The link a lead taps to start a Telegram chat with the business's bot,
 * carrying their reply token — ADR-0034. The token is made here if the lead
 * has none, as the first email would.
 */
export async function telegramStartLink(
  db: Db,
  leadId: number,
): Promise<Result<string, 'not_found' | 'not_configured' | 'spam'>> {
  const lead = await findLead(db, leadId)
  if (lead === undefined) return err('not_found')
  if (lead.isSpam) return err('spam')
  const { botToken, botUsername } = await readTelegramSettings(db)
  if (botToken === '' || botUsername === '') return err('not_configured')
  const token = await ensureReplyToken(db, leadId)
  if (token === undefined) return err('not_found')
  return ok(`https://t.me/${botUsername}?start=${token}`)
}
