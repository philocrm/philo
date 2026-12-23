import type { AgentEventName, ChangeType, ChecklistResult, ChecklistStatus, ContactKind, ConversionContactField, ConversionProvider, FieldAnswerOp, FieldType, LeadEventType, LeadSort, NextStepFilter, RuleCondition } from './limits.ts'

// The REST shapes are the contract. Each one mirrors a response the server
// builds; a change on either side lands in the same PR.

/** Mirrors packages/server/src/leads/service.ts. */
export interface LeadRecord {
  id: number
  name: string | null
  email: string | null
  phone: string | null
  source: string | null
  formId: number | null
  /** The funnel the lead's current stage belongs to — ADR-0009. */
  funnelId: number
  stageId: number
  stageName: string
  isSpam: boolean
  /** The intake payload's non-reserved keys, as submitted — see ADR-0003. */
  fields: Record<string, unknown>
  /** Added after intake by users and agents — ADR-0008. */
  details: Record<string, unknown>
  /**
   * Typed values keyed by field key — ADR-0014. Read them against the funnel's
   * `FieldDefinition`s: a key it does not define, or a value that no longer
   * fits (a removed option), is an extra.
   */
  fieldValues: Record<string, unknown>
  /** Keys whose intake answer did not fit the field's type. */
  fieldIssues: string[]
  /** Where the lead came from, filled once at intake and never changed — ADR-0018. `{}` when nothing was captured. */
  attribution: Attribution
  /**
   * Screening results by checklist item key — ADR-0014. A key the funnel's
   * checklist no longer has is a result kept from a removed item.
   */
  checklist: Record<string, ChecklistEntry>
  /** Derived from the funnel's current items: `none` when it has no checklist. */
  checklistStatus: ChecklistStatus
  /** When the lead entered its current stage; time in stage is now minus this — ADR-0014. */
  stageEnteredAt: string
  /** The latest logged contact, or null if nobody has logged reaching the lead — ADR-0014. */
  lastContactAt: string | null
  /** The lead's latest email reply, or null — ADR-0019. Auto-replies do not count. */
  lastReplyAt: string | null
  /** What is promised to the lead next, or null — ADR-0017. */
  nextStep: NextStep | null
  createdAt: string
  updatedAt: string
}

/**
 * A lead's first touch — ADR-0018. Each key is present only when intake
 * captured a value for it; the same values are in `fields` as the site sent them.
 */
export interface Attribution {
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  utmTerm?: string
  utmContent?: string
  /** The referring site's hostname only. */
  referrerHost?: string
  /** The landing page's path, without query. */
  landingPath?: string
  fbclid?: string
  gclid?: string
  gbraid?: string
  wbraid?: string
  ttclid?: string
  liFatId?: string
}

/**
 * A lead's next step — ADR-0017. `at` is local to the instance's time zone:
 * `YYYY-MM-DD` for a day, `YYYY-MM-DDTHH:MM` for a time that day. `overdue`
 * and `due` are the server's reading of it against that zone's clock.
 */
export interface NextStep {
  at: string
  note: string | null
  /** A day-only step before today, or a timed step before now. */
  overdue: boolean
  /** Overdue, or on today. */
  due: boolean
}

/** Sets a next step (a note left out is cleared). `null` clears it. */
export type NextStepPatch = { at: string; note?: string | null | undefined } | null

export interface LeadEventRecord {
  id: number
  type: string
  payload: Record<string, unknown>
  /** `user:<id>`, `api_key:<id>`, `oauth:<client>` or `form:<id>`. */
  actor: string
  createdAt: string
}

/** A file on a lead. The bytes come from `leads.attachments.download`. */
export interface LeadAttachmentRecord {
  id: number
  filename: string
  contentType: string
  size: number
  sha256: string
  actor: string
  createdAt: string
}

export interface LeadDetail extends LeadRecord {
  events: LeadEventRecord[]
  attachments: LeadAttachmentRecord[]
  /**
   * Other leads with the same email or phone, newest first, at most 10 — the
   * repeat-applicant hint. Sent by `leads.get` only; never a merge.
   */
  related?: RelatedLead[]
}

/** Another lead with the same email or phone number — DESIGN.md (Repeat applicants). */
export interface RelatedLead {
  id: number
  name: string | null
  funnelId: number
  funnelName: string
  stageId: number
  stageName: string
  createdAt: string
  matchedOn: Array<'email' | 'phone'>
}

export interface LeadPage {
  leads: LeadRecord[]
  total: number
  limit: number
  offset: number
}

/** One page of a lead's timeline, newest first — ADR-0014. */
export interface LeadEventPage {
  events: LeadEventRecord[]
  total: number
  limit: number
  offset: number
}

export interface LeadEventQuery {
  /** Only these types. Left out or empty: every type. */
  types?: readonly LeadEventType[] | undefined
  limit?: number | undefined
  offset?: number | undefined
}

/** A note to add to a lead's timeline. */
export interface NewNote {
  note: string
  /** Set when the note records reaching the lead; it then moves `lastContactAt`. */
  contact?: ContactKind | undefined
  /**
   * When the contact happened, for one logged late: not in the future, not
   * before the lead was created. Only with `contact`. A `Date`, or an ISO
   * string with a zone, or a bare `YYYY-MM-DD` meaning some time that day.
   */
  contactedAt?: string | Date | undefined
  /** Set or clear the lead's next step in the same write — "called, call back Thursday". */
  nextStep?: NextStepPatch | undefined
}

export interface LeadQuery {
  /** Left out lists every funnel's leads. */
  funnelId?: number | undefined
  stageId?: number | undefined
  formId?: number | undefined
  /** The spam quarantine instead of the funnel. Defaults to false. */
  isSpam?: boolean | undefined
  search?: string | undefined
  /** Inclusive bounds; a date or a full timestamp. */
  createdAfter?: string | Date | undefined
  createdBefore?: string | Date | undefined
  /** In the current stage at least this many whole hours. */
  inStageOver?: number | undefined
  /** No contact logged for at least this many whole hours; never contacted counts as over. */
  noContactOver?: number | undefined
  /** No email reply for at least this many whole hours; never replied counts as over — ADR-0019. */
  noReplyOver?: number | undefined
  /** Typed-field conditions — ADR-0014. A key the funnel does not define is a 400. */
  fields?: readonly FieldFilter[] | undefined
  /** True: only leads with an intake answer that did not fit a field. */
  fieldIssues?: boolean | undefined
  /** The overall checklist result. */
  checklist?: ChecklistStatus | undefined
  /** Exact attribution matches, ignoring case — ADR-0018. At most 200 characters each. */
  utmSource?: string | undefined
  utmMedium?: string | undefined
  utmCampaign?: string | undefined
  /** One item's result; `unknown` also matches an item not yet answered. Narrows to the funnel like `fields`. */
  checks?: readonly { key: string; result: ChecklistResult }[] | undefined
  /** By next step — ADR-0017; read against the instance's time zone. */
  nextStep?: NextStepFilter | undefined
  /** Defaults to `created`. */
  sort?: LeadSort | undefined
  /** Sorts by this field's value instead of `sort`. */
  sortField?: string | undefined
  /**
   * Defaults to `desc`, except `nextStep`, which defaults to soonest first.
   * Leads with no value for the sort (never contacted, no next step) sort last
   * either way.
   */
  order?: 'asc' | 'desc' | undefined
  limit?: number | undefined
  offset?: number | undefined
}

