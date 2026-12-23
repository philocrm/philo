import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { McpServer } from '@modelcontextprotocol/server'
import type { FieldDefinition, LeadDetail, LeadMessage, PhiloClient } from '@philo/sdk'

/**
 * The screen shown inside a chat — ADR-0044, MCP Apps (SEP-1865). One page
 * draws every card; which one follows from the answer it is given.
 */
export const CARD_URI = 'ui://philo/card.html'
const CARD_MIME_TYPE = 'text/html;profile=mcp-app'
/** Beside `src` and `dist` alike, as the skills are. */
const CARD_FILE = fileURLToPath(new URL('../views/card.html', import.meta.url))

/** Put on a tool whose answer has a card. A client without MCP Apps ignores it and shows the text. */
export const CARD_TOOL = {
  // The flat key is what hosts read before the extension settled.
  _meta: { ui: { resourceUri: CARD_URI }, 'ui/resourceUri': CARD_URI },
}

/** At most this many of a funnel's own fields on a lead's card: a glance, not the record. */
const MAX_ANSWERS = 3

let html: string | undefined

export function registerCard(server: McpServer): void {
  // No outside origins: the page is whole, and the host's default policy then lets it reach nothing.
  const ui = { prefersBorder: true }
  server.registerResource(
    'philo-card',
    CARD_URI,
    { title: 'Philo card', description: 'Shows a lead, an email or a rule preview in the chat.', mimeType: CARD_MIME_TYPE, _meta: { ui } },
    () => ({ contents: [{ uri: CARD_URI, mimeType: CARD_MIME_TYPE, text: (html ??= readFileSync(CARD_FILE, 'utf8')), _meta: { ui } }] }),
  )
}

/**
 * What a card needs that the model does not: links and names. In `_meta`,
 * which a host hands to the page and not to the model.
 */
export function cardExtra(extra: Record<string, unknown>): { _meta: Record<string, unknown> } {
  return { _meta: { 'philo/card': extra } }
}

/** Into the web app; undefined when nobody said where it is. */
export function appLink(appUrl: string | undefined, path: string): string | undefined {
  return appUrl === undefined ? undefined : `${appUrl.replace(/\/$/, '')}${path}`
}

export function emailExtra(message: LeadMessage, appUrl: string | undefined): Record<string, unknown> {
  return { link: message.leadId === null ? undefined : appLink(appUrl, `/leads/${message.leadId}`) }
}

function answerText(field: FieldDefinition, value: unknown): string | undefined {
  const label = (one: unknown) => field.options.find((option) => option.value === one)?.label ?? String(one)
  if (value === undefined || value === null || value === '') return undefined
  if (Array.isArray(value)) return value.map(label).join(', ')
  return typeof value === 'boolean' ? (value ? '✓' : '✗') : label(value)
}

/** A lead as its card shows it. Fields the business keeps from models (ADR-0033) stay out. */
export async function leadCard(philo: PhiloClient, lead: LeadDetail): Promise<Record<string, unknown>> {
  const fields = Object.keys(lead.fieldValues).length === 0 ? [] : await philo.funnels.fields.list(lead.funnelId)
  const answers = fields
    .filter((field) => !field.aiExcluded)
    .flatMap((field) => {
      const value = answerText(field, lead.fieldValues[field.key])
      return value === undefined ? [] : [{ label: field.label, value }]
    })
    .slice(0, MAX_ANSWERS)
  const { id, name, email, phone, source, funnelId, stageId, stageName, nextStep, lastContactAt, lastReplyAt, createdAt } = lead
  return { id, name, email, phone, source, funnelId, stageId, stageName, nextStep, lastContactAt, lastReplyAt, createdAt, answers }
}

/** The rule behind a preview, by the names a person knows. An edit not saved yet is marked, and cannot be turned on. */
export async function ruleExtra(
  philo: PhiloClient,
  funnelId: number,
  ruleId: number,
  edit: { fromStageId?: number | undefined; toStageId?: number | undefined },
  appUrl: string | undefined,
): Promise<Record<string, unknown>> {
  const [rules, stages] = await Promise.all([philo.funnels.rules.list(funnelId), philo.stages.list(undefined, funnelId)])
  const rule = rules.find((one) => one.id === ruleId)
  const nameOf = (stageId: number | undefined) => stages.find((stage) => stage.id === stageId)?.name ?? ''
  return {
    link: appLink(appUrl, '/funnel/rules'),
    edited: Object.values(edit).some((value) => value !== undefined),
    ...(rule && {
      rule: {
        id: rule.id,
        funnelId,
        enabled: rule.enabled,
        fromStage: nameOf(edit.fromStageId ?? rule.fromStageId),
        toStage: nameOf(edit.toStageId ?? rule.toStageId),
      },
    }),
  }
}
