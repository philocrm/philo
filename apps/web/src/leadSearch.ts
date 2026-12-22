import { translate, type TranslationKey } from './i18n/index.ts'
import {
  CHECKLIST_RESULTS,
  CHECKLIST_STATUSES,
  FIELD_KEY_PATTERN,
  MAX_TIMER_HOURS,
  MAX_UTM_LENGTH,
  NEXT_STEP_FILTERS,
  type FieldFilter,
} from '@philo/sdk'
import type { ChecklistItem, FieldDefinition, FunnelRecord, LeadQuery, StageRecord } from './api.ts'

/**
 * The lead list's one search box — ADR-0022. Words are the free-text search;
 * `name:value` operators become the filters `GET /api/v1/leads` already takes.
 * Everything here is pure: the list hands in what it knows about the instance
 * (funnels, stages, fields) and gets back a `LeadQuery`, chips and mistakes.
 */

/** One piece of the box, with where it sits so a chip can remove it. */
export interface SearchToken {
  start: number
  end: number
  /** Lower-cased operator name, without the `:`; absent for a plain word. */
  op?: string | undefined
  /** `:` for most operators; `>=` and `<=` for field bounds. */
  cmp?: ':' | '>=' | '<=' | undefined
  value: string
  /** The value was in double quotes, so `,` and `empty` mean themselves. */
  quoted: boolean
}

// An operator name, then `:`, `>=` or `<=`, then a quoted or bare value. A
// plain word or a quoted phrase has no operator.
const TOKEN = /\s*(?:([A-Za-z][\w.-]*)(:|>=|<=))?(?:"([^"]*)"?|(\S*))/y

export function tokenize(text: string): SearchToken[] {
  const tokens: SearchToken[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.length) {
    const before = TOKEN.lastIndex
    const match = TOKEN.exec(text)
    if (match === null) break
    const leading = match[0].length - match[0].trimStart().length
    const start = before + leading
    const end = before + match[0].length
    if (end === start) {
      // Only whitespace was left.
      if (TOKEN.lastIndex === before) TOKEN.lastIndex = before + 1
      continue
    }
    const quoted = match[3] !== undefined
    tokens.push({
      start,
      end,
      op: match[1]?.toLowerCase(),
      cmp: match[2] as SearchToken['cmp'],
      value: quoted ? (match[3] ?? '') : (match[4] ?? ''),
      quoted,
    })
  }
  return tokens
}