/** A lead filed by hand rather than submitted through a form. Sends no email. */
export interface NewLead {
  name?: string | undefined
  email?: string | undefined
  phone?: string | undefined
  source?: string | undefined
  /** Left out with `stageId` too: the first stage of the default funnel. */
  funnelId?: number | undefined
  stageId?: number | undefined
  /** Answers as a form sends them; mapped onto the funnel's typed fields as intake's are. */
  fields?: Record<string, unknown> | undefined
  /** Typed values to start with; they win over what `fields` maps to. */
  fieldValues?: Record<string, FieldValue> | undefined
}

/** A field left out is unchanged; null clears it. */
export interface LeadContactPatch {
  name?: string | null | undefined
  email?: string | null | undefined
  phone?: string | null | undefined
}

/** Contact fields as in `LeadContactPatch`; `details` merges by key, and null removes one. */
export interface LeadPatch extends LeadContactPatch {
  details?: Record<string, unknown> | undefined
  /**
   * Merges by key: a value sets it (it must fit the field's type, or the call
   * fails with `invalid_field_value` naming the key), `null` clears it.
   */
  fieldValues?: Record<string, FieldValue | null> | undefined
  /**
   * Merges by item key: `{ result, answer? }` records a result (an `answer`
   * left out keeps the stored one), `null` removes it. An item the funnel's
   * checklist lacks fails with `invalid_checklist_item` naming the key.
   */
  checklist?: Record<string, ChecklistPatchEntry | null> | undefined
  /** Sets the next step, or clears it with `null` — ADR-0017. */
  nextStep?: NextStepPatch | undefined
}

export interface ChecklistPatchEntry {
  result: ChecklistResult
  answer?: string | null | undefined
}

/** One item's result on a lead. `by` is who recorded it, in the timeline's words. */
export interface ChecklistEntry {
  result: ChecklistResult
  answer: string | null
  at: string
  by: string
}

/** A screening checklist item a funnel defines — ADR-0014. Mirrors packages/server/src/checklist/service.ts. */
export interface ChecklistItem {
  id: number
  funnelId: number
  /** Fixed once created. */
  key: string
  question: string
  position: number
  createdAt: string
}

/**
 * One condition on a typed field — ADR-0016. Every type takes `set` and
 * `empty` (no `value`; a blank text or an empty list is empty). Beyond those:
 * `text` takes `eq` (exact); `number` takes `eq`, `gt`, `gte`, `lt`, `lte`;
 * `date` takes `eq`, `before`, `onOrBefore`, `after`, `onOrAfter` against a
 * `YYYY-MM-DD` day; `boolean` takes `eq`; `select` takes `in` and
 * `multi_select` takes `includes` (any of), both against a list of option
 * values. A stored value that does not fit its field never satisfies a
 * comparison.
 */
export interface FieldAnswer {
  field: string
  op: FieldAnswerOp
  value?: string | number | boolean | string[] | undefined
}

/** The overall checklist result — `pass`, `flag` or `pending` (`none` describes the funnel, not the lead). */
export interface ChecklistAnswer {
  checklist: Exclude<ChecklistStatus, 'none'>
}

/** One checklist item's result; `unknown` also matches an item with no result yet. */
export interface CheckAnswer {
  check: string
  result: ChecklistResult
}

export type AnswerCondition = FieldAnswer | ChecklistAnswer | CheckAnswer

/**
 * A stage rule — ADR-0014, amended by ADR-0016. A lead in `fromStageId` moves
 * to `toStageId` once every condition holds: the time condition, if any (after
 * `hours` in the stage for time_in_stage, or `hours` without contact counted
 * from the later of the last contact and the stage entry for no_contact), and
 * every one of `answers` (field values and checklist results). A rule with
 * no time condition moves a lead at the next sweep, within a minute. Created
 * disabled; enabled only against a preview's count.
 */
export interface StageRule {
  id: number
  funnelId: number
  fromStageId: number
  /** Null, with `hours`, when the rule tests only answers. */
  condition: RuleCondition | null
  hours: number | null
  answers: AnswerCondition[]
  /**
   * A visit condition: the lead viewed a page on your website whose path
   * starts with this since entering the stage. `/` is any page; null tests no
   * visit. Needs website tracking.
   */
  visitPath: string | null
  toStageId: number
  enabled: boolean
  createdAt: string
  actor: string
}

/** A rule must test something: a time condition, answers, a visit, or any mix. */
export interface NewStageRule {
  fromStageId: number
  /** Leave out, with `hours`, for a rule with no wait. */
  condition?: RuleCondition | null | undefined
  hours?: number | null | undefined
  answers?: AnswerCondition[] | undefined
  /** A path prefix such as `/pricing`, or `/` for any page. */
  visitPath?: string | null | undefined
  toStageId: number
}

/** An unsaved edit of a rule, to preview: any of what it tests. */
export type StageRuleDraft = { [K in keyof NewStageRule]?: NewStageRule[K] | undefined }

/**
 * `enabled: false` turns a rule off; turning one on is `rules.enable`. Changing
 * what an enabled rule tests needs `expectedCount`, the total a preview of the
 * edit showed.
 */
export interface StageRulePatch {
  fromStageId?: number | undefined
  /** `null` drops the time condition, and `hours` with it. */
  condition?: RuleCondition | null | undefined
  hours?: number | null | undefined
  /** Replaces the whole list. */
  answers?: AnswerCondition[] | undefined
  /** `null` drops the visit condition. */
  visitPath?: string | null | undefined
  toStageId?: number | undefined
  enabled?: false | undefined
  expectedCount?: number | undefined
}

/** Who a rule would move now. `leads` is the first RULE_PREVIEW_LIMIT, longest in the stage first. */
export interface StageRulePreview {
  total: number
  leads: { id: number; name: string | null; stageEnteredAt: string; lastContactAt: string | null }[]
}

/** A typed field's value as stored: text, a date as `YYYY-MM-DD`, an option value, or several. */
export type FieldValue = string | number | boolean | string[]

export interface FieldOption {
  value: string
  label: string
}

/** A typed field a funnel defines — ADR-0014. Mirrors packages/server/src/fields/service.ts. */
export interface FieldDefinition {
  id: number
  funnelId: number
  /** Fixed once created. What `fieldValues`, filters and sorts use. */
  key: string
  label: string
  /** Fixed once created. */
  type: FieldType
  /** Only `select` and `multi_select` have any. */
  options: FieldOption[]
  /** Intake form keys that fill it, first answered wins. */
  intakeKeys: string[]
  /** Never sent to a model — ADR-0033. */
  aiExcluded: boolean
  position: number
  createdAt: string
}

export interface NewField {
  key: string
  label: string
  type: FieldType
  /** A bare string is an option whose value is its label. */
  options?: (FieldOption | string)[] | undefined
  intakeKeys?: string[] | undefined
  aiExcluded?: boolean | undefined
}

/** `key` and `type` cannot change. */
export interface FieldPatch {
  label?: string | undefined
  options?: (FieldOption | string)[] | undefined
  intakeKeys?: string[] | undefined
  aiExcluded?: boolean | undefined
}

/** What "fill from intake answers" did. */
export interface FieldFillResult {
  filled: number
  issues: number
}

/**
 * A condition on a typed field. The list is narrowed to `funnelId`'s funnel
 * (or the default) whenever one is given.
 */
export type FieldFilter =
  | { key: string; equals: string | number | boolean }
  | { key: string; gte: string | number }
  | { key: string; lte: string | number }
  | { key: string; in: string[] }
  | { key: string; empty: boolean }

