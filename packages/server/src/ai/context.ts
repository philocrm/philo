import { createHash } from 'node:crypto'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { checklistOf } from '../checklist/service.ts'
import type { Db } from '../db/index.ts'
import { leadEvents, leadMessages, pipelines } from '../db/schema.ts'
import { fieldsOf } from '../fields/service.ts'
import { parseJsonObject } from '../json-object.ts'
import type { LeadRecord } from '../leads/service.ts'

/** ADR-0033: what one request may carry about a lead, in characters. */
export const CONTEXT_BUDGET = 24_000
/** One message body or note is cut to this, so a long thread leaves room for the rest. */
const ENTRY_LIMIT = 2_000
/** At most this many timeline entries are read. */
const ENTRY_COUNT = 60

/**
 * Everything the model may see about one lead — ADR-0033 — as plain text, and
 * a hash of it, so a stored answer can tell when the lead has changed. Fields
 * marked "Not sent to AI" are left out, with their values and their intake
 * answers. Never another lead, attachments, or anything about the instance.
 */
export async function leadContext(db: Db, lead: LeadRecord): Promise<{ text: string; hash: string }> {
  const [funnel] = await db.select({ name: pipelines.name }).from(pipelines).where(eq(pipelines.id, lead.funnelId))
  const fields = await fieldsOf(db, lead.funnelId)
  const hidden = new Set(
    fields.filter((field) => field.aiExcluded).flatMap((field) => [field.key, ...field.intakeKeys]),
  )
  const items = await checklistOf(db, lead.funnelId)

  const head: string[] = [
    `Name: ${lead.name ?? '(none)'}`,
    `Funnel: ${funnel?.name ?? ''}`,
    `Stage: ${lead.stageName} (since ${lead.stageEnteredAt.slice(0, 10)})`,
    `Created: ${lead.createdAt.slice(0, 10)}`,
  ]
  if (lead.source !== null) head.push(`Source: ${lead.source}`)
  head.push(`Has email: ${lead.email === null ? 'no' : 'yes'}`, `Has phone: ${lead.phone === null ? 'no' : 'yes'}`)
  if (lead.lastContactAt !== null) head.push(`Last contact: ${lead.lastContactAt.slice(0, 10)}`)
  if (lead.nextStep !== null) head.push(`Next step: ${JSON.stringify(lead.nextStep)}`)

  const fieldLines = fields
    .filter((field) => !field.aiExcluded && lead.fieldValues[field.key] !== undefined)
    .map((field) => `- ${field.label}: ${show(lead.fieldValues[field.key])}`)
  const answerLines = Object.entries(lead.fields)
    .filter(([key]) => !hidden.has(key))
    .map(([key, value]) => `- ${key}: ${cut(show(value), 500)}`)
  const checklistLines = items
    .filter((item) => lead.checklist[item.key] !== undefined)
    .map((item) => {
      const entry = lead.checklist[item.key]!
      return `- ${item.question}: ${entry.result}${entry.answer === null ? '' : ` (${cut(entry.answer, 300)})`}`
    })

  const timeline = await timelineLines(db, lead.id)
  const sections = [
    head.join('\n'),
    fieldLines.length > 0 ? `Fields:\n${fieldLines.join('\n')}` : '',
    answerLines.length > 0 ? `Form answers:\n${answerLines.join('\n')}` : '',
    checklistLines.length > 0 ? `Checklist:\n${checklistLines.join('\n')}` : '',
  ].filter((section) => section !== '')

  let text = sections.join('\n\n')
  const room = CONTEXT_BUDGET - text.length - 20
  const kept: string[] = []
  let used = 0
  for (const line of timeline) {
    if (used + line.length + 1 > room) break
    kept.push(line)
    used += line.length + 1
  }
  if (kept.length > 0) text += `\n\nTimeline, newest first:\n${kept.join('\n')}`
  return { text, hash: createHash('sha256').update(text).digest('hex').slice(0, 32) }
}

async function timelineLines(db: Db, leadId: number): Promise<string[]> {
  const events = await db
    .select({ type: leadEvents.type, payload: leadEvents.payload, createdAt: leadEvents.createdAt })
    .from(leadEvents)
    .where(and(eq(leadEvents.leadId, leadId), inArray(leadEvents.type, ['note_added', 'stage_changed'])))
    .orderBy(desc(leadEvents.createdAt), desc(leadEvents.id))
    .limit(ENTRY_COUNT)
  const messages = await db
    .select({
      direction: leadMessages.direction,
      channel: leadMessages.channel,
      status: leadMessages.status,
      subject: leadMessages.subject,
      bodyText: leadMessages.bodyText,
      createdAt: leadMessages.createdAt,
    })
    .from(leadMessages)
    .where(and(eq(leadMessages.leadId, leadId), inArray(leadMessages.status, ['sent', 'received'])))
    .orderBy(desc(leadMessages.createdAt), desc(leadMessages.id))
    .limit(ENTRY_COUNT)

  const entries: { at: Date; line: string }[] = []
  for (const event of events) {
    const payload = parseJsonObject(event.payload)
    const day = event.createdAt.toISOString().slice(0, 10)
    if (event.type === 'note_added' && typeof payload['note'] === 'string') {
      const kind = typeof payload['contact'] === 'string' ? ` (${payload['contact']})` : ''
      entries.push({ at: event.createdAt, line: `[${day}] Note${kind}: ${cut(payload['note'], ENTRY_LIMIT)}` })
    } else if (event.type === 'stage_changed') {
      const to = (payload['to'] as { name?: unknown } | undefined)?.name
      if (typeof to === 'string') entries.push({ at: event.createdAt, line: `[${day}] Moved to ${to}` })
    }
  }
  for (const message of messages) {
    const day = message.createdAt.toISOString().slice(0, 10)
    const what = message.channel === 'email' ? 'Email' : `Message (${message.channel})`
    const who = `${what} ${message.direction === 'in' ? 'from' : 'to'} the lead`
    const subject = message.subject === '' ? '' : `, "${cut(message.subject, 200)}"`
    entries.push({
      at: message.createdAt,
      line: `[${day}] ${who}${subject}: ${cut(message.bodyText, ENTRY_LIMIT)}`,
    })
  }
  return entries.toSorted((a, b) => b.at.getTime() - a.at.getTime()).map((entry) => entry.line)
}

function show(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ')
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function cut(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}