/** Quotes a value that would not survive as one bare token. */
export function quoteValue(value: string): string {
  return /^[^\s"]+$/.test(value) ? value : `"${value.replaceAll('"', '')}"`
}

/** The text with one token cut out, and the spaces either side folded to one. */
export function removeToken(text: string, token: Pick<SearchToken, 'start' | 'end'>): string {
  return `${text.slice(0, token.start).trimEnd()} ${text.slice(token.end).trimStart()}`.trim()
}

type Kind =
  | 'funnel'
  | 'stage'
  | 'form'
  | 'utmSource'
  | 'utmMedium'
  | 'utmCampaign'
  | 'after'
  | 'before'
  | 'newer'
  | 'older'
  | 'inStage'
  | 'noContact'
  | 'noReply'
  | 'next'
  | 'checklist'
  | 'has'
  | 'no'

/** Operator names as typed, to what they do. Aliases share a kind. */
const OPERATORS: Record<string, Kind> = {
  funnel: 'funnel',
  stage: 'stage',
  form: 'form',
  source: 'utmSource',
  utm_source: 'utmSource',
  medium: 'utmMedium',
  utm_medium: 'utmMedium',
  campaign: 'utmCampaign',
  utm_campaign: 'utmCampaign',
  after: 'after',
  before: 'before',
  newer: 'newer',
  older: 'older',
  'in-stage': 'inStage',
  'no-contact': 'noContact',
  'no-reply': 'noReply',
  next: 'next',
  checklist: 'checklist',
  has: 'has',
  no: 'no',
}

/** Which single-valued slot each kind fills: two operators for one slot is a mistake. */
const SLOT: Partial<Record<Kind, string>> = {
  funnel: 'funnel',
  stage: 'stage',
  form: 'form',
  utmSource: 'utmSource',
  utmMedium: 'utmMedium',
  utmCampaign: 'utmCampaign',
  after: 'createdAfter',
  newer: 'createdAfter',
  before: 'createdBefore',
  older: 'createdBefore',
  inStage: 'inStage',
  noContact: 'noContact',
  noReply: 'noReply',
  next: 'next',
  checklist: 'checklist',
}

/** The operators the help list and the suggestions offer, in reading order. */
type OperatorHelp = { op: string; example: string; meaning: TranslationKey<'search'>; spam?: boolean }
export const OPERATOR_HELP: readonly OperatorHelp[] = [
  { op: 'stage:', example: 'stage:"Phone screen"', meaning: 'opStage' },
  { op: 'funnel:', example: 'funnel:all', meaning: 'opFunnel' },
  { op: 'form:', example: 'form:Website', meaning: 'opForm' },
  { op: 'next:', example: 'next:overdue', meaning: 'opNext' },
  { op: 'no-contact:', example: 'no-contact:2d', meaning: 'opNoContact' },
  { op: 'no-reply:', example: 'no-reply:7d', meaning: 'opNoReply' },
  { op: 'in-stage:', example: 'in-stage:1w', meaning: 'opInStage' },
  { op: 'source:', example: 'source:facebook', meaning: 'opSource' },
  { op: 'campaign:', example: 'campaign:winter', meaning: 'opCampaign' },
  { op: 'medium:', example: 'medium:cpc', meaning: 'opMedium' },
  { op: 'after:', example: 'after:2026-11-01', meaning: 'opAfter', spam: true },
  { op: 'before:', example: 'before:2026-11-30', meaning: 'opBefore', spam: true },
  { op: 'newer:', example: 'newer:7d', meaning: 'opNewer', spam: true },
  { op: 'older:', example: 'older:30d', meaning: 'opOlder', spam: true },
  { op: 'checklist:', example: 'checklist:flag', meaning: 'opChecklist' },
  { op: 'check.', example: 'check.cdl:pass', meaning: 'opCheck' },
  { op: 'f.', example: 'f.years:>=2', meaning: 'opField' },
  { op: 'has:', example: 'has:issues', meaning: 'opHas' },
]

/** What the list knows when it reads the box. `undefined` means still loading. */
export interface SearchContext {
  isSpam: boolean
  funnels: readonly FunnelRecord[] | undefined
  /** The funnel chosen in the top bar; the list follows it unless `funnel:` says otherwise. */
  selectedFunnelId: number | undefined
  /** The stages of `funnelInView`'s funnel. */
  stages?: readonly StageRecord[] | undefined
  /** The fields and checklist of the funnel in view; `null` when they could not load, so the server judges. */
  fields?: readonly FieldDefinition[] | null | undefined
  checklist?: readonly ChecklistItem[] | null | undefined
  now?: Date | undefined
}

export interface SearchChip {
  start: number
  end: number
  label: string
  /** Set when this piece is a mistake; the query is then not run. */
  error?: string | undefined
}

export interface ResolvedSearch {
  query: Partial<LeadQuery>
  chips: SearchChip[]
  errors: string[]
  /** Something it needs (stages, fields) is still loading; nothing to run yet. */
  pending: boolean
}

export interface FunnelInView {
  /** The funnel the list reads, or undefined across all of them (or in spam). */
  funnelId: number | undefined
  /** `funnel:` was given; its token, for the chip. */
  token?: SearchToken | undefined
  error?: string | undefined
}

const SPAN = /^(\d{1,5})([hdw])$/i
const HOURS = { h: 1, d: 24, w: 168 } as const

function parseSpan(value: string): number | undefined {
  const match = SPAN.exec(value)
  if (match === null) return undefined
  const hours = Number(match[1]) * HOURS[match[2]!.toLowerCase() as keyof typeof HOURS]
  return hours >= 1 && hours <= MAX_TIMER_HOURS ? hours : undefined
}

function spanWords(value: string): string {
  const match = SPAN.exec(value)!
  const unit = ({ h: 'hours', d: 'days', w: 'weeks' } as const)[match[2]!.toLowerCase() as 'h' | 'd' | 'w']
  return translate('search', unit, { count: Number(match[1]) })
}

/**
 * Whether `value` is a real `YYYY-MM-DD` calendar day. `after:` and `before:`
 * send the day itself, and the server reads it as that whole day on the
 * business's clock (ADR-0017's time zone), as REST and MCP callers get: the
 * reader's own zone would make one shared view list different leads for
 * different people.
 */
function isCalendarDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])]
  const date = new Date(Date.UTC(year, month, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
}

/** What a field of each type takes, finishing a sentence that starts with its label. */
const TYPE_NEED_KEYS: Record<FieldDefinition['type'], TranslationKey<'search'>> = {
  text: 'needTextType',
  select: 'needChoice',
  multi_select: 'needChoice',
  number: 'needNumber',
  date: 'needDate',
  boolean: 'needBool',
}
const typeNeeds = (type: FieldDefinition['type']) => translate('search', TYPE_NEED_KEYS[type])

/**
 * A field value as the server reads it for the field's type
 * (packages/server/src/leads/routes.ts, fieldOperand); undefined when the
 * server would refuse it. Checked here so the box names the mistake instead
 * of the list showing a 400 — ADR-0022.
 */
function valueOfType(type: FieldDefinition['type'], value: string): string | undefined {
  switch (type) {
    case 'number':
      return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(value) ? value : undefined
    case 'boolean': {
      const lower = value.toLowerCase()
      return lower === 'true' || lower === 'false' ? lower : undefined
    }
    case 'date':
      return isCalendarDay(value) ? value : undefined
    default:
      return value
  }
}

/**
 * Whether a choice field offers `value`, by an option's value or label, any
 * case, as the server reads it (packages/server/src/fields/service.ts,
 * matchOption). The server refuses a choice the field does not offer.
 */
function offersChoice(definition: FieldDefinition, value: string): boolean {
  const wanted = value.trim().toLowerCase()
  return definition.options.some((option) => option.value.toLowerCase() === wanted || option.label.toLowerCase() === wanted)
}

/** Why a `>=`/`<=` bound does not suit the field, or undefined when it does. */
function boundMistake(definition: FieldDefinition | null, label: string, bound: string): string | undefined {
  if (definition === null) return undefined
  if (definition.type !== 'number' && definition.type !== 'date') {
    return translate('search', 'noBound', { label })
  }
  return valueOfType(definition.type, bound) === undefined ? `${label} ${typeNeeds(definition.type)}` : undefined
}

function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0
}