export interface StageRecord {
  id: number
  name: string
  position: number
  isTerminal: boolean
  /**
   * A typed field of this funnel the PWA asks for when a person moves a lead
   * in, or null. On a terminal stage it is the close reason. Rules, the API
   * and agents are never asked.
   */
  askFieldId: number | null
  /** What a lead sees on the portal while in this stage, or null for a neutral line — ADR-0041. */
  portalLabel: string | null
  portalMessage: string | null
  /** What the portal asks a lead here for while still missing — ADR-0041. */
  portalRequests: PortalRequests
  leadCount: number
}

/** A named file a stage asks a lead to send on the portal. */
export interface PortalFileRequest {
  /** Lowercase letters, digits and underscores; names the request in timeline events. */
  id: string
  label: string
  help: string | null
  accept: 'documents' | 'images' | 'any'
}

/** Field keys of the stage's own funnel, named files, and meeting types to offer. */
export interface PortalRequests {
  fields: string[]
  files: PortalFileRequest[]
  /** Meeting type ids offered as "Book a time" on the portal. */
  meetings: number[]
}

/** A lead's portal link — ADR-0041. */
export interface PortalLink {
  url: string
  expiresAt: string
  lastUsedAt: string | null
}

export interface PortalLinkState {
  /** Whether the portal is on; with it off, no link opens. */
  enabled: boolean
  link: PortalLink | null
}

/** An intake form of a funnel, with the URL a website posts to. */
export interface FunnelForm {
  id: number
  name: string
  formKey: string
  intakeUrl: string
  /** Philo serves a page for this form — ADR-0032. */
  hasPage: boolean
  /** The page's address, or null when the form has no definition. */
  pageUrl: string | null
}

/** One question on a form Philo serves — ADR-0032. */
export type FormQuestion = {
  /** A slug, stable; the answer's intake key for `text`, `file` and `consent`. */
  id: string
  label: string
  help?: string | null | undefined
  required?: boolean | undefined
  /** Shown only when an earlier yes/no or choice question has one of these answers. */
  showIf?: { question: string; answers: string[] } | null | undefined
} & (
  | { kind: 'contact'; contact: 'name' | 'email' | 'phone' }
  | { kind: 'field'; field: string }
  | { kind: 'text'; multiline?: boolean | undefined }
  | { kind: 'file'; accept?: 'documents' | 'images' | 'any' | undefined; maxFiles?: number | undefined }
  | { kind: 'consent' }
)

/** A form Philo serves at /f/{formKey} — ADR-0032. */
export interface FormDefinition {
  title: string
  intro?: string | null | undefined
  submitLabel?: string | undefined
  successMessage?: string | undefined
  redirectUrl?: string | null | undefined
  /** `#rrggbb`. */
  accent?: string | null | undefined
  questions: FormQuestion[]
}

/** An intake form, with its page's definition. */
export interface FormRecord {
  id: number
  name: string
  formKey: string
  funnelId: number
  intakeUrl: string
  pageUrl: string | null
  definition: FormDefinition | null
}

/**
 * Mirrors packages/server/src/funnels/routes.ts — ADR-0009. Each setting is an
 * override of the instance's: empty inherits it.
 */
export interface FunnelRecord {
  id: number
  name: string
  /** The funnel every call that names none acts on. */
  isDefault: boolean
  fromName: string
  /**
   * From address for this funnel's email. Empty inherits the instance's. The
   * mail provider has to allow sending as it.
   */
  fromAddress: string
  replyTo: string
  /** Empty: everyone who can sign in gets the new-lead notification. */
  notifyRecipients: string[]
  /**
   * Approve before send — ADR-0019: `off`; `agents`, where email an API key or
   * connector writes waits for a person; or `everyone`.
   */
  approval: 'off' | 'agents' | 'everyone'
  /** Every lead in the funnel, spam included: 0 means the funnel can be deleted. */
  leadCount: number
  /**
   * The part of `leadCount` in the spam quarantine. The lead list leaves those
   * out, so a funnel's list holds `leadCount - spamCount` leads.
   */
  spamCount: number
  forms: FunnelForm[]
  createdAt: string
}

/** Patch semantics: a key left out keeps its value; `""` or `[]` clears an override. */
export interface FunnelPatch {
  name?: string | undefined
  fromName?: string | undefined
  fromAddress?: string | undefined
  replyTo?: string | undefined
  notifyRecipients?: string[] | undefined
  approval?: 'off' | 'agents' | 'everyone' | undefined
}

/**
 * Mirrors packages/server/src/settings/routes.ts. There is no `smtpPassword`
 * and there is not meant to be one: the credential is write-only.
 */
export interface EmailSettings {
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  smtpUsername: string
  smtpPasswordSet: boolean
  fromName: string
  fromAddress: string
  replyTo: string
  /** The reply subdomain whose MX points at Philo — ADR-0020. Empty when unset. */
  replyDomain: string
  businessName: string
  /** The language of every page and email a lead sees — ADR-0040. */
  leadLanguage: Language
  /** Whether this instance's SMTP receiver is listening (`PHILO_SMTP_LISTEN`). Read only. */
  receiving: boolean
}

/** Patch semantics: a key left out keeps its stored value. */
export type EmailSettingsPatch = Partial<
  Omit<EmailSettings, 'smtpPasswordSet' | 'receiving'> & { smtpPassword: string }
>

/** Whether Philo's own AI can be used — ADR-0033. */
export interface AiStatus {
  /** An admin has turned it on and it has a model to ask. */
  enabled: boolean
  /** The server's operator locked it off (`PHILO_AI=off`); no setting turns it on. */
  locked: boolean
}

/**
 * The model endpoint — ADR-0033. Mirrors packages/server/src/settings/routes.ts.
 * The API key is write-only: `apiKeySet` says whether one is stored.
 */
export interface AiSettings {
  enabled: boolean
  /** An OpenAI-compatible base URL, such as `https://api.openai.com/v1` or `http://localhost:11434/v1`. */
  baseUrl: string
  model: string
  apiKeySet: boolean
  /** Calls a day for the whole instance. */
  dailyLimit: number
  /** Calls made so far today, in the business's time zone. Read only. */
  usedToday: number
}

/** An AI brief of one lead — ADR-0033. A proposal to read, never written onto the lead. */
export interface LeadBrief {
  text: string
  model: string
  createdAt: string
  /** The lead has changed since it was written. */
  stale: boolean
}

/** A value the model read for an empty field, and the words it read it from — ADR-0033. */
/** A chat channel the business has, and where one lead stands on it — ADR-0034. */
export interface LeadChannel {
  channel: string
  capabilities: {
    subject: boolean
    html: boolean
    attachments: boolean
    /** `lead_first`: the lead must start the chat (Telegram), from a start link. */
    firstContact: 'any' | 'lead_first'
    replyWindowHours: number | null
    templates: boolean
  }
  /** The lead's identity on it; null until they start a chat or a person files one. */
  address: string | null
  optedOut: boolean
}

export interface GatewaySettings {
  connected: boolean
  /** Where Philo posts outgoing messages. */
  url: string | null
  /** Where the gateway posts inbound ones, signed with the secret. */
  inboundUrl: string | null
}

export interface TelegramSettings {
  connected: boolean
  botUsername: string | null
}

/** A proposed next step — ADR-0033, roadmap 12.5. Set it with the lead's next-step update. */
export interface NextStepSuggestion {
  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, business time. */
  at: string
  note: string | null
  /** Why, in one sentence. */
  reason: string
}

export interface FieldSuggestion {
  field: string
  label: string
  value: FieldValue
  quote: string
}

