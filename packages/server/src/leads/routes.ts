import { leadChannels, setLeadAddress, telegramStartLink } from '../channels/lead-channels.ts'
import { channelsOf } from '../channels/registry.ts'
import { planStageEmail, previewStageEmail, queueStageEmail, type StageEmailOutcome } from '../email/stage.ts'
import { composeMessage, listMessages, sendMessage, toRecord, type MessageDeps, type MessageError } from '../messages/service.ts'
import { importToLead, planImport, insiderAddresses } from '../inbound/import.ts'
import { parseMail } from '../inbound/receiver.ts'
import { leadMessages } from '../db/schema.ts'
import { inArray } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { actorOf, currentUser, type AuthEnv } from '../auth/middleware.ts'
import { touchClaim } from '../desk/service.ts'
import { parseId } from '../path-id.ts'
import { leadSequence, stopLeadSequence } from '../sequences/service.ts'
import { leadBookingLinks, leadBookings } from '../bookings/service.ts'
import { leadVisits } from '../tracking/service.ts'
import type { ConcurrencyGate } from '../auth/rate-limit.ts'
import type { Db } from '../db/index.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { MAX_UTM_LENGTH } from '../intake/attribution.ts'
import { readJsonBody } from '../json-body.ts'
import { notifyLeadCreated, type LeadCreatedHook } from '../notify.ts'
import { declaredLength, discardUnreadBody, readCapped } from '../request-body.ts'
import {
  addAttachment,
  attachmentRoom,
  getAttachmentFile,
  removeAttachment,
  MAX_ATTACHMENT_BYTES,
  type AttachmentError,
  type AttachmentQuota,
} from './attachments.ts'
import {
  addLeadNote,
  clearLeadSpam,
  createLead,
  deleteLead,
  findLead,
  getLead,
  relatedLeads,
  listLeadEvents,
  listLeads,
  moveLeadStage,
  updateLead,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_TIMER_HOURS,
  LEAD_EVENT_TYPES,
  LEAD_SORTS,
  type FieldFilter,
  type LeadDetail,
  type LeadEventType,
  type LeadSort,
  type LeadError,
  type ListLeadsFilters,
} from './service.ts'
import { err, errKey, ok, type Result } from '../result.ts'
import { fieldsOf, matchOption, type FieldDefinition } from '../fields/service.ts'
import {
  checklistOf,
  CHECKLIST_RESULTS,
  CHECKLIST_STATUSES,
  type ChecklistResult,
  type ChecklistStatus,
} from '../checklist/service.ts'
import { resolveFunnelId } from '../funnels/service.ts'
import { applyBulk, previewBulk, MAX_BULK_LEADS, type BulkError } from './bulk.ts'
import { NEXT_STEP_FILTERS, type NextStepFilter } from './next-step.ts'
import { localClock, localDayBounds, readTimezone } from '../settings/zone.ts'
import { exportLeadsCsv, MAX_EXPORT_ROWS } from '../csv/export.ts'
import { issuePortalLink, portalLinkState, readPortalSettings, revokePortalLinks } from '../portal/service.ts'

export interface LeadRoutesDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  /** Re-fired when a quarantined lead is promoted — see clearLeadSpam. */
  onLeadCreated?: LeadCreatedHook | undefined
  attachmentQuota: AttachmentQuota
  /** One slot per upload body being buffered. app.ts refuses early when it is full. */
  attachmentUploads: ConcurrencyGate
  /** How a message to a lead goes out — ADR-0019. */
  messages: MessageDeps
}

const MESSAGE_STATUS: Record<MessageError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_subject: 400,
  invalid_body: 400,
  invalid_query: 400,
  no_email: 422,
  spam: 422,
  // The request was fine; the instance is not set up to send.
  not_configured: 409,
  message_not_found: 404,
  not_a_draft: 409,
  approval_needs_person: 403,
  draft_changed: 409,
  // ADR-0034: the lead has not started a chat there, or opted out of it.
  not_on_channel: 409,
  opted_out: 409,
  invalid_request: 400,
}

/**
 * Service error codes to HTTP. Kept as a table rather than inline `if`s so a
 * code added to the service has exactly one place it can be forgotten, and
 * TypeScript points at it.
 */
const LEAD_STATUS: Record<LeadError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_stage: 422,
  invalid_note: 400,
  invalid_contact_kind: 400,
  invalid_contacted_at: 400,
  invalid_contact: 400,
  invalid_source: 400,
  invalid_fields: 400,
  invalid_details: 400,
  invalid_field_values: 400,
  // Well-formed, and refused by the funnel's definitions: the same family as
  // an unknown stage. The answer names the key.
  invalid_field_value: 422,
  invalid_checklist: 400,
  // As invalid_field_value: refused by the funnel's items, and named.
  invalid_checklist_item: 422,
  invalid_next_step: 400,
  email_or_phone_required: 422,
  // Only reachable if an operator deleted every stage. Same answer intake gives.
  no_stage: 503,
  invalid_funnel: 422,
}

