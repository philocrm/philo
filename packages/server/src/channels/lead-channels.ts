import type { ChannelCapabilities, ChannelDriver } from '@philo/contracts'
import type { Db } from '../db/index.ts'
import { ensureReplyToken } from '../inbound/tokens.ts'
import { findLead } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import { cleanAddress, identityOfLead, linkIdentity } from './identities.ts'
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
    // The website chat is the visitor's to open: it shows only once the lead chatted — ADR-0038.
    if (channel === 'webchat' && identity === undefined) continue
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

/**
 * A person names the lead's address on a channel the business may open — a
 * phone number on an SMS gateway, say (ADR-0034). Not on a channel the lead
 * must start: there only the lead's own token links them.
 */
export async function setLeadAddress(
  db: Db,
  leadId: number,
  channel: string,
  driver: ChannelDriver | undefined,
  raw: unknown,
): Promise<Result<LeadChannel, 'not_found' | 'not_configured' | 'lead_first' | 'invalid_address'>> {
  const lead = await findLead(db, leadId)
  if (lead === undefined) return err('not_found')
  if (driver === undefined) return err('not_configured')
  if (driver.capabilities.firstContact !== 'any') return err('lead_first')
  const address = typeof raw === 'string' ? cleanAddress(raw) : undefined
  if (address === undefined) return err('invalid_address')
  await linkIdentity(db, leadId, channel, address)
  const identity = await identityOfLead(db, leadId, channel)
  return ok({ channel, capabilities: driver.capabilities, address, optedOut: identity?.optedOut ?? false })
}