/** Patch semantics. A new `baseUrl` clears the stored key unless `apiKey` is sent with it. */
export type AiSettingsPatch = Partial<Omit<AiSettings, 'apiKeySet' | 'usedToday'> & { apiKey: string }>

/**
 * Why a requested stage email is not going out — ADR-0019. Mirrors
 * packages/server/src/email/stage.ts.
 */
export type StageEmailSkip = 'not_requested' | 'unchanged' | 'no_template' | 'no_email' | 'not_configured' | 'spam'

/** What a move says about its stage email. */
export type StageEmailOutcome =
  | { status: 'sending'; to: string }
  /** Saved for a person to approve, where the funnel holds this caller's email — ADR-0019. */
  | { status: 'draft'; to: string }
  | { status: 'not_sent'; reason: StageEmailSkip }

/** A stage's email rendered for one lead, for the mover to read before sending. */
export interface StageEmailPreview {
  to: string
  subject: string
  /** HTML, as the template renders it. Frame it like a template preview. */
  body: string
  /** The plain-text part sent beside it — #175. */
  text: string
  /** Pass back as `emailHash` on the move, so only this exact email is sent. */
  hash: string
}

/** What to do to many leads at once — ADR-0042. Mirrors packages/server/src/leads/bulk.ts. */
export type BulkAction =
  | {
      type: 'move'
      stageId: number
      /** Send the stage's email to each lead it can go to. Default false. */
      sendEmail?: boolean | undefined
      /** One value for the field the stage asks for (ADR-0024), such as a close reason. */
      answer?: FieldValue | undefined
    }
  | {
      type: 'message'
      /** Both take the stage email placeholders, such as `{{lead.name}}`. */
      subject: string
      /** Plain text. */
      body: string
      /** Save drafts for a person to approve instead of sending. */
      draft?: boolean | undefined
    }

/** Why a bulk action leaves a lead alone. */
export type BulkSkip =
  | 'not_found'
  | 'spam'
  | 'unchanged'
  | 'no_email'
  | 'not_configured'
  | 'duplicate_email'
  | 'render_failed'

export interface BulkEmail {
  to: string
  subject: string
  text: string
  /** Saved for a person to approve rather than sent — ADR-0019. */
  draft: boolean
}

export interface BulkPreviewItem {
  leadId: number
  name: string | null
  /** Where the lead is now, or null when there is no such lead. */
  stage: { id: number; name: string; funnelId: number } | null
  /** Null when the lead is ready. */
  skipped: BulkSkip | null
  /** Pass back in `applyBulk`, so only what was shown happens. Null when skipped. */
  hash: string | null
  email: BulkEmail | null
  /** A move that asked for the stage's email: why this lead gets none. */
  emailSkipped: StageEmailSkip | null
  /** The move's `answer` overwrites a different one this lead has. */
  replacesAnswer: boolean
}

export interface BulkPreview {
  items: BulkPreviewItem[]
  ready: number
  skipped: number
  /** A move's target, and whether entering it starts automatic follow-ups — ADR-0035. */
  stage: { id: number; name: string; funnelId: number; isTerminal: boolean; startsSequence: boolean } | null
}

export interface BulkResultItem {
  leadId: number
  /** `changed`: no longer what the preview showed, so left alone. */
  status: 'done' | 'skipped' | 'changed' | 'failed'
  skipped: BulkSkip | null
  email: 'sending' | 'draft' | null
}

export interface BulkResult {
  results: BulkResultItem[]
  done: number
}

/** An email to (or, from 5.3, from) a lead — ADR-0019. Mirrors packages/server/src/messages/service.ts. */
export interface LeadMessage {
  id: number
  /** Null while an inbound message waits in the review queue. */
  leadId: number | null
  direction: 'out' | 'in'
  /**
   * Outbound: `draft` while it waits for a person's approval, `queued` until it
   * goes, `failed` after the last attempt. Inbound: `received` on a lead,
   * `unmatched` in the review queue.
   */
  status: 'draft' | 'queued' | 'sent' | 'failed' | 'received' | 'unmatched'
  /** `imported`: forwarded to the lead's address by the business, or uploaded as a .eml (5.5). */
  kind: 'composed' | 'stage_email' | 'reply' | 'imported'
  /** ADR-0034: `email`, or the chat channel that carried it (`telegram`, `webhook`, hosted ids). */
  channel: string
  from: string
  to: string
  subject: string
  /** Plain text. Inbound HTML is never kept. */
  bodyText: string
  /** A stage email's rendered HTML; null otherwise. Frame it like a template preview. */
  bodyHtml: string | null
  attempts: number
  lastError: string | null
  /** Inbound: an auto-reply or bulk mail, which does not count as a reply. */
  auto: boolean
  /**
   * Labels: `unverified` when the mail failed DMARC (ADR-0020); `unsplit` on a
   * forward Philo could not split into its messages, which moves no clock;
   * `sensitive` with its reasons (`id_number`, `birth_date`, `document`) on
   * inbound mail that looks like it holds them. A label only: nothing is hidden.
   */
  flags: string[]
  actor: string
  /** The person whose approval sent a draft (`user:<id>`), and when. */
  approvedBy: string | null
  approvedAt: string | null
  /**
   * A draft's subject and body, hashed; null once it is not a draft. Pass it
   * to `messages.approve`, so only the text that was read is sent.
   */
  draftHash: string | null
  createdAt: string
  sentAt: string | null
}

/** A message in the review queue, with leads whose email is the sender's. */
export interface UnmatchedMessage extends LeadMessage {
  suggestedLeadIds: number[]
  /** Files kept with the message; they become lead attachments when it is assigned. */
  attachments: HeldAttachment[]
}

/** A file held with a review-queue message. The bytes come from `messages.downloadAttachment`. */
export interface HeldAttachment {
  id: number
  filename: string
  contentType: string
  size: number
}

/** What a .eml upload filed — 5.5. */
export interface EmailImportResult {
  messages: LeadMessage[]
  /** Messages Philo already held, by Message-ID, so not stored again. */
  duplicates: number
  /** Attachments over the size or storage limit. */
  dropped: string[]
}

export interface UnmatchedMessagePage {
  messages: UnmatchedMessage[]
  nextBefore: number | null
}

export interface LeadMessagePage {
  messages: LeadMessage[]
  /** Pass as `before` for the next, older page; null when there is none. */
  nextBefore: number | null
}

/** A move, and what became of the stage email it asked for. */
export interface StageMove {
  lead: LeadDetail
  stageEmail: StageEmailOutcome
}

/** Mirrors the row shape in packages/server/src/email/templates.ts. */
export interface EmailTemplate {
  /** `new_lead_notify`, `new_lead_ack`, or `stage_changed:<stage id>`. */
  trigger: string
  subject: string
  body: string
  /**
   * The plain-text part's own Handlebars source, or null: the text part is
   * made from the rendered HTML, links kept as `label (url)` — #175.
   */
  textBody: string | null
  enabled: boolean
  updatedAt: string
}

export interface EmailTemplatePatch {
  subject?: string | undefined
  body?: string | undefined
  /** Null, or blank, goes back to text made from the HTML. */
  textBody?: string | null | undefined
  enabled?: boolean | undefined
}

/**
 * Unsaved source to render. `leadId` left out renders against the server's
 * built-in sample lead.
 */
export interface EmailTemplateDraft {
  subject?: string | undefined
  body?: string | undefined
  /** Left out: what is stored. Null: the text made from the HTML. */
  textBody?: string | null | undefined
  leadId?: number | undefined
}

