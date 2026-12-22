import { fieldsOf, intakeFieldValues, type FieldDefinition } from '../fields/service.ts'
import { resolveFunnelId } from '../funnels/service.ts'
import { createLead, CREATED_VIA_IMPORT, type LeadDetail, checkLeadInput } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'
import { localDayBounds, readTimezone } from '../settings/zone.ts'
import { listStages } from '../stages/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { parseCsv, unguardCell } from './csv.ts'
import { EXPORT_COLUMNS } from './export.ts'

// CSV import — DESIGN.md (CSV import and export). Each row becomes a lead
// through `createLead`, as a lead filed through the API: no email goes out,
// and the timeline says `via: import`. Columns are read the way intake reads a
// form: `name`, `email`, `phone`, then every other column is an intake key,
// which the funnel's typed fields map from as they do for a form. A
// `field:<key>` column fills that typed field directly.

/** The largest file one import takes, in bytes. */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024
/** The most rows one import takes. */
export const MAX_IMPORT_ROWS = 2_000

export type ImportError = 'not_found' | 'invalid_csv' | 'empty_csv' | 'too_many_rows' | 'duplicate_column'

export interface ImportRowError {
  /** The row in the file as a spreadsheet numbers it, blank rows included. */
  row: number
  error: string
  key?: string
}

export interface ImportResult {
  dryRun: boolean
  /** Rows that make (or, in a dry run, would make) a lead. */
  rows: number
  /** Leads made; 0 in a dry run, and 0 when any row has an error. */
  created: number
  errors: ImportRowError[]
  /** Columns read as something other than an intake key: contact, stage, date, typed fields. */
  mappedColumns: string[]
  /** Columns an export writes that an import does not read back (ids, timers, attribution, details). */
  ignoredColumns: string[]
}

/** Read as the lead's own columns, not as intake keys. */
const CONTACT_COLUMNS = new Set(['name', 'email', 'phone', 'source', 'stage', 'created_at'])
/** Written by an export and not read back: the server owns them. */
const IGNORED_COLUMNS = new Set<string>(
  [...EXPORT_COLUMNS, 'details', 'intake'].filter((column) => !CONTACT_COLUMNS.has(column)),
)
const FIELD_PREFIX = 'field:'

interface PlannedRow {
  row: number
  name: string | undefined
  email: string | undefined
  phone: string | undefined
  source: string | undefined
  stageId: number | undefined
  createdAt: Date | undefined
  fields: Record<string, string>
  fieldValues: Record<string, unknown>
}

function parseCreatedAt(raw: string, timezone: string, now: Date): Date | undefined {
  const day = localDayBounds(raw, timezone)
  const at = day?.start ?? (/^\d{4}-\d{2}-\d{2}T/.test(raw) ? new Date(raw) : undefined)
  if (at === undefined || Number.isNaN(at.getTime()) || at.getTime() > now.getTime()) return undefined
  return at
}

/**
 * Reads `csv` into a funnel. Every row is checked first; a file with any row
 * in error makes no lead at all, and says which rows to fix. `dryRun` checks
 * and stops there. `onCreated` hears each lead made, for the change feed.
 */
