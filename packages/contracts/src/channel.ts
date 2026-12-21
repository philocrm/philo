/**
 * A channel driver — ADR-0034. One per channel (email, Telegram, a webhook
 * bridge, and hosted channels such as SMS). The core owns the conversation:
 * the queue, retries, approval, opt-outs and filing. A driver only carries
 * messages and reports what the channel can do.
 */

export interface ChannelCapabilities {
  subject: boolean
  html: boolean
  attachments: boolean
  /** `lead_first`: the business can't open the conversation (a Telegram bot). */
  firstContact: 'any' | 'lead_first'
  /** Free text allowed only this many hours after the lead's last message; null for no window. */
  replyWindowHours: number | null
  /** Sends outside the reply window need an approved template. */
  templates: boolean
}

/** An outgoing message, as the driver sends it. */
export interface ChannelOutbound {
  /** The channel identity to send to: a chat id, a phone number, an address. */
  to: string
  subject: string
  text: string
  html: string | null
  /** The core's id for the message, for the driver's logs and the provider's metadata. */
  messageId: number
}

export type ChannelSendResult =
  | { ok: true; externalId: string | null }
  | { ok: false; error: string; retryable: boolean }

/** What a driver hands the core when something arrives on its channel. */
export type ChannelInbound =
  | {
      kind: 'message'
      /** Who wrote: the channel identity. */
      from: string
      text: string
      externalId: string
      receivedAt: Date
      /** A reply token the lead carried in, for example from a start link. */
      token?: string | undefined
      files?: { filename: string; contentType: string; bytes: Uint8Array }[] | undefined
    }
  | { kind: 'opt_out'; from: string; receivedAt: Date }

export interface ChannelSink {
  receive(inbound: ChannelInbound): Promise<void>
}

export interface ChannelDriver {
  readonly id: string
  readonly capabilities: ChannelCapabilities
  send(message: ChannelOutbound): Promise<ChannelSendResult>
  /** Start taking inbound messages (polling or a webhook); optional for send-only drivers. */
  start?(sink: ChannelSink): Promise<void>
  stop?(): Promise<void>
}