const BULK_STATUS: Record<BulkError, ContentfulStatusCode> = {
  invalid_request: 400,
  too_many_leads: 400,
  invalid_stage: 422,
  invalid_answer: 422,
  invalid_subject: 400,
  invalid_body: 400,
  invalid_template: 400,
  // Another apply for this business is still going; try again in a moment.
  bulk_running: 409,
}

const ATTACHMENT_STATUS: Record<AttachmentError, ContentfulStatusCode> = {
  not_found: 404,
  attachment_not_found: 404,
  invalid_attachment: 400,
  attachment_too_large: 413,
  attachment_quota_exceeded: 413,
}

function fail(c: Context, error: LeadError, key?: string) {
  if (key === undefined) return c.json({ error }, LEAD_STATUS[error])
  // `detail` too, so a client that shows only the error's message (the SDK's
  // ApiError, an MCP error result) still says which field.
  const detail =
    error === 'invalid_checklist_item'
      ? `the checklist has no item "${key}", or its result is not pass, flag or unknown`
      : `the value for "${key}" does not fit that field`
  return c.json({ error, key, detail }, LEAD_STATUS[error])
}

/**
 * `attachment` with an ASCII fallback name and the real one in RFC 5987 form,
 * so a non-ASCII filename survives without a raw byte ever entering the header.
 */
export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

function parsePositiveInt(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined) return undefined
  const value = parseId(raw)
  return value ?? 'invalid'
}

function parseBoolean(raw: string | undefined): boolean | undefined | 'invalid' {
  if (raw === undefined) return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  return 'invalid'
}

/**
 * A `createdAfter` / `createdBefore` bound. A bare `YYYY-MM-DD` is a whole day
 * on the business's clock (its time zone setting), so both bounds stay
 * inclusive: `createdAfter` takes the day's first instant and `createdBefore`
 * its last, and Dec 1 to Dec 1 is all of Dec 1. Anything else — a full
 * timestamp — is read by `new Date` as before.
 */
function parseDate(raw: string | undefined, edge: 'start' | 'end', timezone: () => string): Date | undefined | 'invalid' {
  if (raw === undefined) return undefined
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const day = localDayBounds(raw, timezone())
    return day === undefined ? 'invalid' : day[edge]
  }
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? 'invalid' : date
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number) {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) return 'invalid' as const
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) return 'invalid' as const
  return value
}

function parseOneOf<T extends string>(raw: string | undefined, allowed: readonly T[]): T | undefined | 'invalid' {
  if (raw === undefined) return undefined
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : 'invalid'
}

/**
 * Every query parameter, validated together. A filter whose value does not
 * parse is a 400 rather than a filter silently dropped — a list that quietly
 * widened itself is how a quarantined lead ends up in the funnel view.
 */
const FIELD_PARAM = /^f\.([a-z][a-z0-9_]{0,63})(?:\.(gte|lte|in|empty))?$/

/** A filter value read by the field's type; undefined when it is not one. */
function fieldOperand(field: FieldDefinition, raw: string): string | number | boolean | undefined {
  switch (field.type) {
    case 'number': {
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) return undefined
      return Number(raw)
    }
    case 'boolean':
      return raw === 'true' ? true : raw === 'false' ? false : undefined
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined
    default:
      return raw
  }
}

/**
 * The stored option values an `f.<key>.in=` list names, each by its value or
 * its label, ignoring case, as intake reads a choice. The whole text is tried
 * as one choice first, so a choice with a comma in it ("Nights, weekends")
 * is not split apart. Undefined when any part names no option: a filter that
 * could only match nothing is refused, not run.
 */
function choicesNamed(field: FieldDefinition, raw: string): string[] | undefined {
  const whole = matchOption(field, raw)
  if (whole !== undefined) return [whole]
  const values: string[] = []
  for (const part of raw.split(',')) {
    if (part.trim() === '') continue
    const value = matchOption(field, part)
    if (value === undefined) return undefined
    if (!values.includes(value)) values.push(value)
  }
  return values.length === 0 ? undefined : values
}

