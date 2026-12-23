/*
 * The events an agent can subscribe to over MCP, and the arguments each takes
 * — ADR-0042. An event carries ids, times and flags, never a word a lead
 * wrote: it wakes an agent that may act unattended, so it must not be able to
 * carry instructions, and the agent reads the lead under its own credential.
 */

import { err, ok, type Result } from '../result.ts'

export const AGENT_EVENT_NAMES = [
  'lead.created',
  'lead.stage_changed',
  'lead.message_received',
  'lead.booked',
  'lead.follow_up_due',
  'lead.went_quiet',
] as const
export type AgentEventName = (typeof AGENT_EVENT_NAMES)[number]

/**
 * How long a silence `lead.went_quiet` can report, in days. A fixed few,
 * because one row is written per lead and step: any number would mean a row
 * per lead per day.
 */
export const QUIET_DAYS = [3, 7, 14, 30] as const
export const DEFAULT_QUIET_DAYS = 7

/** The arguments as they apply, with every default filled in. */
export interface AgentEventFilter {
  funnelId?: number | undefined
  /** `lead.stage_changed`: the stage entered. */
  stageId?: number | undefined
  /** `lead.message_received`: auto-replies and bulk mail too. */
  includeAuto: boolean
  /** `lead.went_quiet`. */
  days: number
  /** Changes made with the subscriber's own credential too. */
  includeOwn: boolean
}

const ARGUMENTS: Record<AgentEventName, readonly string[]> = {
  'lead.created': ['funnelId', 'includeOwn'],
  'lead.stage_changed': ['funnelId', 'stageId', 'includeOwn'],
  'lead.message_received': ['funnelId', 'includeAuto'],
  'lead.booked': ['funnelId'],
  'lead.follow_up_due': ['funnelId'],
  'lead.went_quiet': ['funnelId', 'days'],
}

export function isAgentEventName(value: unknown): value is AgentEventName {
  return (AGENT_EVENT_NAMES as readonly unknown[]).includes(value)
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** Refuses an argument the event does not take, so a misspelt filter is not a wider one. */
export function parseAgentEventArguments(name: AgentEventName, raw: unknown): Result<AgentEventFilter, 'invalid_arguments'> {
  const input = raw ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) return err('invalid_arguments')
  const args = new Map(Object.entries(input))
  for (const key of args.keys()) if (!ARGUMENTS[name].includes(key)) return err('invalid_arguments')
  const funnelId = args.get('funnelId')
  const stageId = args.get('stageId')
  const includeAuto = args.get('includeAuto') ?? false
  const includeOwn = args.get('includeOwn') ?? false
  const days = args.get('days') ?? DEFAULT_QUIET_DAYS
  if (funnelId !== undefined && !isId(funnelId)) return err('invalid_arguments')
  if (stageId !== undefined && !isId(stageId)) return err('invalid_arguments')
  if (typeof includeAuto !== 'boolean' || typeof includeOwn !== 'boolean') return err('invalid_arguments')
  if (!(QUIET_DAYS as readonly unknown[]).includes(days)) return err('invalid_arguments')
  return ok({ funnelId, stageId, includeAuto, includeOwn, days: days as number })
}
