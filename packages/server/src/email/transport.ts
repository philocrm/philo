import { createTransport } from 'nodemailer'
import type { EmailSettings } from './settings.ts'

/**
 * How long a send may spend on a dead SMTP host. Sending is fire-and-forget off
 * the intake hook, so nothing upstream is waiting — but nothing upstream would
 * abandon a hung socket either, and an unreachable host would otherwise hold one
 * open for the OS default of minutes.
 */
export const SMTP_TIMEOUT_MS = 10_000

export interface OutgoingEmail {
  /**
   * One entry per recipient, never a pre-joined header. Nodemailer builds the
   * header from the list, so no value here can widen it into more addresses
   * than there are entries.
   */
  to: string[]
  subject: string
  html: string
  /** Where a reply should land, when it is not the From address. */
  replyTo?: string | undefined
  /** A plain-text part beside the HTML — a composed message's own words (ADR-0019). */
  text?: string | undefined
  /** The Message-ID header, angle brackets included, when Philo records it. */
  messageId?: string | undefined
  /** A calendar invite sent as the message's text/calendar part — ADR-0036. */
  icalEvent?: { method: 'REQUEST' | 'CANCEL'; content: string } | undefined
}

export interface SendResult {
  /**
   * Recipients the server actually took. Not the same as the ones asked for:
   * SMTP answers RCPT per address, and a message with one good recipient and
   * one dead one is delivered to the good one and reported as sent.
   */
  accepted: string[]
}

export type SendEmail = (email: OutgoingEmail) => Promise<SendResult>

/** Substituted in tests; production passes `createSmtpSender`. */
export type EmailSenderFactory = (config: EmailSettings) => SendEmail

/**
 * The name to greet an SMTP server with (EHLO), from the host this instance is
 * reached at. nodemailer's default is the machine's hostname, which in a
 * container is a bare id it swaps for `[127.0.0.1]` — a greeting strict relays
 * refuse outright. Undefined for a host no relay would accept either, such as
 * the `localhost` default, so nodemailer's own fallback stands.
 */
export function smtpGreetingName(publicBaseUrl: string): string | undefined {
  const host = new URL(publicBaseUrl).hostname
  if (host.startsWith('[')) return `[IPv6:${host.slice(1, -1)}]`
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return `[${host}]`
  if (!host.includes('.') || host.endsWith('.localhost')) return undefined
  return host
}

/**
 * A sender bound to the stored SMTP settings, greeting the server as `name`.
 * The connection is opened per send and closed after: this is a handful of
 * messages a day on a single-tenant instance, and a pooled connection would
 * only add a socket to keep alive across the settings edit that invalidates it.
 */
export const createSmtpSender = (name: string | undefined): EmailSenderFactory => (config) => async (email) => {
  const transport = createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    // Without this, nodemailer upgrades only when the greeting advertises
    // STARTTLS and falls back to HELO when EHLO is refused — so anyone on the
    // path can delete the offer and read the credential and the lead's details
    // in cleartext. Required, a missing or failed upgrade ends the send before
    // AUTH or MAIL is written.
    requireTLS: !config.smtpSecure,
    ...(name === undefined ? {} : { name }),
    // An empty username is a relay that takes no credentials — passing `auth`
    // with blank values makes such a server refuse the session outright.
    auth: config.smtpUsername === ''
      ? undefined
      : { user: config.smtpUsername, pass: config.smtpPassword },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  })
  try {
    const info = await transport.sendMail({
      // Structured rather than a formatted string, so a display name holding a
      // comma or a quote is encoded by nodemailer instead of by us.
      from: config.fromName === ''
        ? config.fromAddress
        : { name: config.fromName, address: config.fromAddress },
      to: email.to,
      subject: email.subject,
      html: email.html,
      ...(email.replyTo === undefined || email.replyTo === '' ? {} : { replyTo: email.replyTo }),
      ...(email.text === undefined ? {} : { text: email.text }),
      ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
      ...(email.icalEvent === undefined
        ? {}
        : { icalEvent: { method: email.icalEvent.method, content: email.icalEvent.content, filename: 'invite.ics' } }),
    })
    // nodemailer only rejects when the server refused every recipient, so a
    // partial delivery arrives here as success. Handing back what was actually
    // accepted is what stops the timeline recording a send to an address the
    // server turned away.
    return { accepted: info.accepted.map(addressOf) }
  } finally {
    transport.close()
  }
}

/** Greets with nodemailer's default name. Production boots pass their own. */
export const smtpSender: EmailSenderFactory = createSmtpSender(undefined)

/**
 * nodemailer reports a recipient as either the bare address or an object, and
 * echoes back whatever the envelope carried. Lowercased so the caller can match
 * these against the addresses it asked for — which `normalizeEmailAddress`
 * already lowercased — without the comparison resting on a server's casing.
 */
function addressOf(recipient: string | { address: string }): string {
  return (typeof recipient === 'string' ? recipient : recipient.address).toLowerCase()
}
