/*
 * Inbound mail as the receiver and the .eml upload hand it on — ADR-0019,
 * ADR-0020. Its own module so filing and importing can share it.
 */

/** ADR-0019's ceilings for a stored inbound message. */
export const MAX_INBOUND_SUBJECT_LENGTH = 300
export const MAX_INBOUND_BODY_LENGTH = 100_000

/** How long an unassigned message waits in the review queue — ADR-0019. */
export const UNMATCHED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export interface InboundAttachment {
  filename: string | undefined
  contentType: string
  content: Buffer
}

/** What the receiver hands over once a message is parsed. */
export interface InboundMail {
  /** The envelope recipients the receiver accepted, lowercased. */
  recipients: string[]
  /** The reply domain they were accepted for. */
  replyDomain: string
  /** The author: the `From` header's address, else the envelope sender. Lowercased. */
  from: string
  subject: string
  text: string
  messageId: string | undefined
  inReplyTo: string | undefined
  references: string[]
  /** The `Date` header, when it parses. */
  date: Date | undefined
  auto: boolean
  /** Failed DMARC — filed anyway, labelled (ADR-0020). */
  unverified: boolean
  /**
   * Passed DMARC. Only such mail may speak for the business: imported as a
   * staff forward, or attributed to a staff account. A From header naming a
   * staff address is otherwise just a claim.
   */
  authenticated: boolean
  attachments: InboundAttachment[]
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** A sender-supplied Message-ID kept only when it looks like one. */
export function cleanMessageId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const id = raw.trim()
  return id.length > 2 && id.length <= 998 && /^<[^<>\s]+>$/.test(id) ? id : undefined
}

/** The body with a line naming the attachments that were not kept, which always fits: the body gives way. */
export function withDroppedNotice(body: string, dropped: readonly string[]): string {
  const count = dropped.length === 1 ? 'an attachment' : `${dropped.length} attachments`
  const line = clip(`[Philo did not keep ${count} (over the size or storage limit): ${dropped.join(', ')}]`, 2_000)
  return `${clip(body, MAX_INBOUND_BODY_LENGTH - line.length - 2)}\n\n${line}`
}
