// Bounds the server enforces, so a client can stop a value before sending it.
// Each mirrors a constant in packages/server/src; the server stays the
// authority and refuses anything past them regardless.

/** packages/server/src/leads/service.ts */
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 200
export const MAX_SEARCH_LENGTH = 256
export const MAX_NOTE_LENGTH = 5_000
export const MAX_CONTACT_FIELD_LENGTH = 200
export const MAX_EMAIL_LENGTH = 254
export const MAX_DETAIL_KEY_LENGTH = 100
export const MAX_DETAILS_BYTES = 32_000
/** How a note says the lead was reached; a note with one is a contact — ADR-0014. */
export const CONTACT_KINDS = ['call', 'email', 'text', 'meeting'] as const
export type ContactKind = (typeof CONTACT_KINDS)[number]
/** How far ahead of the server's clock a contact's `contactedAt` may be and still count as now. */
export const CONTACTED_AT_SKEW_MS = 60_000
/** The ceiling on the `inStageOver` / `noContactOver` filters, in hours. */
export const MAX_TIMER_HOURS = 8_760
/** Every type a lead's timeline holds. */
export const LEAD_EVENT_TYPES = [
  'created',
  'stage_changed',
  'note_added',
  'email_sent',
  'details_changed',
  'attachment_added',
  'attachment_removed',
  'fields_changed',
  'checklist_updated',
  'next_step_changed',
  'message_sent',
  'message_failed',
  'message_received',
  'message_drafted',
  'channel_opt_out',
  'sequence_started',
  'sequence_step',
  'sequence_stopped',
  'booking_created',
  'booking_cancelled',
  'site_visited',
  'chat_started',
  'portal_answered',
] as const
export type LeadEventType = (typeof LEAD_EVENT_TYPES)[number]
/** The orders the lead list offers. */
export const LEAD_SORTS = ['created', 'stageEntered', 'lastContact', 'lastReply', 'nextStep'] as const
export type LeadSort = (typeof LEAD_SORTS)[number]

/** packages/server/src/leads/next-step.ts — a lead's next step, ADR-0017. */
export const MAX_NEXT_STEP_NOTE_LENGTH = 200
/** How far from today, either way, a next step may be. */
export const MAX_NEXT_STEP_YEARS = 10
/** The lead list's `nextStep` filter: overdue, due (today or overdue), any set, none. */
export const NEXT_STEP_FILTERS = ['overdue', 'due', 'set', 'none'] as const
export type NextStepFilter = (typeof NEXT_STEP_FILTERS)[number]

/** A lead's whole `fieldValues`, serialized. */
export const MAX_FIELD_VALUES_BYTES = 256_000
/** packages/server/src/intake/attribution.ts: a UTM value, and so a `utmSource`-style filter — ADR-0018. */
export const MAX_UTM_LENGTH = 200

/** packages/server/src/fields/service.ts — typed fields a funnel defines, ADR-0014. */
export const FIELD_TYPES = ['text', 'number', 'date', 'boolean', 'select', 'multi_select'] as const
export type FieldType = (typeof FIELD_TYPES)[number]
export const MAX_FIELDS = 100
export const MAX_SELECT_OPTIONS = 100
export const MAX_OPTION_LENGTH = 100
/** A field's label, and a `text` value. */
export const MAX_FIELD_TEXT_LENGTH = 2_000
export const MAX_INTAKE_KEYS = 20
export const MAX_INTAKE_KEY_LENGTH = 100
/** What a field key must look like: what filters and the API address it by. */
export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/** Screening checklists — ADR-0014. Item keys follow FIELD_KEY_PATTERN. */
export const MAX_CHECKLIST_ITEMS = 100
/** A question, and an answer. */
export const MAX_CHECKLIST_TEXT_LENGTH = 2_000
export const MAX_CHECKLIST_BYTES = 512_000
/** One item's result on a lead. */
export const CHECKLIST_RESULTS = ['pass', 'flag', 'unknown'] as const
export type ChecklistResult = (typeof CHECKLIST_RESULTS)[number]
/** The overall result, derived: `none` when the funnel has no items. */
export const CHECKLIST_STATUSES = ['pass', 'flag', 'pending', 'none'] as const
export type ChecklistStatus = (typeof CHECKLIST_STATUSES)[number]

