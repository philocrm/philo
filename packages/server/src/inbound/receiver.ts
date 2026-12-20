import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { SMTPServer, type SMTPServerAddress, type SMTPServerDataStream, type SMTPServerSession } from 'smtp-server'
import { count, eq } from 'drizzle-orm'
import { addressBlock, resolveClientAddress } from '../client-key.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { leadMessages } from '../db/schema.ts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import { textOfHtml } from '../messages/service.ts'
import { fileInbound, purgeUnmatched, type FileOutcome, type InboundMail } from './file.ts'
import { setReceiving } from './state.ts'
import { INBOX_LOCAL_PART, isReplyToken, leadIdForToken } from './tokens.ts'

/*
 * Philo's own SMTP receiver — ADR-0020. Receive only: no AUTH, no relay, and
 * the only recipients it accepts are the reply domain's `inbox@` and token
 * addresses that name a lead. Everything else is refused in the SMTP
 * conversation, so nothing is stored for it. A message gets 250 only once it
 * is committed.
 */

/** ADR-0020: SIZE is advertised at 25 MB. */
export const MAX_INBOUND_BYTES = 25 * 1024 * 1024
export const DEFAULT_MAX_CLIENTS = 10
export const DEFAULT_SENDER_HOURLY = 30
/**
 * Most unmatched messages the review queue holds. Above the default hourly
 * allowance, so one connecting address's hour fits; past it, `inbox@` mail is
 * refused with a 4xx until someone assigns or discards some. Mail to a lead's
 * token is never queued, so it is never refused by this.
 */
export const MAX_UNMATCHED_MESSAGES = DEFAULT_SENDER_HOURLY + 10
/** Recipients one message may name; ours are one or two. */
const MAX_RECIPIENTS = 10
const HOUR_MS = 60 * 60 * 1000
const AUTH_TIMEOUT_MS = 15_000

/**
 * The DMARC verdict on a message. `none` is anything inconclusive: no policy,
 * a lookup error, or no answer in time. It is not a failure, so the message is
 * still filed unlabelled, but only `pass` lets it speak for the business.
 */
export type DmarcResult = 'pass' | 'fail' | 'none'

export type DmarcCheck = (
  message: Buffer,
  session: { ip: string; helo: string; sender: string | undefined },
) => Promise<DmarcResult>

/**
 * Whom mail is filed for — ADR-0029: each recipient's domain names its
 * tenant, and the daily purge walks them all. A tenancy provider is one.
 */
export interface InboundTenants extends Tenants {
  resolveByReplyDomain(domain: string): Promise<PhiloTenantContext | undefined>
}

/** The tenant a message in progress was routed to, by its first recipient. */
interface Routed {
  tenant: PhiloTenantContext
  replyDomain: string
}

export interface ReceiverOptions {
  tenants: InboundTenants
  host: string
  port: number
  quota: AttachmentQuota
  /** PEM files; without them smtp-server's own self-signed pair is offered. */
  tlsCert?: string | undefined
  tlsKey?: string | undefined
  /** Connection slots in all; one connecting address may hold at most half of them. */
  maxClients?: number | undefined
  /** SIZE, in bytes; tests shrink it. */
  maxBytes?: number | undefined
  /** Messages per connecting address (an IPv6 /64) per hour. */
  senderHourly?: number | undefined
  /** Replaced in tests, which have no DNS. */
  checkDmarc?: DmarcCheck | undefined
}

/**
 * `lead.message` per message newly stored on a lead, then one `lead.updated`.
 * A duplicate or mail left in the review queue announces nothing. Never throws.
 */
export async function publishFiled(ctx: PhiloTenantContext, outcome: FileOutcome): Promise<void> {
  const { db, feed } = ctx
  if (outcome.status === 'filed' && outcome.leadId !== null) await feed.publishMessages(db, outcome.leadId, [outcome.id])
  else if (outcome.status === 'imported') await feed.publishMessages(db, outcome.leadId, outcome.ids)
}

export interface RunningReceiver {
  server: SMTPServer
  /** The bound port, which differs from the asked one only when that was 0. */
  port: number
  close(): Promise<void>
}