/**
 * Which funnel the list reads: `funnel:` if given, else the top bar's. Only
 * one instance with several funnels has a choice to make; spam has none.
 */
export function funnelInView(tokens: readonly SearchToken[], context: SearchContext): FunnelInView {
  if (context.isSpam) return { funnelId: undefined }
  const multi = (context.funnels?.length ?? 0) > 1
  const fallback = multi ? context.selectedFunnelId : undefined
  const token = tokens.find((candidate) => candidate.op === 'funnel')
  if (token === undefined) return { funnelId: fallback }
  if (sameName(token.value, 'all')) return { funnelId: undefined, token }
  if (context.funnels === undefined) return { funnelId: fallback, token }
  const funnel = context.funnels.find((candidate) => sameName(candidate.name, token.value))
  if (funnel === undefined) {
    return { funnelId: fallback, token, error: translate('search', 'noFunnel', { value: token.value }) }
  }
  return { funnelId: multi ? funnel.id : undefined, token }
}

function suggestOp(op: string): string | undefined {
  const names = [...Object.keys(OPERATORS), 'f.<key>', 'check.<key>']
  return names.find((name) => name.startsWith(op.slice(0, 3)) || op.startsWith(name.slice(0, 3)))
}

/** Reads the box into a query, a chip per operator, and any mistakes — ADR-0022. */
export function resolveSearch(text: string, context: SearchContext): ResolvedSearch {
  const tokens = tokenize(text)
  const query: Partial<LeadQuery> = {}
  const chips: SearchChip[] = []
  const errors: string[] = []
  const words: string[] = []
  const filled = new Map<string, string>()
  const fieldFilters: FieldFilter[] = []
  const fieldSlots = new Set<string>()
  const checks: { key: string; result: (typeof CHECKLIST_RESULTS)[number] }[] = []
  let pending = false
  const now = context.now ?? new Date()

  const inView = funnelInView(tokens, context)
  const oneFunnel = context.isSpam ? false : inView.funnelId !== undefined || (context.funnels?.length ?? 0) <= 1
  const funnelName =
    context.funnels?.find((funnel) => funnel.id === inView.funnelId)?.name ?? context.funnels?.[0]?.name ??
    translate('search', 'thisFunnel')

  function chip(token: SearchToken, label: string, error?: string) {
    chips.push({ start: token.start, end: token.end, label, error })
    if (error !== undefined) errors.push(error)
  }

  function needsOneFunnel(token: SearchToken, what: string): boolean {
    if (oneFunnel) return true
    chip(token, what, translate('search', 'needsOneFunnel', { what }))
    return false
  }

  function field(token: SearchToken, key: string): FieldDefinition | null | undefined {
    if (context.fields === null) return null
    if (context.fields === undefined) {
      pending = true
      return undefined
    }
    const found = context.fields.find((candidate) => candidate.key === key)
    if (found === undefined) chip(token, `f.${key}`, translate('search', 'noFieldKey', { funnel: funnelName, key }))
    return found
  }

  for (const token of tokens) {
    const { op } = token
    if (op === undefined) {
      if (token.value !== '') words.push(token.value)
      continue
    }
    const value = token.value.trim()
    // `stage:` with nothing after it is still being typed: neither a filter nor a mistake.
    if (value === '' && !token.quoted) continue
    const display = `${op}${token.cmp ?? ':'}${token.quoted ? `"${token.value}"` : token.value}`

    // Typed fields and checklist items carry their key in the operator name.
    if (op.startsWith('f.') || op.startsWith('check.')) {
      const isField = op.startsWith('f.')
      const key = op.slice(isField ? 2 : 6)
      if (context.isSpam) {
        chip(token, display, translate('search', 'notInSpam', { display }))
        continue
      }
      if (!FIELD_KEY_PATTERN.test(key)) {
        chip(token, display, translate('search', isField ? 'notFieldKey' : 'notChecklistKey', { key }))
        continue
      }
      if (!needsOneFunnel(token, display)) continue
      if (value === '') {
        chip(token, display, translate('search', 'needsValue', { display }))
        continue
      }
      if (!isField) {
        if (token.cmp !== ':' || !(CHECKLIST_RESULTS as readonly string[]).includes(value.toLowerCase())) {
          chip(token, display, translate('search', 'checkResult'))
          continue
        }
        if (context.checklist === undefined) {
          pending = true
          continue
        }
        const item = context.checklist?.find((candidate) => candidate.key === key)
        if (context.checklist !== null && item === undefined) {
          chip(token, display, translate('search', 'noCheckItem', { funnel: funnelName, key }))
          continue
        }
        if (checks.some((check) => check.key === key)) {
          chip(token, display, translate('search', 'checkTwice', { key }))
          continue
        }
        const result = value.toLowerCase() as (typeof CHECKLIST_RESULTS)[number]
        checks.push({ key, result })
        chip(token, translate('search', 'checkChip', { key, result }))
        continue
      }
      const definition = field(token, key)
      if (definition === undefined) continue
      const label = definition?.label ?? key
      let filter: FieldFilter
      let described: string
      let slot = key
      if (token.cmp === '>=' || token.cmp === '<=' || value.startsWith('>=') || value.startsWith('<=')) {
        const cmp = token.cmp === ':' ? (value.slice(0, 2) as '>=' | '<=') : token.cmp!
        const bound = token.cmp === ':' ? value.slice(2).trim() : value
        if (bound === '') {
          chip(token, display, translate('search', 'needsValue', { display }))
          continue
        }
        const wrong = boundMistake(definition, label, bound)
        if (wrong !== undefined) {
          chip(token, display, wrong)
          continue
        }
        filter = cmp === '>=' ? { key, gte: bound } : { key, lte: bound }
        slot = `${key}${cmp}`
        described = `${label} ${cmp === '>=' ? '≥' : '≤'} ${bound}`
      } else if (!token.quoted && value.includes(',')) {
        const options = value
          .split(',')
          .map((option) => option.trim())
          .filter((option) => option !== '')
        if (definition !== null && definition.type !== 'select' && definition.type !== 'multi_select') {
          chip(token, display, translate('search', 'oneValue', { label }))
          continue
        }
        const unknown = definition === null ? undefined : options.find((option) => !offersChoice(definition, option))
        if (unknown !== undefined) {
          chip(token, display, translate('search', 'noChoice', { label, value: unknown }))
          continue
        }
        filter = { key, in: options }
        described = translate('search', 'isOneOf', { label, options: options.join(translate('search', 'or')) })
      } else {
        const typed = definition === null ? value : valueOfType(definition.type, value)
        if (typed === undefined) {
          chip(token, display, `${label} ${typeNeeds(definition!.type)}`)
          continue
        }
        if (definition !== null && (definition.type === 'select' || definition.type === 'multi_select') && !offersChoice(definition, value)) {
          chip(token, display, translate('search', 'noChoice', { label, value }))
          continue
        }
        filter = { key, equals: typed }
        described = `${label}: ${value}`
      }
      if (fieldSlots.has(slot)) {
        chip(token, display, translate('search', 'fieldTwice', { key }))
        continue
      }
      fieldSlots.add(slot)
      fieldFilters.push(filter)
      chip(token, described)
      continue
    }

    const kind = OPERATORS[op]
    if (kind === undefined) {
      const near = suggestOp(op)
      chip(
        token,
        display,
        translate('search', 'noFilter', {
          op,
          near: near === undefined ? '' : translate('search', 'didYouMean', { near }),
        }),
      )
      continue
    }
    if (token.cmp !== ':') {
      chip(token, display, translate('search', 'takesForm', { op }))
      continue
    }
    if (value === '') {
      chip(token, display, translate('search', 'opNeedsValue', { op }))
      continue
    }
    const datesOnly = ['after', 'before', 'newer', 'older'].includes(kind)
    if (context.isSpam && !datesOnly) {
      chip(token, display, translate('search', 'spamOnlyDates', { op }))
      continue
    }
    const slot = SLOT[kind]
    if (slot !== undefined) {
      const earlier = filled.get(slot)
      if (earlier !== undefined) {
        chip(token, display, translate('search', 'keepOne', { earlier, op }))
        continue
      }
      filled.set(slot, op)
    }

    switch (kind) {
      case 'funnel': {
        if (inView.error !== undefined) chip(token, display, inView.error)
        else if (context.funnels === undefined) pending = true
        else {
          const all = inView.funnelId === undefined && sameName(value, 'all')
          chip(token, all ? translate('search', 'allFunnels') : translate('search', 'funnelChip', { value }))
        }
        break
      }
      case 'stage': {
        if (!needsOneFunnel(token, display)) break
        if (context.stages === undefined) {
          pending = true
          break
        }
        const stage = context.stages.find((candidate) => sameName(candidate.name, value))
        if (stage === undefined) {
          chip(token, display, translate('search', 'noStage', { funnel: funnelName, value }))
          break
        }
        query.stageId = stage.id
        chip(token, translate('search', 'stageChip', { name: stage.name }))
        break
      }
      case 'form': {
        if (context.funnels === undefined) {
          pending = true
          break
        }
        const forms = context.funnels
          .filter((funnel) => inView.funnelId === undefined || funnel.id === inView.funnelId)
          .flatMap((funnel) => funnel.forms)
          .filter((form) => sameName(form.name, value))
        if (forms.length === 0) chip(token, display, translate('search', 'noForm', { value }))
        else if (forms.length > 1) chip(token, display, translate('search', 'severalForms', { value }))
        else {
          query.formId = forms[0]!.id
          chip(token, translate('search', 'formChip', { name: forms[0]!.name }))
        }
        break
      }
      case 'utmSource':
      case 'utmMedium':
      case 'utmCampaign': {
        if (value.length > MAX_UTM_LENGTH) {
          chip(token, display, translate('search', 'utmMax', { op, max: MAX_UTM_LENGTH }))
          break
        }
        query[kind] = value
        const nameKey = ({ utmSource: 'adSource', utmMedium: 'adMedium', utmCampaign: 'campaign' } as const)[kind]
        const name = translate('search', nameKey)
        chip(token, translate('search', 'utmChip', { name, value }))
        break
      }
      case 'after':
      case 'before': {
        if (!isCalendarDay(value)) {
          chip(token, display, translate('search', 'dateForm', { op }))
          break
        }
        if (kind === 'after') query.createdAfter = value
        else query.createdBefore = value
        chip(token, translate('search', kind === 'after' ? 'afterChip' : 'beforeChip', { value }))
        break
      }
      case 'newer':
      case 'older':
      case 'inStage':
      case 'noContact':
      case 'noReply': {
        const hours = parseSpan(value)
        if (hours === undefined) {
          chip(token, display, translate('search', 'spanForm', { op }))
          break
        }
        const span = spanWords(value)
        if (kind === 'newer') {
          query.createdAfter = new Date(now.getTime() - hours * 3_600_000).toISOString()
          chip(token, translate('search', 'newerChip', { span }))
        } else if (kind === 'older') {
          query.createdBefore = new Date(now.getTime() - hours * 3_600_000).toISOString()
          chip(token, translate('search', 'olderChip', { span }))
        } else if (kind === 'inStage') {
          query.inStageOver = hours
          chip(token, translate('search', 'inStageChip', { span }))
        } else if (kind === 'noContact') {
          query.noContactOver = hours
          chip(token, translate('search', 'noContactChip', { span }))
        } else {
          query.noReplyOver = hours
          chip(token, translate('search', 'noReplyChip', { span }))
        }
        break
      }
      case 'next': {
        const next = value.toLowerCase()
        if (!(NEXT_STEP_FILTERS as readonly string[]).includes(next)) {
          chip(token, display, translate('search', 'nextForm'))
          break
        }
        query.nextStep = next as LeadQuery['nextStep']
        chip(
          token,
          translate('search', NEXT_CHIPS[next as keyof typeof NEXT_CHIPS]),
        )
        break
      }
      case 'checklist': {
        const status = value.toLowerCase()
        if (!(CHECKLIST_STATUSES as readonly string[]).includes(status)) {
          chip(token, display, translate('search', 'checklistForm'))
          break
        }
        query.checklist = status as LeadQuery['checklist']
        chip(token, translate('search', 'checklistChip', { status }))
        break
      }
      case 'has':
      case 'no': {
        const target = value.toLowerCase()
        if (target === 'issues') {
          if (filled.has('issues')) {
            chip(token, display, translate('search', 'issuesTwice'))
            break
          }
          filled.set('issues', op)
          query.fieldIssues = kind === 'has'
          chip(token, translate('search', kind === 'has' ? 'issuesHas' : 'issuesNo'))
          break
        }
        if (!target.startsWith('f.')) {
          chip(token, display, translate('search', 'hasForm', { op }))
          break
        }
        const key = target.slice(2)
        if (!FIELD_KEY_PATTERN.test(key)) {
          chip(token, display, translate('search', 'notFieldKey', { key }))
          break
        }
        if (!needsOneFunnel(token, display)) break
        const definition = field(token, key)
        if (definition === undefined) break
        if (fieldSlots.has(`${key}?`)) {
          chip(token, display, translate('search', 'hasTwice', { key }))
          break
        }
        fieldSlots.add(`${key}?`)
        fieldFilters.push({ key, empty: kind === 'no' })
        const label = definition?.label ?? key
        chip(token, translate('search', kind === 'has' ? 'filledChip' : 'emptyChip', { label }))
        break
      }
    }
  }

  if (words.length > 0) query.search = words.join(' ')
  if (fieldFilters.length > 0) query.fields = fieldFilters
  if (checks.length > 0) query.checks = checks
  if (!context.isSpam && (context.funnels?.length ?? 0) > 1) query.funnelId = inView.funnelId
  // A funnel that does not resolve leaves the list where it was, but still a mistake.
  if (inView.error !== undefined && !errors.includes(inView.error)) errors.push(inView.error)
  return { query, chips, errors, pending }
}