/**
 * `f.<key>` filters and `sort=field:<key>` — ADR-0014. A key means something
 * only within one funnel, so they act on the funnel named, or the default, and
 * narrow the list to it. A key the funnel does not define, or an operator the
 * field's type does not take, or a choice the field does not offer, is a 400
 * rather than a list that quietly matches nothing. A choice is named by its
 * value or its label, any case, as intake reads one.
 */
async function parseFieldQuery(
  db: Db,
  query: Record<string, string>,
  funnelId: number | undefined,
): Promise<Result<Pick<ListLeadsFilters, 'funnelId' | 'fieldFilters' | 'sortField'>, 'invalid_request' | 'unknown_field'>> {
  const keys = Object.keys(query).filter((name) => name.startsWith('f.'))
  const sort = query['sort']
  const sortKey = sort?.startsWith('field:') === true ? sort.slice('field:'.length) : undefined
  if (keys.length === 0 && sortKey === undefined) return ok({})

  const scoped = await resolveFunnelId(db, funnelId)
  if (scoped === undefined) return err('invalid_request')
  const definitions = await fieldsOf(db, scoped)
  const find = (key: string) => definitions.find((field) => field.key === key)

  const fieldFilters: FieldFilter[] = []
  for (const name of keys) {
    const match = FIELD_PARAM.exec(name)
    if (match === null) return err('invalid_request')
    const field = find(match[1]!)
    if (field === undefined) return errKey('unknown_field', match[1]!)
    const raw = query[name]!
    const op = match[2]
    if (op === 'empty') {
      if (raw !== 'true' && raw !== 'false') return err('invalid_request')
      fieldFilters.push({ field, op: 'empty', empty: raw === 'true' })
    } else if (op === 'gte' || op === 'lte') {
      if (field.type !== 'number' && field.type !== 'date') return err('invalid_request')
      const value = fieldOperand(field, raw)
      if (value === undefined || typeof value === 'boolean') return err('invalid_request')
      fieldFilters.push({ field, op, value })
    } else if (op === 'in') {
      if (field.type !== 'select' && field.type !== 'multi_select') return err('invalid_request')
      const values = choicesNamed(field, raw)
      if (values === undefined) return err('invalid_request')
      fieldFilters.push({ field, op: 'in', values })
    } else if (field.type === 'select' || field.type === 'multi_select') {
      const value = matchOption(field, raw)
      if (value === undefined) return err('invalid_request')
      fieldFilters.push({ field, op: 'eq', value })
    } else {
      const value = fieldOperand(field, raw)
      if (value === undefined) return err('invalid_request')
      fieldFilters.push({ field, op: 'eq', value })
    }
  }

  let sortField: FieldDefinition | undefined
  if (sortKey !== undefined) {
    sortField = find(sortKey)
    if (sortField === undefined) return errKey('unknown_field', sortKey)
  }
  return ok({ funnelId: scoped, fieldFilters, sortField })
}

const CHECK_PARAM = /^check\.([a-z][a-z0-9_]{0,63})$/

/**
 * `check.<key>=pass|flag|unknown` — ADR-0014. Like a field key, an item key
 * means something only within one funnel, so these scope the list to the
 * funnel named, or the default. A key the funnel's checklist lacks is a 400.
 */
async function parseCheckQuery(
  db: Db,
  query: Record<string, string>,
  funnelId: number | undefined,
): Promise<Result<Pick<ListLeadsFilters, 'funnelId' | 'itemFilters'>, 'invalid_request' | 'unknown_checklist_item'>> {
  const names = Object.keys(query).filter((name) => name.startsWith('check.'))
  if (names.length === 0) return ok({})
  const scoped = await resolveFunnelId(db, funnelId)
  if (scoped === undefined) return err('invalid_request')
  const items = await checklistOf(db, scoped)
  const itemFilters: { key: string; result: ChecklistResult }[] = []
  for (const name of names) {
    const match = CHECK_PARAM.exec(name)
    if (match === null) return err('invalid_request')
    if (!items.some((item) => item.key === match[1])) return errKey('unknown_checklist_item', match[1]!)
    const result = parseOneOf<ChecklistResult>(query[name], CHECKLIST_RESULTS)
    if (result === undefined || result === 'invalid') return err('invalid_request')
    itemFilters.push({ key: match[1]!, result })
  }
  return ok({ funnelId: scoped, itemFilters })
}

/**
 * `utmSource` / `utmMedium` / `utmCampaign` — ADR-0018. Trimmed; empty is no
 * filter, and one longer than a stored value could be is a 400 rather than a
 * filter that quietly matches nothing.
 */
function parseUtmFilter(raw: string | undefined): string | undefined | 'invalid' {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (value === '') return undefined
  return value.length > MAX_UTM_LENGTH ? 'invalid' : value
}