/** A refusal smtp-server turns into an SMTP reply with this code. */
function smtpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { responseCode: code })
}

/** mailauth, bounded: a slow DNS answer must not hold the sender for long. */
const mailauthDmarc: DmarcCheck = async (message, session) => {
  const { authenticate } = await import('mailauth')
  const check = authenticate(message, {
    ip: session.ip,
    helo: session.helo,
    sender: session.sender,
    mta: hostname(),
    disableArc: true,
    disableBimi: true,
  }).then((result): DmarcResult => {
    if (result.dmarc === false) return 'none'
    const verdict = result.dmarc.status.result
    return verdict === 'pass' || verdict === 'fail' ? verdict : 'none'
  })
  // A late answer is dropped: the race settles once, at the bound.
  const timeout = new Promise<DmarcResult>((resolve) => setTimeout(() => resolve('none'), AUTH_TIMEOUT_MS).unref())
  return Promise.race([check, timeout]).catch((): DmarcResult => 'none')
}

function firstAddress(value: AddressObject | AddressObject[] | undefined): string | undefined {
  const objects = value === undefined ? [] : Array.isArray(value) ? value : [value]
  for (const object of objects) {
    for (const entry of object.value) {
      if (entry.address !== undefined && entry.address !== '') return entry.address.toLowerCase()
    }
  }
  return undefined
}

function header(parsed: ParsedMail, name: string): string {
  const value = parsed.headers.get(name)
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.toLowerCase()
  if (typeof value === 'object' && 'value' in value && typeof value.value === 'string') return value.value.toLowerCase()
  return String(value).toLowerCase()
}

/** An auto-reply, a bounce or bulk mail — ADR-0019: filed, never counted as a reply. */
export function isAutomatic(parsed: ParsedMail, from: string): boolean {
  const submitted = header(parsed, 'auto-submitted')
  if (submitted !== '' && submitted !== 'no') return true
  if (['bulk', 'auto_reply', 'list', 'junk'].includes(header(parsed, 'precedence'))) return true
  if (parsed.headers.has('x-autoreply') || parsed.headers.has('x-autorespond')) return true
  if (header(parsed, 'content-type').startsWith('multipart/report')) return true
  return /^(mailer-daemon|postmaster)@/.test(from)
}

function referencesOf(parsed: ParsedMail): string[] {
  const refs = parsed.references
  if (refs === undefined) return []
  return (Array.isArray(refs) ? refs : refs.split(/\s+/)).filter((ref) => ref !== '').slice(-50)
}

/** Parsed mail as the filer takes it. */
export function toInboundMail(parsed: ParsedMail, recipients: string[], replyDomain: string, envelopeFrom: string | undefined): InboundMail {
  const from = firstAddress(parsed.from) ?? envelopeFrom?.toLowerCase() ?? ''
  const text = parsed.text !== undefined && parsed.text.trim() !== '' ? parsed.text : typeof parsed.html === 'string' ? textOfHtml(parsed.html) : ''
  return {
    recipients,
    replyDomain,
    from,
    subject: parsed.subject ?? '',
    text,
    messageId: parsed.messageId,
    inReplyTo: parsed.inReplyTo,
    references: referencesOf(parsed),
    date: parsed.date,
    auto: isAutomatic(parsed, from),
    unverified: false,
    authenticated: false,
    attachments: parsed.attachments.map((file) => ({
      filename: file.filename,
      contentType: file.contentType,
      content: file.content,
    })),
  }
}

const PARSE_OPTIONS = { skipHtmlToText: true, skipTextLinks: true } as const

/**
 * Parses raw mail. mailparser reads a message attached whole
 * (`message/rfc822`) into the outer one's text and attachments, so a
 * forward-as-attachment arrives as one message. Throws when it does not parse.
 */
export async function parseMail(
  raw: Buffer,
  recipients: string[],
  replyDomain: string,
  envelopeFrom: string | undefined,
): Promise<InboundMail> {
  return toInboundMail(await simpleParser(raw, PARSE_OPTIONS), recipients, replyDomain, envelopeFrom)
}

