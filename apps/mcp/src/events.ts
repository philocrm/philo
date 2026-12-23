import type { McpServer } from '@modelcontextprotocol/server'
import {
  EVENTS_LIST_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  EventsExtension,
  type EventDescriptor,
  type EventResult,
  type SubscribeEventsResult,
} from '@modelcontextprotocol/server/ext/events'
import { ApiError, DEFAULT_QUIET_DAYS, isUnauthorized, QUIET_DAYS, type AgentEventName, type PhiloClient } from '@philo/sdk'
import { z } from 'zod'

/** How often an open stream looks for something new. In-process by default, and it re-checks the credential each time. */
const STREAM_CHECK_MS = 5_000
/** What a polling client is told to wait. */
const POLL_MS = 15_000
const HEARTBEAT_MS = 25_000

const id = (what: string) => z.number().int().positive().describe(what)
const funnelId = id('Only this funnel. Left out: every funnel.').optional()
const includeOwn = z
  .boolean()
  .optional()
  .describe('Also changes made with your own credential. Off by default, so your own work does not wake you.')

const lead = { leadId: id('Read it with get_lead.'), funnelId: id('The funnel the lead is in.') }

interface Definition {
  description: string
  input: z.ZodObject
  payload: z.ZodObject
}

/**
 * The events, as a model reads them when it chooses one — ADR-0043. Payloads
 * are ids, times and flags: an event can wake an agent with nobody watching,
 * so nothing a lead wrote is in it.
 */
export const EVENTS: Record<AgentEventName, Definition> = {
  'lead.created': {
    description: 'A new lead arrived: a form, a booking, a chat, or someone adding one. Spam and spreadsheet imports are left out.',
    input: z.strictObject({ funnelId, includeOwn }),
    payload: z.object({ ...lead, stageId: id('The stage it started in.') }),
  },
  'lead.stage_changed': {
    description: 'A lead moved to another stage, by a person, an agent or a stage rule.',
    input: z.strictObject({
      funnelId: id('Only leads moved into, within or out of this funnel. Left out: every funnel.').optional(),
      stageId: id('Only moves into this stage.').optional(),
      includeOwn,
    }),
    payload: z.object({
      ...lead,
      stageId: id('The stage it is in now.'),
      fromStageId: id('The stage it left.').optional(),
      fromFunnelId: id('The funnel that stage is in.').optional(),
    }),
  },
  'lead.message_received': {
    description: 'A lead wrote back, by email or chat. Read what they said with get_lead_thread.',
    input: z.strictObject({
      funnelId,
      includeAuto: z.boolean().optional().describe('Also auto-replies and bulk mail. Off by default.'),
    }),
    payload: z.object({ ...lead, messageId: id('The message, in get_lead_thread.'), auto: z.boolean() }),
  },
  'lead.booked': {
    description: 'A lead booked a meeting from a booking page.',
    input: z.strictObject({ funnelId }),
    payload: z.object({ ...lead, bookingId: id('The booking, in list_lead_bookings.'), startsAt: z.string() }),
  },
  'lead.follow_up_due': {
    description:
      "A lead's next step came due. One with a time comes due then; one with only a day comes due at the hour the daily digest goes out.",
    input: z.strictObject({ funnelId }),
    payload: z.object({ ...lead, dueAt: z.string().describe("On the business's own clock, with no offset.") }),
  },
  'lead.went_quiet': {
    description:
      'Nothing has happened with an open lead for some days: no contact logged, no reply, no stage change. Sent once per silence.',
    input: z.strictObject({
      funnelId,
      days: z
        .union(QUIET_DAYS.map((days) => z.literal(days)))
        .optional()
        .describe(`How many days of silence. Defaults to ${DEFAULT_QUIET_DAYS}.`),
    }),
    payload: z.object({ ...lead, days: z.number().int() }),
  },
}

const NAMES = Object.keys(EVENTS) as AgentEventName[]

/** A cursor is the API's log position as text. One that is not a number was never ours. */
function position(cursor: string | null | undefined): number | undefined {
  if (cursor === null || cursor === undefined) return undefined
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw new EventsError('invalidParams', 'Unknown cursor')
  return Number(cursor)
}

/** The API's refusal in the extension's vocabulary. Anything unexpected stays an internal error. */
function toEventsError(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error
  switch (error.code) {
    case 'unknown_event':
      return new EventsError('notFound', 'Unknown event', { kind: 'event' })
    case 'invalid_arguments':
      return new EventsError('invalidParams', 'These arguments are not ones this event takes')
    case 'invalid_url':
      return new EventsError('invalidParams', 'delivery.url must be an https URL with no credentials or fragment')
    case 'invalid_secret':
      return new EventsError('invalidParams', 'delivery.secret must be whsec_ and the base64 of 24 to 64 bytes')
    case 'invalid_request':
      return new EventsError('invalidParams', 'Invalid parameters')
    case 'too_many_subscriptions':
      return new EventsError('resourceExhausted', 'Too many subscriptions; end one first', { limit: 'subscriptions' })
    case 'callback_failed':
      return new EventsError('callbackEndpointError', 'The callback URL did not pass verification', { reason: error.extra['reason'] })
    default:
      return error.status === 401 || error.status === 403 ? new EventsError('forbidden', 'Access ended') : error
  }
}