export interface EmailTemplatePreview {
  subject: string
  body: string
  /** The plain-text part as it would be sent. */
  text: string
  /** True when `text` was made from the HTML, because there is no own text source. */
  textGenerated: boolean
  /** The body's source as text, variables intact: a starting point for an own text source. */
  generatedTextSource: string
  /** Null when the built-in sample lead was used. */
  leadId: number | null
}

/**
 * Mirrors packages/server/src/auth/api-key-routes.ts. No secret on it: the key
 * is handed back exactly once, by `apiKeys.create`.
 */
export interface ApiKeyRecord {
  id: number
  name: string
  keyPrefix: string
  createdAt: string
  lastUsedAt: string | null
}

/**
 * ADR-0012. A `user` works leads; an `admin` also configures the instance and
 * manages people. An admin can do everything a user can.
 */
export type Role = 'user' | 'admin'

export interface User {
  id: number
  email: string
  name: string | null
  role: Role
}

/** ADR-0012. `invited`: has not used their invite link yet; `no_access`: the IdP no longer grants a role. */
export type PersonStatus = 'active' | 'invited' | 'disabled' | 'no_access'

/** Someone on the instance — `GET /api/v1/users`. Every user may list them. */
export interface Person {
  id: number
  name: string | null
  email: string
  /** Null when an external IdP stopped granting one. */
  role: Role | null
  status: PersonStatus
}

/** `GET /api/v1/users`: the people, and what this instance lets an admin do about them. */
export interface PeopleList {
  users: Person[]
  /** True with the built-in IdP: admins invite people and issue reset links. */
  invites: boolean
  /** True when an external IdP's scopes decide roles, so Philo cannot change one. */
  rolesManagedByIdp: boolean
  /** Who has two-step sign-in on — ADR-0039. */
  secondFactorIds: number[]
}

/** A one-time link — shown once, single-use. */
export interface InviteResult {
  user: Person
  inviteUrl: string
  expiresAt: string
}

export interface ResetLink {
  resetUrl: string
  expiresAt: string
}

/** Your own account — `GET /api/v1/account`. */
export interface Account {
  id: number
  name: string | null
  email: string
  role: Role
  /** True with an external IdP: email and password live there. */
  managedByIdp: boolean
  /** Whether the daily follow-up digest reaches this person, by email and push — ADR-0017. */
  followUpDigest: boolean
  /** The language of your screens — ADR-0040. Null follows the browser. */
  language: Language | null
}

/** Changing an email needs `currentPassword` with the built-in IdP. */
export interface AccountPatch {
  name?: string | null
  email?: string
  currentPassword?: string
  /** Turn the daily follow-up digest on or off for yourself. */
  followUpDigest?: boolean
  /** Null goes back to following the browser. */
  language?: Language | null
}

/** The languages Philo speaks — ADR-0040. */
export type Language = 'en' | 'es'

/**
 * How a client should sign a person in — `GET /api/v1/auth/config`. The issuer
 * is Philo itself unless the operator pointed it at an external IdP.
 */
export interface AuthConfig {
  issuer: string
  /** The client id the PWA uses at that issuer. */
  clientId: string
  /** What to request. Always includes `openid`. */
  scope: string
  /**
   * RFC 8707 resource indicators to send with the request and the token
   * exchange. Empty unless the operator configured some for an external IdP.
   */
  resource: string[]
  /**
   * What an agent should ask the issuer for, space-separated — the MCP
   * endpoint advertises it. Absent from older servers, and from an external
   * IdP configured without the role scopes or an agent scope.
   */
  agentScope?: string
}

/**
 * What the PWA loads besides sign-in — `GET /api/v1/web/config`, public.
 * ADR-0013: the operator's host script, off unless the operator set one.
 */
export interface WebConfig {
  /** `PHILO_WEB_HOST_SCRIPT_URL`: an absolute URL or a path on the PWA's origin; null when there is none. */
  hostScriptUrl: string | null
  /** `PHILO_WEB_HOST_CONFIG`, verbatim: the host script's `ctx.config`. Public, so it holds no secrets. */
  hostConfig: Record<string, unknown>
  /** `PHILO_WEB_HOST_TOKEN_RESOURCES`: the only resources the host's `ctx.getToken` may ask for. */
  hostTokenResources: string[]
}

/** Whose a token is — `GET /api/v1/auth/principal`. */
export interface Principal {
  /** The user the credential acts for, with exactly their authority. */
  user: User
  /** What the credential may do: its user's role — ADR-0012. */
  role: Role
  /** How the timeline names this credential: `user:<id>`, `api_key:<id>` or `oauth:<client>`. */
  actor: string
  /** Where a person opens Philo, for a client that links into it. */
  appUrl: string
}

export interface VersionInfo {
  name: string
  version: string
}

/** A new lead on the in-app stream — `GET /api/v1/push/live`. The push payload's notification. */
export interface LiveNotification {
  title: string
  body: string
  /** Where a tap lands: the lead in the app. */
  navigate: string
  /** One per lead, so a repeat replaces the banner rather than stacking. */
  tag: string
}

/**
 * One change, as `GET /api/v1/events` streams it and a webhook receives it —
 * ADR-0010. Mirrors packages/server/src/events/feed.ts.
 */
export interface ChangeEvent {
  /** Unique per event: a retried webhook delivery repeats it. */
  id: string
  type: ChangeType
  occurredAt: string
  /**
   * Who made it, as the lead timeline names it: `user:<id>` (the person, from
   * the PWA), `api_key:<id>`, `oauth:<client_id>` (an agent or connector), or
   * `form:<form_key>` (an intake submission), `rule:<id>` (a stage rule), or
   * `system` (a reply the mail receiver filed by itself). A receiver that
   * writes back can skip its own changes by this.
   */
  actor: string
  /** For a moved lead, the funnel it is in now; `data.from` says where it was. */
  funnelId: number
  data: {
    /** Every lead event but `lead.deleted`, which carries only `leadId`. */
    lead?: LeadRecord
    leadId?: number
    from?: { id: number; name: string; funnelId: number }
    /**
     * `lead.message` only, beside `leadId`: a message that was received or
     * sent on the lead — ADR-0019. Metadata only; read the thread for the
     * subject, body and addresses.
     */
    message?: {
      id: number
      direction: 'in' | 'out'
      kind: 'composed' | 'stage_email' | 'reply' | 'imported'
      status: 'received' | 'sent'
      /** Inbound: an auto-reply or bulk mail. */
      auto: boolean
      /** When it was sent or received. */
      at: string
    }
  }
}

/** The last attempt to reach a webhook. */
export interface WebhookDelivery {
  at: string
  /** Null when there was no HTTP answer at all. */
  status: number | null
  ok: boolean
  error: string | null
}

/** Mirrors packages/server/src/webhooks/service.ts. The secret is only ever in `NewWebhookResult`. */
export interface WebhookRecord {
  id: number
  url: string
  /** Null: every funnel. */
  funnelId: number | null
  /** Empty: every type. */
  events: ChangeType[]
  /** The header sent beside the signature, by name only; null when there is none. */
  authHeaderName: string | null
  actor: string
  createdAt: string
  lastDelivery: WebhookDelivery | null
}

export interface NewWebhook {
  url: string
  /** Left out or null: every funnel. */
  funnelId?: number | null | undefined
  /** Left out or empty: every type. */
  events?: ChangeType[] | undefined
  /** Left out or null: none — receivers verify the signature. */
  authHeader?: WebhookAuthHeader | null | undefined
}