/**
 * The message, up to the size limit. smtp-server keeps streaming past SIZE
 * and only marks the stream, so what is over is read and thrown away: the
 * rest of the DATA must still be consumed before the refusal can be sent.
 */
async function readAll(stream: SMTPServerDataStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    if (!stream.sizeExceeded) chunks.push(chunk as Buffer)
  }
  return stream.sizeExceeded ? Buffer.alloc(0) : Buffer.concat(chunks)
}

/**
 * Who is charged for a session: the connecting address, an IPv6 caller by
 * its /64. Never MAIL FROM or the From header, which the sender writes.
 */
function senderKey(remoteAddress: string): string {
  return addressBlock(resolveClientAddress(remoteAddress, undefined, false))
}

export async function startReceiver(options: ReceiverOptions): Promise<RunningReceiver> {
  const checkDmarc = options.checkDmarc ?? mailauthDmarc
  const senderHourly = options.senderHourly ?? DEFAULT_SENDER_HOURLY
  const maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS
  // One address may hold half the slots, so another can still connect.
  const perAddressClients = Math.max(1, Math.floor(maxClients / 2))
  const sent = new Map<string, number[]>()
  /** Open sessions per connecting address: session id -> address key. */
  const open = new Map<string, string>()
  /** Session id -> the tenant its current message goes to. Cleared at each MAIL FROM. */
  const routed = new Map<string, Routed>()

  /**
   * Sliding hour per connecting address; the map forgets quiet senders. Spent
   * synchronously at MAIL FROM, so two messages in flight from one address
   * cannot both see room that only one has.
   */
  function allowSender(key: string, now = Date.now()): boolean {
    const recent = (sent.get(key) ?? []).filter((at) => now - at < HOUR_MS)
    if (recent.length >= senderHourly) {
      sent.set(key, recent)
      return false
    }
    recent.push(now)
    sent.set(key, recent)
    if (sent.size > 10_000) {
      for (const [address, times] of sent) if (times.every((at) => now - at >= HOUR_MS)) sent.delete(address)
    }
    return true
  }

  async function queueFull(db: PhiloTenantContext['db']): Promise<boolean> {
    const [row] = await db
      .select({ n: count() })
      .from(leadMessages)
      .where(eq(leadMessages.status, 'unmatched'))
    return (row?.n ?? 0) >= MAX_UNMATCHED_MESSAGES
  }

  /**
   * Routes a recipient to the tenant whose reply domain it is on. One message
   * goes to one tenant: a recipient of another tenant's is told to try again,
   * so the sender delivers it in a message of its own.
   */
  async function acceptsRecipient(
    address: string,
    sessionId: string,
  ): Promise<{ kind: 'inbox' | 'lead'; tenant: PhiloTenantContext } | 'other_tenant' | false> {
    const at = address.lastIndexOf('@')
    if (at < 1) return false
    const domain = address.slice(at + 1)
    const tenant = await options.tenants.resolveByReplyDomain(domain)
    if (tenant === undefined) return false
    const current = routed.get(sessionId)
    if (current !== undefined && current.tenant.tenantId !== tenant.tenantId) return 'other_tenant'
    const local = address.slice(0, at)
    const kind =
      local === INBOX_LOCAL_PART ? 'inbox'
      : isReplyToken(local) && (await leadIdForToken(tenant.db, local)) !== undefined ? 'lead'
      : undefined
    if (kind === undefined) return false
    routed.set(sessionId, { tenant, replyDomain: domain })
    return { kind, tenant }
  }

  const tls =
    options.tlsCert !== undefined && options.tlsKey !== undefined
      ? { cert: readFileSync(options.tlsCert), key: readFileSync(options.tlsKey) }
      : {}

  const server = new SMTPServer({
    ...tls,
    secure: false,
    name: hostname(),
    banner: 'Philo receives replies here only',
    authOptional: true,
    disabledCommands: ['AUTH'],
    size: options.maxBytes ?? MAX_INBOUND_BYTES,
    maxClients,
    logger: false,
    // The client's host name is not used for anything, so no DNS round trip per connection.
    disableReverseLookup: true,
    socketTimeout: 60_000,
    closeTimeout: 5_000,
    onConnect(session: SMTPServerSession, callback) {
      const key = senderKey(session.remoteAddress)
      let held = 0
      for (const other of open.values()) if (other === key) held += 1
      if (held >= perAddressClients) {
        callback(smtpError(421, '4.7.0 Too many connections from this address, try again later'))
        return
      }
      open.set(session.id, key)
      callback()
    },
    onClose(session: SMTPServerSession) {
      open.delete(session.id)
      routed.delete(session.id)
    },
    onMailFrom(_address: SMTPServerAddress, session: SMTPServerSession, callback) {
      // A new message: its recipients route it afresh.
      routed.delete(session.id)
      if (!allowSender(senderKey(session.remoteAddress))) {
        callback(smtpError(451, '4.7.1 Too much mail from this sender, try again later'))
        return
      }
      callback()
    },
    async onRcptTo(address: SMTPServerAddress, session: SMTPServerSession, callback) {
      try {
        if (session.envelope.rcptTo.length >= MAX_RECIPIENTS) {
          callback(smtpError(452, '4.5.3 Too many recipients'))
          return
        }
        const accepted = await acceptsRecipient(address.address.toLowerCase(), session.id)
        if (accepted === false) {
          callback(smtpError(550, '5.1.1 No such user here'))
          return
        }
        if (accepted === 'other_tenant') {
          callback(smtpError(452, '4.5.3 One business per message, send this recipient separately'))
          return
        }
        if (accepted.kind === 'inbox' && (await queueFull(accepted.tenant.db))) {
          callback(smtpError(452, '4.2.2 Review queue is full, try again later'))
          return
        }
        callback()
      } catch (error: unknown) {
        console.error('smtp receiver: recipient check failed', error)
        callback(smtpError(451, '4.3.0 Try again later'))
      }
    },
    onData(stream: SMTPServerDataStream, session: SMTPServerSession, callback) {
      void (async () => {
        const message = await readAll(stream)
        if (stream.sizeExceeded) throw smtpError(552, '5.3.4 Message too big')
        const route = routed.get(session.id)
        // smtp-server takes DATA only after an accepted recipient, which routed it.
        if (route === undefined) throw smtpError(503, '5.5.1 No valid recipients')
        const { tenant, replyDomain } = route
        const recipients = session.envelope.rcptTo.map((rcpt) => rcpt.address.toLowerCase())
        const envelopeFrom = session.envelope.mailFrom === false ? undefined : session.envelope.mailFrom.address
        let mail: InboundMail
        try {
          mail = await parseMail(message, recipients, replyDomain, envelopeFrom)
        } catch {
          throw smtpError(550, '5.6.0 Message could not be read')
        }
        const dmarc = await checkDmarc(message, {
          ip: session.remoteAddress,
          helo: session.hostNameAppearsAs,
          sender: envelopeFrom,
        }).catch((): DmarcResult => 'none')
        mail.unverified = dmarc === 'fail'
        mail.authenticated = dmarc === 'pass'
        let outcome: FileOutcome
        try {
          outcome = await fileInbound(tenant, mail, options.quota)
        } catch (error: unknown) {
          console.error('smtp receiver: could not store a message', error)
          throw smtpError(451, '4.3.0 Could not store the message, try again later')
        }
        // After the commit, and outside the 451 path: the message is stored.
        await publishFiled(tenant, outcome)
      })().then(
        () => callback(),
        (error: unknown) => {
          if (error instanceof Error && 'responseCode' in error) callback(error)
          else {
            console.error('smtp receiver: message failed', error)
            callback(smtpError(451, '4.3.0 Try again later'))
          }
        },
      )
    },
  })
  server.on('error', (error) => console.error('smtp receiver:', error.message))

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.server.once('error', onError)
    server.listen(options.port, options.host, () => {
      server.server.off('error', onError)
      resolve()
    })
  })
  setReceiving(true)

  // The review queue's 30 days — ADR-0019, for every tenant. Daily is plenty.
  const stopPurge = startTenantJob(options.tenants, 'smtp receiver: queue purge', purgeUnmatched, 24 * HOUR_MS)

  const address = server.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : options.port
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        stopPurge()
        setReceiving(false)
        server.close(() => resolve())
      }),
  }
}