async function asEvents<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw toEventsError(error)
  }
}

const TARGET = { name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }
const MODE = z.literal('webhook').optional()
const SUBSCRIBE = z.looseObject({
  ...TARGET,
  delivery: z.looseObject({ mode: MODE, url: z.string(), secret: z.string() }),
  cursor: z.string().nullish(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  ttlMs: z.number().int().nonnegative().nullish(),
})
const UNSUBSCRIBE = z.looseObject({ ...TARGET, delivery: z.looseObject({ mode: MODE, url: z.string() }) })
const LIST = z.looseObject({ cursor: z.string().optional() })

/**
 * MCP Events for one caller — ADR-0043. Polling and streaming are the SDK's
 * extension reading the API's log with the caller's own token, so a server
 * built per request needs no memory of its subscribers. Webhooks outlive the
 * request, so the API keeps and delivers those; this translates.
 *
 * `onCredentialEnded` is called when the API stops accepting the token during a
 * stream: an expired one is told apart from a revoked one only by the client
 * reconnecting, so the stream closes rather than reporting access as gone.
 */
export function createEvents(philo: PhiloClient, onCredentialEnded: () => void = () => {}): EventsExtension {
  const events = new EventsExtension({
    checkIntervalMs: STREAM_CHECK_MS,
    defaultNextPollMs: POLL_MS,
    heartbeatMs: HEARTBEAT_MS,
    onerror: (error) => console.error('philo-mcp: events:', error),
  })
  for (const name of NAMES) {
    const { description, input, payload } = EVENTS[name]
    events.registerEvent(name, {
      description,
      inputSchema: input,
      payloadSchema: payload,
      check: async (ctx, args, cursor): Promise<EventResult> => {
        const after = position(cursor)
        try {
          const page = await philo.agentEvents.read({ name, arguments: args, after, limit: ctx.maxEvents }, ctx.signal)
          return {
            events: page.events.map((event) => ({ eventId: event.eventId, timestamp: event.occurredAt, data: event.data })),
            cursor: String(page.cursor),
            truncated: page.truncated,
            hasMore: page.hasMore,
          }
        } catch (error) {
          if (ctx.mode === 'push' && isUnauthorized(error)) onCredentialEnded()
          throw ctx.mode === 'push' && isUnauthorized(error) ? error : toEventsError(error)
        }
      },
    })
  }
  return events
}

/**
 * Adds webhooks to a server `createEvents` is on, for both protocol revisions.
 * ChatGPT subscribes on either, and looks for `events` among the plain
 * capabilities, where the draft had it. A 2025-era client gets webhooks only:
 * polling and streaming are defined on 2026-07-28.
 */
export function serveWebhookEvents(server: McpServer, philo: PhiloClient, revision: 'legacy' | 'modern'): void {
  const delivery: EventDescriptor['delivery'] = revision === 'modern' ? ['poll', 'push', 'webhook'] : ['webhook']
  server.server.setRequestHandler(EVENTS_LIST_METHOD, { params: LIST }, () => ({
    events: NAMES.map((name) => ({
      name,
      description: EVENTS[name].description,
      delivery,
      inputSchema: z.toJSONSchema(EVENTS[name].input),
      payloadSchema: z.toJSONSchema(EVENTS[name].payload),
    })),
  }))
  server.server.setRequestHandler(EVENTS_SUBSCRIBE_METHOD, { params: SUBSCRIBE }, (params) =>
    asEvents(async () => {
      const grant = await philo.agentEvents.subscribe({
        name: params.name,
        arguments: params.arguments,
        url: params.delivery.url,
        secret: params.delivery.secret,
        cursor: position(params.cursor),
        maxAgeMs: params.maxAgeMs,
        ttlMs: params.ttlMs,
      })
      const { deliveryStatus: status } = grant
      return {
        id: grant.id,
        refreshBefore: grant.refreshBefore,
        cursor: String(grant.cursor),
        truncated: grant.truncated,
        // The extension leaves out what there is nothing to say about.
        ...(status && {
          deliveryStatus: {
            active: status.active,
            ...(status.lastDeliveryAt !== null && { lastDeliveryAt: status.lastDeliveryAt }),
            ...(status.lastError !== null && { lastError: status.lastError }),
            ...(status.failedSince !== null && { failedSince: status.failedSince }),
          },
        }),
      } satisfies Omit<SubscribeEventsResult, 'resultType'>
    }),
  )
  server.server.setRequestHandler(EVENTS_UNSUBSCRIBE_METHOD, { params: UNSUBSCRIBE }, (params) =>
    asEvents(async () => {
      await philo.agentEvents.unsubscribe({ name: params.name, arguments: params.arguments, url: params.delivery.url })
      return {}
    }),
  )
}