/**
 * A header sent as-is on every delivery, beside the signature, for a receiver
 * that authenticates by a static key — `Authorization: Bearer …`, `X-Api-Key: …`.
 * The value is never answered back.
 */
export interface WebhookAuthHeader {
  name: string
  value: string
}

/** Only the auth header can change; null removes it. */
export interface WebhookPatch {
  authHeader: WebhookAuthHeader | null
}

export interface NewWebhookResult {
  webhook: WebhookRecord
  /** Signs every delivery (`X-Philo-Signature`). Shown once; nothing stores it for you. */
  secret: string
}

/** A stage a conversion connection reports, and what the platform calls it. */
export interface ConversionStageEvent {
  stageId: number
  eventName: string
}

/** How the last call to the platform went. */
export interface ConversionOutcome {
  at: string
  /** Null when there was no HTTP answer at all. */
  status: number | null
  ok: boolean
  error: string | null
}

/**
 * A funnel's link to one ad platform account — ADR-0015. Mirrors
 * packages/server/src/conversions/service.ts. Credentials are never answered:
 * only whether there are any.
 */
export interface ConversionConnection {
  id: number
  funnelId: number
  provider: ConversionProvider
  enabled: boolean
  /**
   * The adapter's non-secret settings. Meta: `{ datasetId, testEventCode }`.
   * Google: `{ customerId, loginCustomerId, auth, clientId }`, `auth` being
   * `service_account` or `oauth` (sign in with the operator's OAuth client).
   */
  config: Record<string, unknown>
  hasSecret: boolean
  /** Who the credentials sign in as, where the platform has that (Google's service account or signed-in account). */
  credentialLabel: string | null
  stageEvents: ConversionStageEvent[]
  /** The adapter's id type to the intake key in `fields` that holds it. Meta: `lead_id`, `fbc`. Google: `gclid`, `gbraid`, `wbraid`. */
  clickIdKeys: Record<string, string>
  /** The contact identifiers sent, hashed — ADR-0023. Empty: platform ids only. */
  contactFields: ConversionContactField[]
  requirePlatformId: boolean
  /** Empty: not checked. */
  consentKey: string
  /** Empty: a phone written without `+` is not sent. */
  phoneCountryCode: string
  actor: string
  createdAt: string
  lastOutcome: ConversionOutcome | null
  sentSinceBoot: number
  skippedSinceBoot: number
}

/**
 * A connection's settings. On update a key left out keeps its value. A
 * connection is created off; turning it on needs credentials and a stage.
 * Changing the account in `config` clears stored credentials unless `secret`
 * comes with it. `eventName` left out names the event after the stage (Meta);
 * Google needs a conversion action ID for each stage.
 */
export interface ConversionConnectionInput {
  enabled?: boolean | undefined
  config?: Record<string, unknown> | undefined
  /**
   * Meta: `{ accessToken }`. Google: `{ serviceAccountKey }`, the key file's
   * JSON, or for a sign-in `{ clientSecret }` (the sign-in adds the refresh
   * token). Null clears it. Never answered back.
   */
  secret?: Record<string, unknown> | null | undefined
  stageEvents?: Array<{ stageId: number; eventName?: string | undefined }> | undefined
  clickIdKeys?: Record<string, string> | undefined
  contactFields?: ConversionContactField[] | undefined
  /** Before ADR-0023: true is `["email","phone"]`, false `[]`. Prefer `contactFields`. */
  sendContact?: boolean | undefined
  requirePlatformId?: boolean | undefined
  consentKey?: string | undefined
  phoneCountryCode?: string | undefined
}

/**
 * One entry on the opt-out list — ADR-0023. Mirrors
 * packages/server/src/conversions/suppressions.ts. A hash, never the address
 * or number itself.
 */
export interface ConversionSuppression {
  id: number
  kind: 'email' | 'phone'
  /** SHA-256 hex of the normalized email (Gmail rule applied) or the phone's E.164 digits. */
  hash: string
  actor: string
  createdAt: string
}

/**
 * What to put on the opt-out list: an email, a phone, or a lead's own email
 * and phone. A phone written without `+` needs `countryCode` unless a
 * connection has a `phoneCountryCode`.
 */
export type ConversionSuppressionInput =
  | { email: string; phone?: string | undefined; countryCode?: string | undefined }
  | { phone: string; email?: string | undefined; countryCode?: string | undefined }
  | { leadId: number; countryCode?: string | undefined }

/**
 * A saved view on the lead list — ADR-0024. Mirrors
 * packages/server/src/views/service.ts. `query` is the PWA's search box text
 * (ADR-0022); the server stores it and does not parse it.
 */
export interface SavedView {
  id: number
  name: string
  query: string
  sort: LeadSort | null
  order: 'asc' | 'desc' | null
  /** Shown to everyone; otherwise only to the user who saved it. */
  shared: boolean
  /** Who saved it; null once that user is gone. */
  createdBy: number | null
  /** Whether the caller may change or delete it: its owner, or for a shared view its creator or an admin. */
  canEdit: boolean
  /** Whether the caller saved it, and so may move it between personal and shared. */
  mine: boolean
  createdAt: string
  updatedAt: string
}

export interface SavedViewInput {
  name: string
  query?: string | undefined
  /** null: the list's default order. */
  sort?: LeadSort | null | undefined
  /** Needs a `sort`; null takes the sort's own default. */
  order?: 'asc' | 'desc' | null | undefined
  shared?: boolean | undefined
}

/** Where to send the browser for "Sign in with Google" — ADR-0021. */
export interface GoogleAuthorization {
  url: string
  /** Philo's callback, as the OAuth client must list it. */
  redirectUri: string
}

export interface NewConversionConnection extends ConversionConnectionInput {
  provider: ConversionProvider
}

/** The instance's clock — ADR-0017: the time zone next steps are due in. */
export interface ScheduleSettings {
  /** An IANA zone name; `UTC` until an admin sets one. */
  timezone: string
  /** The local hour, 0 to 23, the daily follow-up digest goes out. Default 8. */
  digestHour: number
}

/** Mirrors packages/server/src/reports/service.ts — ADR-0031. */
export type ReportBreakdown = 'form' | 'utm_source' | 'utm_medium' | 'utm_campaign' | 'platform'
/**
 * How each lead's credit is split — `lead` (the attribution it arrived with),
 * or `first_touch`, `last_touch` or `linear` across its website visits before
 * it became a lead (needs website tracking; a lead with none reads as `lead`).
 */
export type ReportModel = 'lead' | 'first_touch' | 'last_touch' | 'linear'

export interface FunnelReportQuery {
  /** `YYYY-MM-DD` in the business time zone, inclusive. Default: 89 days before `to`. */
  from?: string | undefined
  /** `YYYY-MM-DD` in the business time zone, inclusive. Default: today. At most 366 days after `from`. */
  to?: string | undefined
  /** A stage of this funnel: the breakdown then counts the leads that reached it. */
  target?: number | undefined
  /** Default `form`. */
  by?: ReportBreakdown | undefined
  /** Default `lead`. Ignored for `by: form`. */
  model?: ReportModel | undefined
}

export interface FunnelReportStage {
  id: number
  name: string
  isTerminal: boolean
  /** Cohort leads that have ever been in the stage. */
  reached: number
  /** `reached` over the cohort, 0 to 1. */
  reachedShare: number
  /** Cohort leads in the stage now. */
  current: number
  timeInStage: {
    finished: number
    medianSeconds: number | null
    p90Seconds: number | null
    open: number
    openMedianSeconds: number | null
  }
}

