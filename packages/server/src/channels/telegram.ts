import type { ChannelDriver, ChannelInbound, ChannelSink } from '@philo/contracts'
import { inArray } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { perTenant } from '../db/dialect.ts'
import { settings } from '../db/schema.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * The Telegram driver — ADR-0034, roadmap 13.2. The open Bot API: a bot token
 * from @BotFather, long polling with getUpdates so it works on a box with no
 * public URL. A bot cannot open a chat, so a lead starts one from a link that
 * carries their reply token; /stop opts them out.
 */

export const TELEGRAM_API = 'https://api.telegram.org'
const POLL_SECONDS = 25
const RETRY_MS = 5_000
const SEND_TIMEOUT_MS = 15_000
/** Telegram's limit for one text message. */
export const MAX_TELEGRAM_TEXT = 4096

const KEYS = { token: 'telegram.bot_token', username: 'telegram.bot_username' } as const

export interface TelegramSettings {
  botToken: string
  botUsername: string
}

export async function readTelegramSettings(db: Db): Promise<TelegramSettings> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, Object.values(KEYS)))
  const value = (key: string) => rows.find((row) => row.key === key)?.value ?? ''
  return { botToken: value(KEYS.token), botUsername: value(KEYS.username) }
}

export async function writeTelegramSettings(ctx: PhiloTenantContext, config: TelegramSettings): Promise<void> {
  await transaction(ctx, async (tx) => {
    for (const [key, value] of [
      [KEYS.token, config.botToken],
      [KEYS.username, config.botUsername],
    ] as const) {
      await tx
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value, updatedAt: new Date() } })
    }
  })
}

/** A token's shape as @BotFather issues it: the bot id, a colon, 35 or so URL-safe characters. */
export function isBotToken(value: string): boolean {
  return /^\d{3,20}:[\w-]{30,64}$/.test(value)
}

interface ApiAnswer {
  ok: boolean
  result?: unknown
  error_code?: number
  description?: string
}

async function call(
  fetchImpl: typeof fetch,
  token: string,
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; answer: ApiAnswer | undefined }> {
  const res = await fetchImpl(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  })
  let answer: ApiAnswer | undefined
  try {
    answer = (await res.json()) as ApiAnswer
  } catch {
    answer = undefined
  }
  return { status: res.status, answer }
}

/** The bot's username, which checks the token too. */
export async function botUsername(token: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const { answer } = await call(fetchImpl, token, 'getMe', {}, AbortSignal.timeout(SEND_TIMEOUT_MS))
    const result = answer?.result as { username?: unknown; is_bot?: unknown } | undefined
    return answer?.ok === true && result?.is_bot === true && typeof result.username === 'string'
      ? result.username
      : undefined
  } catch {
    return undefined
  }
}

interface Update {
  update_id: number
  message?: {
    message_id: number
    date: number
    text?: string
    caption?: string
    photo?: unknown
    document?: unknown
    chat: { id: number; type: string }
  }
  my_chat_member?: { chat: { id: number; type: string }; date: number; new_chat_member?: { status?: string } }
}

/** One update as the core reads it, or nothing for what Philo ignores (groups, edits, service messages). */
export function readUpdate(update: Update): ChannelInbound | undefined {
  const blocked = update.my_chat_member
  if (blocked !== undefined && blocked.chat.type === 'private' && blocked.new_chat_member?.status === 'kicked') {
    return { kind: 'opt_out', from: String(blocked.chat.id), receivedAt: new Date(blocked.date * 1000) }
  }
  const message = update.message
  if (message === undefined || message.chat.type !== 'private') return undefined
  const from = String(message.chat.id)
  const receivedAt = new Date(message.date * 1000)
  const text = (message.text ?? message.caption ?? '').trim()
  if (/^\/stop(@\w+)?$/i.test(text)) return { kind: 'opt_out', from, receivedAt }
  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/i.exec(text)
  const externalId = `${message.chat.id}.${message.message_id}`
  if (start !== null) {
    return { kind: 'message', from, text: '(started the chat)', externalId, receivedAt, token: start[1] }
  }
  const file = message.photo !== undefined || message.document !== undefined
  const body = file ? `${text}${text === '' ? '' : '\n\n'}[sent a file; Philo does not keep Telegram files yet]` : text
  if (body === '') return undefined
  return { kind: 'message', from, text: body, externalId, receivedAt }
}

export interface TelegramDriverOptions {
  fetch?: typeof fetch | undefined
  /** Between failed polls. */
  retryMs?: number | undefined
}

export function telegramDriver(token: string, options: TelegramDriverOptions = {}): ChannelDriver {
  const fetchImpl = options.fetch ?? fetch
  const retryMs = options.retryMs ?? RETRY_MS
  let running: AbortController | undefined

  return {
    id: 'telegram',
    capabilities: {
      subject: false,
      html: false,
      attachments: false,
      firstContact: 'lead_first',
      replyWindowHours: null,
      templates: false,
    },
    async send(message) {
      const text =
        message.text.length > MAX_TELEGRAM_TEXT ? `${message.text.slice(0, MAX_TELEGRAM_TEXT - 1)}…` : message.text
      try {
        const { status, answer } = await call(
          fetchImpl,
          token,
          'sendMessage',
          { chat_id: message.to, text },
          AbortSignal.timeout(SEND_TIMEOUT_MS),
        )
        if (answer?.ok === true) {
          const sent = answer.result as { message_id?: unknown } | undefined
          return {
            ok: true,
            externalId: typeof sent?.message_id === 'number' ? `${message.to}.${sent.message_id}` : null,
          }
        }
        const error = `Telegram answered ${status}: ${answer?.description ?? 'no reason given'}`
        return { ok: false, error, retryable: status === 429 || status >= 500 }
      } catch {
        return { ok: false, error: 'Could not reach Telegram.', retryable: true }
      }
    },
    async start(sink: ChannelSink) {
      running?.abort()
      const controller = new AbortController()
      running = controller
      void poll(controller.signal, sink)
    },
    async stop() {
      running?.abort()
      running = undefined
    },
  }

  async function poll(signal: AbortSignal, sink: ChannelSink): Promise<void> {
    let offset: number | undefined
    while (!signal.aborted) {
      try {
        const { answer } = await call(
          fetchImpl,
          token,
          'getUpdates',
          {
            timeout: POLL_SECONDS,
            allowed_updates: ['message', 'my_chat_member'],
            ...(offset === undefined ? {} : { offset }),
          },
          signal,
        )
        if (answer?.ok !== true || !Array.isArray(answer.result)) throw new Error(answer?.description ?? 'bad answer')
        for (const update of answer.result as Update[]) {
          offset = update.update_id + 1
          const inbound = readUpdate(update)
          if (inbound === undefined) continue
          try {
            await sink.receive(inbound)
          } catch (error: unknown) {
            console.error('telegram: could not file an update', error)
          }
        }
      } catch (error: unknown) {
        if (signal.aborted) return
        console.error('telegram: polling failed', error instanceof Error ? error.message : error)
        await new Promise((resolve) => setTimeout(resolve, retryMs).unref?.())
      }
    }
  }
}