export interface Suggestion {
  /** What replaces the token being typed. */
  insert: string
  label: string
  hint?: string | undefined
}

export interface SuggestionList {
  start: number
  end: number
  items: Suggestion[]
}

const NEXT_CHIPS = { due: 'nextDue', overdue: 'nextOverdue', set: 'nextSet', none: 'nextNone' } as const

const VALUES: Record<string, readonly { value: string; hint: TranslationKey<'search'> | '' }[]> = {
  next: [
    { value: 'due', hint: 'hDue' },
    { value: 'overdue', hint: 'hOverdue' },
    { value: 'set', hint: 'hSet' },
    { value: 'none', hint: 'hNone' },
  ],
  checklist: CHECKLIST_STATUSES.map((value) => ({ value, hint: '' })),
  'no-contact': [
    { value: '24h', hint: '' },
    { value: '2d', hint: '' },
    { value: '1w', hint: '' },
  ],
  'no-reply': [
    { value: '2d', hint: '' },
    { value: '1w', hint: '' },
  ],
  'in-stage': [
    { value: '2d', hint: '' },
    { value: '1w', hint: '' },
  ],
  newer: [
    { value: '1d', hint: '' },
    { value: '7d', hint: '' },
    { value: '30d', hint: '' },
  ],
  older: [
    { value: '7d', hint: '' },
    { value: '30d', hint: '' },
  ],
}