export interface FunnelReport {
  funnelId: number
  from: string
  to: string
  timezone: string
  generatedAt: string
  /** Leads created in the range that entered this funnel, spam left out. */
  leads: number
  /** ISO weeks (Monday start); `partial` when the range clips the week. */
  weeks: { start: string; leads: number; partial: boolean }[]
  stages: FunnelReportStage[]
  moves: { person: number; rule: number; agent: number; system: number }
  breakdown: {
    by: ReportBreakdown
    model: ReportModel
    target: { id: number; name: string } | null
    groups: { value: string; leads: number; reachedTarget: number | null; share: number | null }[]
  }
  closeReasons: {
    stageId: number
    stageName: string
    fieldId: number
    fieldKey: string
    fieldLabel: string
    counts: { value: string; leads: number }[]
  }[]
}

/** Mirrors packages/server/src/csv/import.ts — DESIGN.md (CSV import and export). */
export interface CsvImportResult {
  dryRun: boolean
  /** Rows that make (or, in a dry run, would make) a lead. */
  rows: number
  /** Leads made: 0 in a dry run, and 0 when any row has an error. */
  created: number
  /** `row` counts the header as line 1. */
  errors: { row: number; error: string; key?: string }[]
  mappedColumns: string[]
  ignoredColumns: string[]
}

/** One step of a stage's follow-up sequence — ADR-0035. */
export interface SequenceStep {
  /** From entering the stage for the first step, from the previous step after. 0 to 90 days. */
  delayMinutes: number
  /** `email` or a chat channel. */
  channel: string
  /** Template source; empty for a chat step. */
  subject: string
  body: string
  /** `draft` waits for a person; `send` goes on its own unless the funnel holds mail. */
  sendMode: 'draft' | 'send'
  /** Once due, held until the lead starts a new visit on your website (needs website tracking). */
  waitForVisit: boolean
}

export interface SequenceStepInput {
  delayMinutes: number
  channel?: string | undefined
  subject?: string | undefined
  body: string
  sendMode?: 'draft' | 'send' | undefined
  waitForVisit?: boolean | undefined
}

export interface StageSequence {
  stageId: number
  enabled: boolean
  /** Steps wait for Monday to Friday, 9:00 to 17:00 in the business's time zone. */
  businessHours: boolean
  steps: SequenceStep[]
}

export interface StageSequencePatch {
  enabled?: boolean | undefined
  businessHours?: boolean | undefined
  steps?: SequenceStepInput[] | undefined
}

export interface SequenceStepPreview {
  subject: string
  body: string
  /** Why the step did not render, or null. */
  error: string | null
}

export interface LeadSequenceRun {
  id: number
  stageId: number
  status: 'active' | 'done' | 'stopped'
  stepsTaken: number
  steps: number
  nextAt: string | null
  stopReason: 'stage_changed' | 'replied' | 'unreachable' | 'spam' | 'render_failed' | 'stopped_by_person' | 'sequence_off' | null
  startedAt: string
  endedAt: string | null
}

/** Weekday (`"0"` Sunday to `"6"` Saturday) to windows like `"09:00-12:00"` on the business's clock. */
export type WeeklyAvailability = Record<string, string[]>

/** A meeting type a lead can book — ADR-0036. */
export interface BookingType {
  id: number
  funnelId: number
  /** The page is `/b/{slug}`. */
  slug: string
  name: string
  durationMinutes: number
  bufferMinutes: number
  minNoticeMinutes: number
  horizonDays: number
  availability: WeeklyAvailability
  location: string
  /** Gets the invite too, and their other bookings block this type's slots. */
  hostUserId: number | null
  /** A stage of the same funnel the lead moves to on booking. */
  stageId: number | null
  /** Whether a CalDAV free/busy URL is stored; the URL is never returned. */
  caldavSet: boolean
  enabled: boolean
  url: string
}

export interface BookingTypeInput {
  funnelId?: number | undefined
  slug?: string | undefined
  name?: string | undefined
  durationMinutes?: number | undefined
  bufferMinutes?: number | undefined
  minNoticeMinutes?: number | undefined
  horizonDays?: number | undefined
  availability?: WeeklyAvailability | undefined
  location?: string | undefined
  hostUserId?: number | null | undefined
  stageId?: number | null | undefined
  /** Write-only; null or "" removes it. */
  caldavUrl?: string | null | undefined
  enabled?: boolean | undefined
}

export interface Booking {
  id: number
  typeId: number
  typeName: string
  leadId: number
  startsAt: string
  endsAt: string
  status: 'booked' | 'cancelled'
  location: string
  createdAt: string
  cancelledAt: string | null
}

export interface BookingLink {
  typeId: number
  name: string
  url: string
}

/** Website activity — ADR-0037. */
export interface TrackingSettings {
  enabled: boolean
  /** Site origins page views are accepted from, like `https://www.example.com`. */
  origins: string[]
  /** Days anonymous visits are kept. A lead's visits are kept with the lead. */
  retentionDays: number
  /** The tag to paste on the site. */
  scriptTag: string
}

/** The lead portal — ADR-0041. Admins. */
export interface PortalSettings {
  enabled: boolean
  /** Days a link lives after the last message that carried it. */
  linkDays: number
}

export interface PortalSettingsPatch {
  enabled?: boolean | undefined
  linkDays?: number | undefined
}

export interface TrackingSettingsPatch {
  enabled?: boolean | undefined
  origins?: string[] | undefined
  retentionDays?: number | undefined
}

/** How the server is doing — ADR-0039, roadmap 18.2. Admins. */
export interface ServerStatus {
  version: string
  database: 'sqlite' | 'postgres'
  files: 'disk' | 's3'
  /** Migrations the database has, and how many this version carries. */
  migrations: { applied: number; known: number }
  backups: { target: string | null; last: BackupRun | null }
  /** The recurring jobs' last passes. */
  jobs: { label: string; at: string; failed: number }[]
  /** Whether a newer release is out, from a daily check the server can turn off. */
  update: { checked: boolean; latest: string | null; available: boolean; checkedAt: string | null }
}

/** How a backup went — ADR-0039. */
export interface BackupRun {
  at: string
  ok: boolean
  name?: string | undefined
  size?: number | undefined
  rows?: number | undefined
  files?: number | undefined
  /** What went wrong, when it failed. */
  error?: string | undefined
  /** Whether the schedule started it. */
  scheduled: boolean
}

/** Scheduled backups — ADR-0039. Where they go is set on the server, not here. */
export interface BackupSettings {
  enabled: boolean
  /** The business's local hour a scheduled backup starts in, 0 to 23. */
  hour: number
  /** How many to keep. */
  keep: number
  /** Where backups go, or null when the server has none set up. */
  target: string | null
  /** Whether a backup is being taken now. */
  running: boolean
  last: BackupRun | null
  /** The backups held, newest first. */
  held: { name: string; size: number; at: string }[]
  /** Set when the target couldn't be listed. */
  listError: string | null
}

export interface BackupSettingsPatch {
  enabled?: boolean | undefined
  hour?: number | undefined
  keep?: number | undefined
}

/** The web chat widget — ADR-0038. */
export type ChatAskContact = 'before' | 'after_first' | 'never'

/** Who answers website chats — ADR-0038, 17.3. */
export type ChatAnswerPolicy = 'people' | 'ai_draft' | 'ai_live'

