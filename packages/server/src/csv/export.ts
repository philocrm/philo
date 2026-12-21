import { fieldsOf, type FieldDefinition } from '../fields/service.ts'
import { listFunnels } from '../funnels/service.ts'
import { listLeads, MAX_PAGE_SIZE, type LeadRecord, type ListLeadsFilters } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { writeCsv } from './csv.ts'

// CSV export — DESIGN.md (CSV import and export). The leads a list query
// matches, every column the lead record has, in one file. Open to any user, as
// every read is (ADR-0012); a downloaded file is out of erasure's reach.

/** The most leads one export holds. Past it the caller narrows the query. */
export const MAX_EXPORT_ROWS = 10_000

export type ExportError = 'too_many_leads'

/** Columns every export starts with, in order. Typed fields, `details` and `intake` follow. */
export const EXPORT_COLUMNS = [
  'id',
  'created_at',
  'funnel',
  'stage',
  'name',
  'email',
  'phone',
  'source',
  'stage_entered_at',
  'last_contact_at',
  'last_reply_at',
  'next_step_at',
  'next_step_note',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'referrer_host',
  'landing_path',
] as const

/** A typed value as one cell: a multi-select's choices joined by `; `. */
export function fieldCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(String).join('; ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function json(value: Record<string, unknown>): string {
  return Object.keys(value).length === 0 ? '' : JSON.stringify(value)
}

function row(lead: LeadRecord, funnelNames: Map<number, string>, fieldKeys: string[]): string[] {
  const a = lead.attribution
  return [
    String(lead.id),
    lead.createdAt,
    funnelNames.get(lead.funnelId) ?? '',
    lead.stageName,
    lead.name ?? '',
    lead.email ?? '',
    lead.phone ?? '',
    lead.source ?? '',
    lead.stageEnteredAt,
    lead.lastContactAt ?? '',
    lead.lastReplyAt ?? '',
    lead.nextStep?.at ?? '',
    lead.nextStep?.note ?? '',
    a.utmSource ?? '',
    a.utmMedium ?? '',
    a.utmCampaign ?? '',
    a.utmTerm ?? '',
    a.utmContent ?? '',
    a.referrerHost ?? '',
    a.landingPath ?? '',
    ...fieldKeys.map((key) => fieldCell(lead.fieldValues[key])),
    json(lead.details),
    json(lead.fields),
  ]
}

/**
 * The leads `filters` match, as CSV. Paging is the export's own: `limit` and
 * `offset` in the filters are ignored. Typed fields get a column each, named
 * by key — those of the funnel the query names, or of every funnel.
 */
export async function exportLeadsCsv(
  ctx: PhiloTenantContext,
  filters: ListLeadsFilters,
): Promise<Result<{ csv: string; rows: number }, ExportError>> {
  const funnels = await listFunnels(ctx)
  const funnelNames = new Map(funnels.map((funnel) => [funnel.id, funnel.name]))
  const definitions: FieldDefinition[] = []
  for (const funnel of funnels) {
    if (filters.funnelId === undefined || filters.funnelId === funnel.id) {
      definitions.push(...(await fieldsOf(ctx.db, funnel.id)))
    }
  }
  const fieldKeys = [...new Set(definitions.map((definition) => definition.key))]

  const leads: LeadRecord[] = []
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    const page = await listLeads(ctx, { ...filters, limit: MAX_PAGE_SIZE, offset })
    if (page.total > MAX_EXPORT_ROWS) return err('too_many_leads')
    leads.push(...page.leads)
    if (page.leads.length < MAX_PAGE_SIZE || leads.length >= page.total) break
  }

  const header = [...EXPORT_COLUMNS, ...fieldKeys.map((key) => `field:${key}`), 'details', 'intake']
  return ok({ csv: writeCsv([header, ...leads.map((lead) => row(lead, funnelNames, fieldKeys))]), rows: leads.length })
}