const MAX_SUGGESTIONS = 8

/**
 * What to offer for the token the caret is at the end of: operator names while
 * a bare word is typed, values once `name:` is.
 */
export function suggest(text: string, caret: number, context: SearchContext): SuggestionList | undefined {
  const token = tokenize(text.slice(0, caret)).at(-1)
  if (token === undefined || token.end !== caret) return undefined
  // A quoted value whose closing quote is typed is finished.
  if (token.quoted && (text.slice(token.start, caret).match(/"/g)?.length ?? 0) >= 2) return undefined
  const items: Suggestion[] = []
  const lower = token.value.toLowerCase()
  const fieldKeys = context.fields ?? []
  const checklistKeys = context.checklist ?? []

  if (token.op === undefined) {
    // One letter is too little to guess from: most names start with one.
    if (token.quoted || lower.length < 2) return undefined
    const ops = OPERATOR_HELP.filter((entry) => !context.isSpam || entry.spam === true)
    for (const entry of ops) {
      if (entry.op.startsWith(lower) && entry.op !== lower) {
        items.push({ insert: entry.op, label: entry.op, hint: translate('search', entry.meaning) })
      }
    }
    if (!context.isSpam && lower.startsWith('f.')) {
      for (const definition of fieldKeys) {
        const op = `f.${definition.key}:`
        if (op.startsWith(lower)) items.push({ insert: op, label: op, hint: definition.label })
      }
    }
    if (!context.isSpam && lower.startsWith('check.')) {
      for (const item of checklistKeys) {
        const op = `check.${item.key}:`
        if (op.startsWith(lower)) items.push({ insert: op, label: op, hint: item.question })
      }
    }
    return items.length === 0 ? undefined : { start: token.start, end: token.end, items: items.slice(0, MAX_SUGGESTIONS) }
  }

  const prefix = `${token.op}${token.cmp ?? ':'}`
  const add = (value: string, hint?: string) => {
    if (value.toLowerCase().includes(lower) && value.toLowerCase() !== lower) {
      items.push({ insert: `${prefix}${quoteValue(value)}`, label: value, hint })
    }
  }
  const op = token.op
  if (op === 'funnel') {
    add('all', translate('search', 'everyFunnel'))
    for (const funnel of context.funnels ?? []) add(funnel.name)
  } else if (op === 'stage') {
    for (const stage of context.stages ?? []) add(stage.name)
  } else if (op === 'form') {
    const inView = funnelInView(tokenize(text), context).funnelId
    for (const funnel of context.funnels ?? []) {
      if (inView === undefined || funnel.id === inView) for (const form of funnel.forms) add(form.name)
    }
  } else if (op === 'has' || op === 'no') {
    if (op === 'has') add('issues', translate('search', 'issueHint'))
    for (const definition of fieldKeys) add(`f.${definition.key}`, definition.label)
  } else if (op.startsWith('check.')) {
    for (const result of CHECKLIST_RESULTS) add(result)
  } else if (op.startsWith('f.')) {
    const definition = fieldKeys.find((candidate) => `f.${candidate.key}` === op)
    if (definition?.type === 'boolean') {
      add('true')
      add('false')
    }
    for (const option of definition?.options ?? []) add(option.value, option.label)
  } else {
    for (const entry of VALUES[op] ?? []) {
      add(entry.value, entry.hint === '' ? undefined : translate('search', entry.hint))
    }
  }
  return items.length === 0 ? undefined : { start: token.start, end: token.end, items: items.slice(0, MAX_SUGGESTIONS) }
}
