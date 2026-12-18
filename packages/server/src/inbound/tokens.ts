import { randomBytes } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { leads } from '../db/schema.ts'
import type { EmailSettings } from '../email/settings.ts'
import { isReceiving } from './state.ts'

/** RFC 4648 base32, lowercased: case never matters in what a mail client types back. */
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** 10 characters, 50 bits — ADR-0019. Not the lead id, so it cannot be walked. */
export const REPLY_TOKEN_LENGTH = 10

/** The local part of the review queue's own address — ADR-0020. */
export const INBOX_LOCAL_PART = 'inbox'

export function newReplyToken(): string {
  const bytes = randomBytes(REPLY_TOKEN_LENGTH)
  let token = ''
  for (const byte of bytes) token += ALPHABET[byte & 31]
  return token
}

export function isReplyToken(value: string): boolean {
  return value.length === REPLY_TOKEN_LENGTH && [...value].every((char) => ALPHABET.includes(char))
}

/**
 * The lead's token, made on first use and kept for good. A lost race to set it
 * reads back the winner's, so a lead never has two.
 */
export async function ensureReplyToken(db: Db, leadId: number): Promise<string | undefined> {
  const read = async () =>
    (await db.select({ token: leads.replyToken }).from(leads).where(eq(leads.id, leadId)).limit(1))[0]
  const current = await read()
  if (current === undefined) return undefined
  if (current.token !== null) return current.token
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await db.update(leads)
        .set({ replyToken: newReplyToken() })
        .where(and(eq(leads.id, leadId), isNull(leads.replyToken)))
      return (await read())?.token ?? undefined
    } catch (error: unknown) {
      // A collision on the unique index: 50 bits makes this all but impossible; draw again.
      if (attempt === 4) throw error
    }
  }
  return undefined
}

/** The lead with this token, if any. */
export async function leadIdForToken(db: Db, token: string): Promise<number | undefined> {
  const [row] = await db.select({ id: leads.id }).from(leads).where(eq(leads.replyToken, token)).limit(1)
  return row?.id
}

/** email/service.ts's ackReplyTo, repeated so the two modules do not import each other. */
function ackReplyTo(config: EmailSettings): string {
  return config.replyTo === '' ? config.fromAddress : config.replyTo
}

/**
 * Where a lead's reply should go — ADR-0020: their token address on the reply
 * domain while this instance receives mail, else the funnel's reply-to as
 * before. The From address never changes.
 */
export async function replyToFor(db: Db, leadId: number, config: EmailSettings): Promise<string> {
  if (!isReceiving() || config.replyDomain === '') return ackReplyTo(config)
  const token = await ensureReplyToken(db, leadId)
  return token === undefined ? ackReplyTo(config) : `${token}@${config.replyDomain}`
}