export interface ChatSettings {
  enabled: boolean
  /** Sites the widget may run on. Empty: the website tracking sites. */
  origins: string[]
  /** Shown at the top of every chat. */
  greeting: string
  /** When the widget asks the visitor for a name and an email or phone. */
  askContact: ChatAskContact
  /** Days a chat with no lead is kept after its last message. */
  retentionDays: number
  /** People only, AI drafts for people, or AI answers live and hands off. */
  answerPolicy: ChatAnswerPolicy
  /** What the AI may answer from: hours, prices, policies. Never sent anywhere else. */
  aiNotes: string
  /** The tag to paste on the site. */
  scriptTag: string
}

export interface ChatSettingsPatch {
  enabled?: boolean | undefined
  origins?: string[] | undefined
  greeting?: string | undefined
  askContact?: ChatAskContact | undefined
  retentionDays?: number | undefined
  answerPolicy?: ChatAnswerPolicy | undefined
  aiNotes?: string | undefined
}

/** A web chat, newest activity first in lists. */
export interface ChatSummary {
  id: number
  status: 'open' | 'closed'
  /** Null while the visitor is anonymous. */
  leadId: number | null
  leadName: string | null
  origin: string
  createdAt: string
  lastAt: string
}

export interface Chat {
  id: number
  status: 'open' | 'closed'
  leadId: number | null
  origin: string
  createdAt: string
  lastAt: string
  /** Whether the visitor has the chat open right now. */
  watched: boolean
  /** The AI stopped answering here: it handed off, or a person answered. */
  aiPaused: boolean
}

/** What was said in a chat, as the visitor sees it (no drafts). */
export interface ChatMessage {
  id: string
  direction: 'in' | 'out'
  body: string
  at: string
}

/** The desk — ADR-0038. "I've got this one": shown to everyone, stops nobody, lapses after 30 quiet minutes. */
export interface DeskClaim {
  userId: number
  name: string
  at: string
}

/** An open conversation: a lead whose last message came in unanswered, or an open website chat. */
export interface DeskItem {
  /** `lead:<id>` or `chat:<id>`. */
  key: string
  kind: 'lead' | 'chat'
  leadId: number | null
  chatId: number | null
  /** The lead's name, or null for an anonymous visitor. */
  name: string | null
  channel: string
  lastAt: string
  /** The last word is the other side's. */
  waiting: boolean
  preview: string
  claim: DeskClaim | null
}

/** Someone with the desk open. */
export interface DeskPerson {
  userId: number
  name: string
}

export interface Desk {
  items: DeskItem[]
  people: DeskPerson[]
}

/** What the desk stream says — hints, never stored. */
export type DeskEvent =
  | { type: 'presence'; people: DeskPerson[] }
  /** Something changed in this conversation (`*`: some chat): read the desk again. */
  | { type: 'changed'; key: string }
  | { type: 'typing'; key: string; userId: number; name: string }
  | { type: 'claim'; key: string }

/** What one chat's stream says. */
export type ChatEvent =
  | { type: 'message'; message: ChatMessage }
  | { type: 'typing'; who: 'visitor' | 'staff' }
  | { type: 'attached' }
  | { type: 'closed' }

/** A reply people reuse; its body is a template like a stage email's. */
export interface SavedReply {
  id: number
  title: string
  body: string
  updatedAt: string
}

export interface SavedReplyInput {
  title: string
  body: string
}

/** One visit to the site: page views less than 30 minutes apart. */
export interface SiteVisit {
  id: number
  startedAt: string
  lastAt: string
  landingPath: string
  referrerHost: string | null
  attribution: Attribution
  /** Pages viewed, including any past the 100 kept. */
  pageCount: number
  pages: { path: string; at: string }[]
}

/** One change to the instance's setup — ADR-0039. Field names only, never values. */
export interface AuditEntry {
  id: number
  at: string
  userId: number | null
  userName: string
  /** The credential: `user:<id>`, `api_key:<id>`, `oauth:<client>` or `cli`. */
  actor: string
  /** Method and route, like `PATCH /settings/chat`. */
  action: string
  /** The record changed, from the path, like `stages 4`. */
  target: string | null
  fields: string[]
}

/** Your two-step sign-in — ADR-0039. */
export interface SecondFactorStatus {
  totp: boolean
  /** How many passkeys you have added. */
  passkeys: number
  recoveryCodesLeft: number
  /** Whether an admin requires it for everyone; then it can't be turned off. */
  required: boolean
}

/** An authenticator app being set up: scan `qrSvg` or type `secret`. */
export interface TotpEnrollment {
  secret: string
  uri: string
  qrSvg: string
}

export interface SecuritySettings {
  requireSecondFactor: boolean
}

/** A passkey you added — ADR-0039. */
export interface Passkey {
  id: number
  name: string
  createdAt: string
  lastUsedAt: string | null
}

/** What `navigator.credentials.create` takes, as JSON: binary values are base64url. */
export interface PasskeyCreationOptions {
  challenge: string
  rp: { id: string; name: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: { type: 'public-key'; alg: number }[]
  timeout: number
  attestation: 'none'
  excludeCredentials: { type: 'public-key'; id: string; transports: string[] }[]
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'preferred' }
}

/** The browser's answer, with the key from `getPublicKey()`; binary values are base64url. */
export interface PasskeyRegistration {
  id: string
  response: {
    clientDataJSON: string
    authenticatorData: string
    /** Null when the browser does not know the key's algorithm; the server then reads ML-DSA keys itself. */
    publicKey: string | null
    publicKeyAlgorithm: number
    transports?: string[]
  }
}

/** An event an agent asked for — ADR-0043. Ids, times and flags; read the lead for the rest. */
export interface AgentEvent {
  eventId: string
  name: AgentEventName
  occurredAt: string
  /** `leadId` and `funnelId`, and what the event name adds. */
  data: Record<string, unknown>
  /** Where a reader that has handled this event resumes. */
  cursor: number
}

export interface AgentEventPage {
  events: AgentEvent[]
  /** Pass as `after` next time. */
  cursor: number
  /** Events since `after` are no longer held: they are kept for a week. */
  truncated: boolean
  hasMore: boolean
}

export interface AgentEventQuery {
  name: AgentEventName
  /** The event's own filters, e.g. `{ funnelId: 1 }`. */
  arguments?: Record<string, unknown> | undefined
  /** Left out: start from now, and get only a cursor. */
  after?: number | undefined
  limit?: number | undefined
}

/** What tells one of a caller's subscriptions from another. */
export interface AgentSubscriptionTarget {
  name: string
  arguments?: Record<string, unknown> | undefined
  /** `https`, at a public address. */
  url: string
}

export interface NewAgentSubscription extends AgentSubscriptionTarget {
  /** The caller's own signing secret: `whsec_` and the base64 of 24 to 64 bytes. */
  secret: string
  cursor?: number | null | undefined
  maxAgeMs?: number | undefined
  /** Granted up to a day; null asks for no expiry, and gets the day. */
  ttlMs?: number | null | undefined
}

export interface AgentDeliveryStatus {
  /** False once retries ran out; subscribing again resumes it. */
  active: boolean
  lastDeliveryAt: string | null
  lastError: 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed' | null
  failedSince: string | null
}

export interface AgentSubscriptionGrant {
  id: string
  /** Subscribe again before this, or it ends. */
  refreshBefore: string
  cursor: number
  truncated: boolean
  /** Only on a renewal. */
  deliveryStatus?: AgentDeliveryStatus | undefined
}

export interface AgentSubscriptionRecord {
  id: string
  userId: number
  /** The credential that subscribed, as the timeline names it. */
  actor: string
  name: AgentEventName
  arguments: Record<string, unknown>
  url: string
  createdAt: string
  expiresAt: string
  deliveryStatus: AgentDeliveryStatus
}