export async function importLeadsCsv(
  ctx: PhiloTenantContext,
  funnelId: number,
  csv: string,
  actor: string,
  options: { dryRun: boolean; now?: Date; onCreated?: (lead: LeadDetail) => Promise<void> },
): Promise<Result<ImportResult, ImportError>> {
  if ((await resolveFunnelId(ctx.db, funnelId)) === undefined) return err('not_found')
  const parsed = parseCsv(csv)
  if (parsed === 'unterminated_quote') return err('invalid_csv')
  // Numbered before blank rows go, so an error names the row a spreadsheet shows.
  const numbered = parsed.map((cells, index) => ({ cells, row: index + 1 }))
  const [headerRow, ...body] = numbered.filter(({ cells }) => cells.some((cell) => cell.trim().length > 0))
  if (headerRow === undefined) return err('empty_csv')
  if (body.length > MAX_IMPORT_ROWS) return err('too_many_rows')

  const header = headerRow.cells.map((cell) => {
    const name = cell.trim()
    return CONTACT_COLUMNS.has(name.toLowerCase()) ? name.toLowerCase() : name
  })
  if (new Set(header.filter((name) => name.length > 0)).size !== header.filter((name) => name.length > 0).length) {
    return err('duplicate_column')
  }

  const stageResult = await listStages(ctx, funnelId)
  if (!stageResult.ok) return err('not_found')
  const stagesByName = new Map(stageResult.value.map((stage) => [stage.name.trim().toLowerCase(), stage.id]))
  const definitions = await fieldsOf(ctx.db, funnelId)
  // Each typed field read from its own `field:<key>` column, by the same rules
  // intake uses to read an answer into it.
  const direct: FieldDefinition[] = definitions.map((definition) => ({
    ...definition,
    intakeKeys: [`${FIELD_PREFIX}${definition.key}`],
  }))
  const timezone = await readTimezone(ctx.db)
  const now = options.now ?? new Date()

  const errors: ImportRowError[] = []
  const planned: PlannedRow[] = []
  body.forEach(({ cells, row }) => {
    const values = new Map<string, string>()
    header.forEach((name, column) => {
      const value = unguardCell((cells[column] ?? '').trim())
      if (name.length > 0 && value.length > 0) values.set(name, value)
    })
    const fail = (error: string, key?: string) => errors.push(key === undefined ? { row, error } : { row, error, key })

    const email = values.get('email')
    const phone = values.get('phone')
    if (email === undefined && phone === undefined) return fail('email_or_phone_required')

    const stageName = values.get('stage')
    const stageId = stageName === undefined ? undefined : stagesByName.get(stageName.toLowerCase())
    if (stageName !== undefined && stageId === undefined) return fail('unknown_stage', stageName)

    const rawCreated = values.get('created_at')
    const createdAt = rawCreated === undefined ? undefined : parseCreatedAt(rawCreated, timezone, now)
    if (rawCreated !== undefined && createdAt === undefined) return fail('invalid_created_at')

    const fields: Record<string, string> = {}
    const typedCells: Record<string, string> = {}
    for (const [name, value] of values) {
      if (CONTACT_COLUMNS.has(name) || IGNORED_COLUMNS.has(name)) continue
      if (name.startsWith(FIELD_PREFIX)) {
        const key = name.slice(FIELD_PREFIX.length)
        if (!definitions.some((definition) => definition.key === key)) return fail('unknown_field', key)
        typedCells[name] = value
      } else {
        fields[name] = value
      }
    }
    const typed = intakeFieldValues(direct, typedCells)
    if (typed.issues.length > 0) return fail('invalid_field_value', typed.issues[0])

    const invalid = checkLeadInput({ name: values.get('name'), email, phone, source: values.get('source'), fields })
    if (invalid !== undefined) return fail(invalid)

    planned.push({
      row,
      name: values.get('name'),
      email,
      phone,
      source: values.get('source'),
      stageId,
      createdAt,
      fields,
      fieldValues: typed.values,
    })
  })

  const mappedColumns = header.filter((name) => CONTACT_COLUMNS.has(name) || name.startsWith(FIELD_PREFIX))
  const ignoredColumns = header.filter((name) => IGNORED_COLUMNS.has(name))
  const result: ImportResult = {
    dryRun: options.dryRun,
    rows: planned.length,
    created: 0,
    errors,
    mappedColumns,
    ignoredColumns,
  }
  if (options.dryRun || errors.length > 0) return ok(result)

  for (const lead of planned) {
    const created = await createLead(
      ctx,
      {
        name: lead.name,
        email: lead.email,
        phone: lead.phone,
        source: lead.source ?? 'CSV import',
        funnelId,
        stageId: lead.stageId,
        fields: lead.fields,
        fieldValues: lead.fieldValues,
      },
      actor,
      { createdAt: lead.createdAt, via: CREATED_VIA_IMPORT },
    )
    if (!created.ok) {
      // Checked above, so this is a stage or field changed while the import ran.
      errors.push(
        created.key === undefined
          ? { row: lead.row, error: created.error }
          : { row: lead.row, error: created.error, key: created.key },
      )
      continue
    }
    result.created += 1
    await options.onCreated?.(created.value)
  }
  return ok(result)
}