type ListQueryError = 'invalid_request' | 'unknown_field' | 'unknown_checklist_item'

async function parseListQuery(c: Context, db: Db): Promise<Result<ListLeadsFilters, ListQueryError>> {
  const query = c.req.query()
  const funnelId = parsePositiveInt(query['funnel'])
  const stageId = parsePositiveInt(query['stage'])
  const formId = parsePositiveInt(query['form'])
  const isSpam = parseBoolean(query['spam'])
  // Read up front: one settings row, and parseDate wants a plain function.
  const zone = await readTimezone(db)
  const timezone = () => zone
  const createdAfter = parseDate(query['createdAfter'], 'start', timezone)
  const createdBefore = parseDate(query['createdBefore'], 'end', timezone)
  const inStageOver = query['inStageOver'] === undefined ? undefined : parseBoundedInt(query['inStageOver'], 0, 1, MAX_TIMER_HOURS)
  const noContactOver =
    query['noContactOver'] === undefined ? undefined : parseBoundedInt(query['noContactOver'], 0, 1, MAX_TIMER_HOURS)
  const noReplyOver =
    query['noReplyOver'] === undefined ? undefined : parseBoundedInt(query['noReplyOver'], 0, 1, MAX_TIMER_HOURS)
  const sort = query['sort']?.startsWith('field:') === true ? undefined : parseOneOf<LeadSort>(query['sort'], LEAD_SORTS)
  const fieldIssues = parseBoolean(query['fieldIssues'])
  const checklistStatus = parseOneOf<ChecklistStatus>(query['checklist'], CHECKLIST_STATUSES)
  const utmSource = parseUtmFilter(query['utmSource'])
  const utmMedium = parseUtmFilter(query['utmMedium'])
  const utmCampaign = parseUtmFilter(query['utmCampaign'])
  const nextStep = parseOneOf<NextStepFilter>(query['nextStep'], NEXT_STEP_FILTERS)
  const order = parseOneOf(query['order'], ['asc', 'desc'] as const)
  const limit = parseBoundedInt(query['limit'], DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE)
  const offset = parseBoundedInt(query['offset'], 0, 0, Number.MAX_SAFE_INTEGER)

  if (
    inStageOver === 'invalid' ||
    noContactOver === 'invalid' ||
    noReplyOver === 'invalid' ||
    sort === 'invalid' ||
    order === 'invalid' ||
    fieldIssues === 'invalid' ||
    checklistStatus === 'invalid' ||
    utmSource === 'invalid' ||
    utmMedium === 'invalid' ||
    utmCampaign === 'invalid' ||
    nextStep === 'invalid' ||
    funnelId === 'invalid' ||
    stageId === 'invalid' ||
    formId === 'invalid' ||
    isSpam === 'invalid' ||
    createdAfter === 'invalid' ||
    createdBefore === 'invalid' ||
    limit === 'invalid' ||
    offset === 'invalid'
  ) {
    return err('invalid_request')
  }

  const typed = await parseFieldQuery(db, query, funnelId)
  if (!typed.ok) return typed
  const checks = await parseCheckQuery(db, query, funnelId)
  if (!checks.ok) return checks

  return ok({
    funnelId,
    stageId,
    formId,
    isSpam: isSpam ?? false,
    search: query['search'],
    createdAfter,
    createdBefore,
    inStageOver,
    noContactOver,
    noReplyOver,
    sort,
    order,
    fieldIssues,
    checklistStatus,
    utmSource,
    utmMedium,
    utmCampaign,
    nextStep,
    limit,
    offset,
    // Last: a typed filter scopes the list to its funnel.
    ...typed.value,
    ...checks.value,
  })
}

/**
 * `types` is a comma-separated list; an unknown type is a 400, not a filter
 * that quietly matches nothing.
 */
function parseTypes(raw: string | undefined): LeadEventType[] | 'invalid' {
  if (raw === undefined || raw.trim() === '') return []
  const types: LeadEventType[] = []
  for (const part of raw.split(',')) {
    const type = parseOneOf<LeadEventType>(part.trim(), LEAD_EVENT_TYPES)
    if (type === undefined || type === 'invalid') return 'invalid'
    if (!types.includes(type)) types.push(type)
  }
  return types
}