/** Stage rules — packages/server/src/rules/service.ts and answers.ts, ADR-0014 and ADR-0016. */
export const RULE_CONDITIONS = ['time_in_stage', 'no_contact'] as const
export type RuleCondition = (typeof RULE_CONDITIONS)[number]
export const MAX_RULES = 20
/** `hours` is a whole number in 1..this: a year. */
export const MAX_RULE_HOURS = 8_760
/** Leads a preview lists; its `total` counts them all. */
export const RULE_PREVIEW_LIMIT = 200
/** Answer conditions one rule may hold. */
export const MAX_RULE_ANSWERS = 10
/** What a field answer condition may test. Which apply depends on the field's type — see FieldAnswer. */
export const FIELD_ANSWER_OPS = [
  'set',
  'empty',
  'eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'onOrBefore',
  'after',
  'onOrAfter',
  'in',
  'includes',
] as const
export type FieldAnswerOp = (typeof FIELD_ANSWER_OPS)[number]
/** The overall checklist results a rule may test; `none` describes the funnel, not the lead. */
export const CHECKLIST_ANSWER_STATUSES = ['pass', 'flag', 'pending'] as const

/** packages/server/src/leads/attachments.ts */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_FILENAME_LENGTH = 255

/** packages/server/src/stages/service.ts */
export const MAX_STAGE_NAME_LENGTH = 80

/** packages/server/src/funnels/service.ts */
export const MAX_FUNNEL_NAME_LENGTH = 80
export const MAX_NOTIFY_RECIPIENTS = 20

/** packages/server/src/email/settings.ts */
export const MAX_SETTINGS_NAME_LENGTH = 200

/** packages/server/src/messages/service.ts — ADR-0019 */
export const MAX_MESSAGE_SUBJECT_LENGTH = 200
export const MAX_MESSAGE_BODY_LENGTH = 20_000
export const MAX_MESSAGE_PAGE = 100

/** packages/server/src/leads/bulk.ts — bulk actions, ADR-0042 */
export const MAX_BULK_LEADS = 200
export const MAX_BULK_SUBJECT_LENGTH = 200
export const MAX_BULK_BODY_LENGTH = 10_000

/** packages/server/src/email/templates.ts */
export const MAX_TEMPLATE_SUBJECT_LENGTH = 500
export const MAX_TEMPLATE_BODY_LENGTH = 20_000
export const TEMPLATE_TRIGGERS = ['new_lead_notify', 'new_lead_ack'] as const
export type TemplateTrigger = (typeof TEMPLATE_TRIGGERS)[number]

/** packages/server/src/auth/api-keys.ts */
export const MAX_API_KEY_NAME_LENGTH = 80

/** packages/server/src/auth/credentials.ts */
export const MIN_PASSWORD_LENGTH = 12

/** packages/server/src/users/routes.ts */
export const MAX_PERSON_NAME_LENGTH = 200

/** packages/server/src/webhooks/service.ts */
export const MAX_WEBHOOKS = 50
export const MAX_WEBHOOK_URL_LENGTH = 2_000
export const MAX_AUTH_HEADER_NAME_LENGTH = 100
export const MAX_AUTH_HEADER_VALUE_LENGTH = 4_000

/** packages/server/src/conversions — ad-platform conversion tracking, ADR-0015 and ADR-0021. */
export const CONVERSION_PROVIDERS = ['meta', 'google'] as const
export type ConversionProvider = (typeof CONVERSION_PROVIDERS)[number]
/** The contact identifiers a connection may send, hashed — ADR-0023. */
export const CONVERSION_CONTACT_FIELDS = ['email', 'phone'] as const
export type ConversionContactField = (typeof CONVERSION_CONTACT_FIELDS)[number]
/** The intake keys a connection reads platform ids and consent from. */
export const MAX_CONVERSION_INTAKE_KEY_LENGTH = 100
/** packages/server/src/conversions/meta.ts — a Meta event name. */
export const MAX_META_EVENT_NAME_LENGTH = 100

/** packages/server/src/views/service.ts — saved views, ADR-0024. */
export const MAX_VIEW_NAME_LENGTH = 60
export const MAX_VIEW_QUERY_LENGTH = 1_000
/** Personal views per user, and shared views per instance. */
export const MAX_VIEWS = 50

/** packages/server/src/events/feed.ts */
export const CHANGE_TYPES = [
  'lead.created',
  'lead.updated',
  'lead.stage_changed',
  'lead.deleted',
  'funnel.changed',
  'lead.message',
  'lead.visited',
] as const
export type ChangeType = (typeof CHANGE_TYPES)[number]

/** packages/server/src/intake/payload.ts — the hidden field a form leaves empty; filled, the lead is spam. */
export const HONEYPOT_FIELD = '_hp'

/** packages/server/src/agent-events/catalog.ts — ADR-0043. */
export const AGENT_EVENT_NAMES = [
  'lead.created',
  'lead.stage_changed',
  'lead.message_received',
  'lead.booked',
  'lead.follow_up_due',
  'lead.went_quiet',
] as const
export type AgentEventName = (typeof AGENT_EVENT_NAMES)[number]
export const QUIET_DAYS = [3, 7, 14, 30] as const
export const DEFAULT_QUIET_DAYS = 7
