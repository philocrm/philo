import { checklistOf } from '../checklist/service.ts'
import { fieldsOf } from '../fields/service.ts'
import { listFunnels } from '../funnels/service.ts'
import { err, ok, type Result } from '../result.ts'
import { localClock, readTimezone } from '../settings/zone.ts'
import { listStages } from '../stages/service.ts'
import { callModel, type AiDeps, type AiError } from './service.ts'

export const MAX_SEARCH_REQUEST_LENGTH = 300
const MAX_QUERY_LENGTH = 500

/** The ADR-0022 operators, as the model is told them. Kept in step with docs/adr/0022 by hand. */
const SYNTAX = `Search syntax (words are a free-text search; operators filter):
funnel:<name> | funnel:all
stage:<name>              a stage of the funnel in view
form:<name>               the intake form a lead came through
source:<v> medium:<v> campaign:<v>   attribution
after:YYYY-MM-DD before:YYYY-MM-DD   created on/after, on/before
newer:<n>h|d|w older:<n>h|d|w        created within / longer ago than
in-stage:<span> no-contact:<span> no-reply:<span>   timers, span like 48h, 2d, 1w
next:due|overdue|set|none            next step
checklist:pass|flag|pending|none     overall checklist
check.<key>:pass|flag|unknown        one checklist item
f.<key>:<value>  (a,b means any of)  a field equals a value
f.<key>>=<value> f.<key><=<value>    number or date bound
has:f.<key> no:f.<key>               field filled / empty
has:issues                           an intake answer did not fit a field
Quote values with spaces: stage:"Phone screen".`

const SYSTEM = [
  'You turn a request in plain words into one search for a CRM lead list, using only the syntax and names given.',
  'Answer with a JSON object only: {"query": "<search>"}. Use the exact stage, form, field and checklist names given.',
  'If part of the request cannot be expressed, leave it out. If nothing can, answer {"query": ""}.',
].join(' ')

/**
 * A plain-language request compiled to the lead list's search syntax —
 * ADR-0033, roadmap 12.4. The model sees the instance's names (funnels,
 * stages, forms, fields, checklist items) and today's date, never a lead.
 * Answers the query text only: the PWA parses it with the same code a typed
 * search goes through and shows it as chips before anything runs.
 */
export async function compileSearch(
  deps: AiDeps,
  userId: number,
  input: { text?: unknown; funnelId?: unknown },
): Promise<Result<string, AiError | 'invalid_request'> & { detail?: string }> {
  const text = input.text
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_SEARCH_REQUEST_LENGTH) {
    return err('invalid_request')
  }
  const funnels = await listFunnels(deps.tenant)
  const funnelId =
    typeof input.funnelId === 'number' && funnels.some((funnel) => funnel.id === input.funnelId)
      ? input.funnelId
      : funnels.find((funnel) => funnel.isDefault)?.id
  const lines = [`Funnels: ${funnels.map((funnel) => JSON.stringify(funnel.name)).join(', ')}`]
  const inView = funnels.find((funnel) => funnel.id === funnelId)
  if (inView !== undefined) {
    const stages = await listStages(deps.tenant, inView.id)
    const fields = await fieldsOf(deps.tenant.db, inView.id)
    const checklist = await checklistOf(deps.tenant.db, inView.id)
    lines.push(`Funnel in view: ${JSON.stringify(inView.name)}`)
    if (stages.ok) lines.push(`Stages: ${stages.value.map((stage) => JSON.stringify(stage.name)).join(', ')}`)
    lines.push(`Forms: ${inView.forms.map((form) => JSON.stringify(form.name)).join(', ')}`)
    if (fields.length > 0) {
      lines.push(
        `Fields:\n${fields
          .map((field) => {
            const choices = field.options.length > 0 ? `, values ${field.options.map((o) => o.value).join(', ')}` : ''
            return `- f.${field.key} (${field.label}, ${field.type}${choices})`
          })
          .join('\n')}`,
      )
    }
    if (checklist.length > 0) {
      lines.push(`Checklist items:\n${checklist.map((item) => `- check.${item.key} (${item.question})`).join('\n')}`)
    }
  }
  lines.push(`Today: ${localClock(await readTimezone(deps.tenant.db)).today}`)

  const answer = await callModel(deps, {
    feature: 'search',
    userId,
    request: {
      messages: [
        { role: 'system', content: `${SYSTEM}\n\n${SYNTAX}` },
        { role: 'user', content: `${lines.join('\n')}\n\nRequest: ${text.trim()}` },
      ],
      maxTokens: 200,
      json: true,
    },
  })
  if (!answer.ok) return answer
  const query = readQuery(answer.value)
  if (query === undefined) return { ...err('model_failed'), detail: 'The model did not answer with a search.' }
  return ok(query)
}

function readQuery(text: string): string | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = (JSON.parse(text.slice(start, end + 1)) as { query?: unknown } | null)?.query
    if (typeof value !== 'string') return undefined
    return value.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_LENGTH)
  } catch {
    return undefined
  }
}