export function createLeadRoutes(deps: LeadRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  /** Answers with the lead, and tells the feed it changed. */
  async function updated(c: Context<AuthEnv>, result: Result<LeadDetail, LeadError>) {
    if (!result.ok) return fail(c, result.error, result.key)
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', result.value.id, actorOf(c))
    return c.json({ lead: result.value })
  }

  routes.get('/', async (c) => {
    const filters = await parseListQuery(c, deps.tenant.db)
    if (!filters.ok) {
      return c.json(
        filters.key === undefined
          ? { error: filters.error }
          : {
              error: filters.error,
              key: filters.key,
              detail:
                filters.error === 'unknown_checklist_item'
                  ? `the funnel's checklist has no item "${filters.key}"`
                  : `the funnel defines no field "${filters.key}"`,
            },
        400,
      )
    }
    return c.json(await listLeads(deps.tenant, filters.value))
  })

  /**
   * The leads a list query matches, as one CSV file — DESIGN.md (CSV import
   * and export). The same filters as `GET /leads`, without paging.
   */
  routes.get('/export', async (c) => {
    const filters = await parseListQuery(c, deps.tenant.db)
    if (!filters.ok) return c.json(filters.key === undefined ? { error: filters.error } : { error: filters.error, key: filters.key }, 400)
    const result = await exportLeadsCsv(deps.tenant, filters.value)
    if (!result.ok) return c.json({ error: result.error, max: MAX_EXPORT_ROWS }, 400)
    const day = localClock(await readTimezone(deps.tenant.db)).today
    return c.body(result.value.csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="leads-${day}.csv"`,
    })
  })

  /**
   * A lead filed by hand — an agent writing up a phone screen. DESIGN.md
   * (Email): sends neither email, because there was no submission.
   */
  routes.post('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await createLead(deps.tenant, body, actorOf(c))
    if (!result.ok) return fail(c, result.error, result.key)
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.created', result.value.id, actorOf(c))
    return c.json({ lead: result.value }, 201)
  })

  /** A refused bulk call; `detail` is Handlebars' own sentence about a broken placeholder. */
  function bulkFail(c: Context, result: { error: BulkError; key?: string }) {
    return c.json(
      {
        error: result.error,
        ...(result.error === 'too_many_leads' ? { max: MAX_BULK_LEADS } : {}),
        ...(result.key === undefined ? {} : { detail: result.key }),
      },
      BULK_STATUS[result.error],
    )
  }

  /** What a bulk action would do to each lead, and the hashes that let it — ADR-0042. Changes nothing. */
  routes.post('/bulk/preview', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await previewBulk(deps.tenant, { leadIds: body['leadIds'], action: body['action'] }, actorOf(c))
    return result.ok ? c.json({ preview: result.value }) : bulkFail(c, result)
  })

  /** Does what the preview showed, lead by lead; one that changed since is left alone — ADR-0042. */
  routes.post('/bulk', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await applyBulk(deps.messages, { items: body['items'], action: body['action'] }, actorOf(c))
    return result.ok ? c.json(result.value) : bulkFail(c, result)
  })

  routes.get('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const lead = await getLead(deps.tenant.db, id)
    if (lead === undefined) return fail(c, 'not_found')
    // The repeat-applicant hint, on a read only — DESIGN.md (Repeat applicants).
    return c.json({ lead: { ...lead, related: await relatedLeads(deps.tenant.db, lead) } })
  })

  /** The timeline alone, newest first and paged — ADR-0014. */
  routes.get('/:id/events', async (c) => {
    const id = parseId(c.req.param('id'))
    const types = parseTypes(c.req.query('types'))
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE)
    const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
    if (id === undefined || types === 'invalid' || limit === 'invalid' || offset === 'invalid') {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const page = await listLeadEvents(deps.tenant, id, { types, limit, offset })
    if (page === undefined) return fail(c, 'not_found')
    return c.json(page)
  })

  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return await updated(c, await updateLead(deps.tenant, id, body, actorOf(c)))
  })

  /** For good: no undo, no tombstone. Open to any credential — ADR-0007. */
  routes.delete('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    // Read first: afterwards there is nothing left to say which funnel it was in.
    const lead = await findLead(deps.tenant.db, id)
    if (lead === undefined || !(await deleteLead(deps.tenant, id, actorOf(c)))) return fail(c, 'not_found')
    // The id alone — ADR-0010: an event naming the person would outlive the erasure.
    if (!lead.isSpam) deps.tenant.feed.publish('lead.deleted', lead.funnelId, actorOf(c), { leadId: id })
    return c.body(null, 204)
  })

  routes.post('/:id/stage', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    // ADR-0019: a stage email goes only when the mover asks, in this call.
    const sendEmail = body['sendEmail']
    if (sendEmail !== undefined && typeof sendEmail !== 'boolean') return c.json({ error: 'invalid_request' }, 400)
    // The preview's hash, when the mover read one: the email must still be
    // the one they confirmed, or nothing moves and they are asked again.
    const emailHash = body['emailHash']
    if (emailHash !== undefined && typeof emailHash !== 'string') return c.json({ error: 'invalid_request' }, 400)
    if (sendEmail === true && emailHash !== undefined && Number.isSafeInteger(body['stageId'])) {
      if (await findLead(deps.tenant.db, id) === undefined) return fail(c, 'not_found')
      const planned = await planStageEmail(deps.tenant, deps.tenant.urls.appUrl, id, body['stageId'] as number)
      if (!planned.ok || planned.plan.hash !== emailHash) return c.json({ error: 'stage_email_changed' }, 409)
    }
    const before = await findLead(deps.tenant.db, id)
    const result = await moveLeadStage(deps.tenant, id, body['stageId'], actorOf(c))
    if (!result.ok) return fail(c, result.error)
    const moved = before !== undefined && before.stageId !== result.value.stageId
    if (moved) {
      await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.stage_changed', id, actorOf(c), {
        id: before.stageId,
        name: before.stageName,
        funnelId: before.funnelId,
      })
    }
    let stageEmail: StageEmailOutcome
    if (sendEmail !== true) stageEmail = { status: 'not_sent', reason: 'not_requested' }
    else if (!moved) stageEmail = { status: 'not_sent', reason: 'unchanged' }
    else {
      const planned = await planStageEmail(deps.tenant, deps.tenant.urls.appUrl, id, result.value.stageId)
      if (planned.ok) {
        const queued = await queueStageEmail(deps.tenant, id, planned.plan, actorOf(c))
        if (queued.status === 'draft') stageEmail = { status: 'draft', to: planned.plan.to }
        else {
          stageEmail = { status: 'sending', to: planned.plan.to }
          void sendMessage(deps.messages, queued.id)
        }
      } else stageEmail = { status: 'not_sent', reason: planned.reason }
    }
    return c.json({ lead: result.value, stageEmail })
  })

  /** The lead's thread, newest first — ADR-0019. */
  routes.get('/:id/messages', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await listMessages(deps.tenant, id, { limit: c.req.query('limit'), before: c.req.query('before') })
    if (!result.ok) return c.json({ error: result.error }, MESSAGE_STATUS[result.error])
    return c.json(result.value)
  })

  /** The business's chat channels and where the lead stands on each — ADR-0034. */
  routes.get('/:id/channels', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await leadChannels(deps.tenant.db, id, deps.messages.channels ?? channelsOf(deps.tenant))
    if (!result.ok) return c.json({ error: result.error }, 404)
    return c.json({ channels: result.value })
  })

  /** A person sets the lead's address on a channel the business may open — ADR-0034. */
  routes.post('/:id/channels/:channel/address', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const channel = c.req.param('channel')
    const channels = deps.messages.channels ?? channelsOf(deps.tenant)
    const result = await setLeadAddress(deps.tenant.db, id, channel, channels.get(channel), body['address'])
    if (!result.ok) {
      const status = result.error === 'not_found' ? 404 : result.error === 'invalid_address' ? 400 : 409
      return c.json({ error: result.error }, status)
    }
    return c.json({ channel: result.value })
  })

  /** The lead's meetings, newest first — ADR-0036. */
  /** The lead's website visits, newest first — ADR-0037. */
  routes.get('/:id/visits', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    if ((await findLead(deps.tenant.db, id)) === undefined) return c.json({ error: 'not_found' }, 404)
    return c.json({ visits: await leadVisits(deps.tenant.db, id) })
  })

  routes.get('/:id/bookings', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await leadBookings(deps.tenant, id)
    return result.ok ? c.json({ bookings: result.value }) : c.json({ error: result.error }, 404)
  })

  /** The lead's portal link, if a live one exists — ADR-0041. */
  routes.get('/:id/portal-link', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    if ((await findLead(deps.tenant.db, id)) === undefined) return c.json({ error: 'not_found' }, 404)
    const { enabled } = await readPortalSettings(deps.tenant.db)
    return c.json({ portal: { enabled, link: (await portalLinkState(deps.tenant, id)) ?? null } })
  })

  /** A new portal link, voiding the old one. */
  routes.post('/:id/portal-link', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const { enabled } = await readPortalSettings(deps.tenant.db)
    if (!enabled) return c.json({ error: 'portal_off' }, 409)
    const link = await issuePortalLink(deps.tenant, id)
    if (link === undefined) return c.json({ error: 'not_found' }, 404)
    return c.json({ portal: { enabled, link } }, 201)
  })

  routes.delete('/:id/portal-link', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    if ((await findLead(deps.tenant.db, id)) === undefined) return c.json({ error: 'not_found' }, 404)
    await revokePortalLinks(deps.tenant.db, id)
    return c.body(null, 204)
  })

  /** The lead's own link to each meeting type: it books as them — ADR-0036. */
  routes.get('/:id/booking-links', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await leadBookingLinks(deps.tenant, id)
    return result.ok ? c.json({ links: result.value }) : c.json({ error: result.error }, 404)
  })

  /** The lead's follow-up sequence run, latest first — ADR-0035. */
  routes.get('/:id/sequence', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await leadSequence(deps.tenant, id)
    return result.ok ? c.json({ run: result.value }) : c.json({ error: result.error }, 404)
  })

  /** A person stops the lead's sequence — ADR-0035. */
  routes.post('/:id/sequence/stop', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await stopLeadSequence(deps.tenant, id, actorOf(c))
    if (!result.ok) return c.json({ error: result.error }, 404)
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', id, actorOf(c))
    return c.json({ run: result.value })
  })

  /** A link that starts a Telegram chat with the business's bot as this lead — ADR-0034. */
  routes.post('/:id/channels/telegram/start-link', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await telegramStartLink(deps.tenant.db, id)
    if (!result.ok) return c.json({ error: result.error }, result.error === 'not_found' ? 404 : result.error === 'spam' ? 422 : 409)
    return c.json({ link: result.value })
  })

  /** Writes to the lead: stored, then sent; the answer is the queued message. */
  routes.post('/:id/messages', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await composeMessage(deps.tenant,
      id,
      { subject: body['subject'], body: body['body'], draft: body['draft'], channel: body['channel'] },
      actorOf(c),
      deps.messages.channels,
    )
    if (!result.ok) return c.json({ error: result.error }, MESSAGE_STATUS[result.error])
    if (result.value.status === 'queued') void sendMessage(deps.messages, result.value.id)
    await touchClaim(deps.tenant.db, { kind: 'lead', id }, currentUser(c).id)
    return c.json({ message: result.value }, 201)
  })

  /**
   * A .eml file, as the raw body: filed on the lead as imported mail — 5.5.
   * Its own dates and direction stand; a forward from one of the business's
   * addresses is split as a forward to the lead's address would be. Limits
   * are the attachment upload's, which app.ts applies here too.
   */
  routes.post('/:id/messages/import', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) {
      discardUnreadBody(c)
      return c.json({ error: 'invalid_request' }, 400)
    }
    const declared = declaredLength(c)
    if (declared !== undefined && declared > MAX_ATTACHMENT_BYTES) {
      discardUnreadBody(c)
      return c.json({ error: 'email_too_large' }, 413)
    }
    if (await findLead(deps.tenant.db, id) === undefined) {
      discardUnreadBody(c)
      return fail(c, 'not_found')
    }
    if (!deps.attachmentUploads.tryAcquire()) {
      discardUnreadBody(c)
      return c.json({ error: 'attachment_upload_busy' }, 429)
    }
    try {
      const raw = await readCapped(c.req.raw.body, MAX_ATTACHMENT_BYTES)
      if (raw === undefined) return c.json({ error: 'email_too_large' }, 413)
      let mail
      try {
        mail = await parseMail(Buffer.from(raw), [], '', undefined)
      } catch {
        return c.json({ error: 'invalid_email' }, 400)
      }
      if (mail.from === '' && mail.text.trim() === '' && mail.attachments.length === 0) {
        return c.json({ error: 'invalid_email' }, 400)
      }
      const insiders = await insiderAddresses(deps.tenant.db)
      const outcome = await importToLead(deps.tenant, id, planImport(mail, 'upload', insiders), deps.attachmentQuota, {
        actor: actorOf(c),
        insiders,
      })
      if (outcome === undefined) return fail(c, 'not_found')
      const rows =
        outcome.ids.length === 0
          ? []
          : await deps.tenant.db.select().from(leadMessages).where(inArray(leadMessages.id, outcome.ids))
      await deps.tenant.feed.publishMessages(deps.tenant.db, id, outcome.ids, actorOf(c))
      return c.json(
        { messages: rows.map(toRecord), duplicates: outcome.duplicates, dropped: outcome.dropped },
        outcome.ids.length > 0 ? 201 : 200,
      )
    } finally {
      deps.attachmentUploads.release()
    }
  })

  /** What moving into a stage would offer to send this lead, for the mover to read first. */
  routes.get('/:id/stage-email/:stageId', async (c) => {
    const id = parseId(c.req.param('id'))
    const stageId = parseId(c.req.param('stageId'))
    if (id === undefined || stageId === undefined) return c.json({ error: 'invalid_request' }, 400)
    if (await findLead(deps.tenant.db, id) === undefined) return fail(c, 'not_found')
    return c.json(await previewStageEmail(deps.tenant, deps.tenant.urls.appUrl, id, stageId))
  })

  routes.post('/:id/notes', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    return await updated(
      c,
      await addLeadNote(
        deps.tenant,
        id,
        { note: body['note'], contact: body['contact'], contactedAt: body['contactedAt'], nextStep: body['nextStep'] },
        actorOf(c),
      ),
    )
  })

  /**
   * The spam view's "not spam" action. DESIGN.md (Intake endpoint): promoting a
   * quarantined lead fires the pipeline that was suppressed when it arrived —
   * and only on the call that actually promotes it, so a double click cannot
   * send the acknowledgment twice.
   */
  routes.post('/:id/not-spam', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await clearLeadSpam(deps.tenant, id, actorOf(c))
    if (!result.ok) return fail(c, result.error)

    const { lead, promoted, formId } = result.value
    if (promoted) {
      notifyLeadCreated(deps.onLeadCreated, { id: lead.id, formId, isSpam: false })
      await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.created', lead.id, actorOf(c))
    }
    return c.json({ lead })
  })

  /**
   * The file is the raw request body, typed by its own Content-Type, named by
   * `?filename=` — no multipart parsing. The limits here replace the API-wide
   * one, which app.ts skips for this path; they run after authentication, so an
   * anonymous caller is turned away before any of the body is read.
   *
   * Everything decidable from the headers is refused unread: a declared size
   * over the per-file cap or over what the lead and instance have left, or no
   * free upload slot. A body without a declared size is read no further than
   * what is left, and the store decides again in its own transaction.
   */
  routes.post('/:id/attachments', async (c) => {
    const refuse = (error: AttachmentError | 'invalid_request' | 'attachment_upload_busy', status: ContentfulStatusCode) => {
      discardUnreadBody(c)
      return c.json({ error }, status)
    }
    const id = parseId(c.req.param('id'))
    if (id === undefined) return refuse('invalid_request', 400)
    const declared = declaredLength(c)
    if (declared !== undefined && declared > MAX_ATTACHMENT_BYTES) return refuse('attachment_too_large', 413)
    const room = await attachmentRoom(deps.tenant.db, id, deps.attachmentQuota)
    if (room === undefined) return refuse('not_found', 404)
    if (room === 0 || (declared !== undefined && declared > room)) return refuse('attachment_quota_exceeded', 413)
    if (!deps.attachmentUploads.tryAcquire()) return refuse('attachment_upload_busy', 429)
    try {
      const cap = Math.min(MAX_ATTACHMENT_BYTES, room)
      const data = await readCapped(c.req.raw.body, cap)
      if (data === undefined) {
        const error = cap === MAX_ATTACHMENT_BYTES ? 'attachment_too_large' : 'attachment_quota_exceeded'
        return c.json({ error }, 413)
      }
      const result = await addAttachment(
        deps.tenant,
        id,
        { filename: c.req.query('filename'), contentType: c.req.header('content-type'), data },
        actorOf(c),
        deps.attachmentQuota,
      )
      if (!result.ok) return c.json({ error: result.error }, ATTACHMENT_STATUS[result.error])
      await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', id, actorOf(c))
      return c.json({ lead: result.value }, 201)
    } finally {
      deps.attachmentUploads.release()
    }
  })

  /**
   * Always a download, never a page: an uploaded HTML or SVG file served inline
   * from this origin would run with the API's authority.
   */
  routes.get('/:id/attachments/:attachmentId', async (c) => {
    const id = parseId(c.req.param('id'))
    const attachmentId = parseId(c.req.param('attachmentId'))
    if (id === undefined || attachmentId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await getAttachmentFile(deps.tenant, id, attachmentId)
    if (!result.ok) return c.json({ error: result.error }, ATTACHMENT_STATUS[result.error])
    const file = result.value
    return c.body(file.body, 200, {
      'Content-Type': file.contentType,
      'Content-Length': String(file.size),
      'Content-Disposition': contentDisposition(file.filename),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    })
  })

  routes.delete('/:id/attachments/:attachmentId', async (c) => {
    const id = parseId(c.req.param('id'))
    const attachmentId = parseId(c.req.param('attachmentId'))
    if (id === undefined || attachmentId === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await removeAttachment(deps.tenant, id, attachmentId, actorOf(c))
    if (!result.ok) return c.json({ error: result.error }, ATTACHMENT_STATUS[result.error])
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', id, actorOf(c))
    return c.json({ lead: result.value })
  })

  return routes
}
