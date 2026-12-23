import { McpServer, type CallToolResult, type RegisteredTool, type ServerCapabilities } from '@modelcontextprotocol/server'
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import {
  ApiError,
  CHANGE_TYPES,
  CHECKLIST_RESULTS,
  CHECKLIST_STATUSES,
  CONTACT_KINDS,
  CONVERSION_CONTACT_FIELDS,
  CONVERSION_PROVIDERS,
  MAX_CONVERSION_INTAKE_KEY_LENGTH,
  MAX_META_EVENT_NAME_LENGTH,
  DEFAULT_PAGE_SIZE,
  FIELD_TYPES,
  LEAD_EVENT_TYPES,
  LEAD_SORTS,
  MAX_NEXT_STEP_NOTE_LENGTH,
  NEXT_STEP_FILTERS,
  RULE_CONDITIONS,
  FIELD_ANSWER_OPS,
  CHECKLIST_ANSWER_STATUSES,
  MAX_RULE_ANSWERS,
  MAX_ATTACHMENT_BYTES,
  MAX_AUTH_HEADER_NAME_LENGTH,
  MAX_AUTH_HEADER_VALUE_LENGTH,
  MAX_CHECKLIST_TEXT_LENGTH,
  MAX_ATTACHMENT_FILENAME_LENGTH,
  MAX_CONTACT_FIELD_LENGTH,
  MAX_DETAIL_KEY_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_FIELD_TEXT_LENGTH,
  MAX_FUNNEL_NAME_LENGTH,
  MAX_INTAKE_KEY_LENGTH,
  MAX_INTAKE_KEYS,
  MAX_OPTION_LENGTH,
  MAX_SELECT_OPTIONS,
  MAX_NOTE_LENGTH,
  MAX_NOTIFY_RECIPIENTS,
  MAX_PAGE_SIZE,
  MAX_RULE_HOURS,
  MAX_SEARCH_LENGTH,
  MAX_SETTINGS_NAME_LENGTH,
  MAX_STAGE_NAME_LENGTH,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_BULK_BODY_LENGTH,
  MAX_BULK_LEADS,
  MAX_BULK_SUBJECT_LENGTH,
  MAX_MESSAGE_BODY_LENGTH,
  MAX_MESSAGE_PAGE,
  MAX_MESSAGE_SUBJECT_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  MAX_TIMER_HOURS,
  MAX_UTM_LENGTH,
  MAX_WEBHOOK_URL_LENGTH,
  MAX_VIEW_NAME_LENGTH,
  MAX_VIEW_QUERY_LENGTH,
  TEMPLATE_TRIGGERS,
  type FieldFilter,
  type PhiloClient,
  type Role,
} from '@philo/sdk'
import { z } from 'zod'
import { CARD_TOOL, appLink, cardExtra, emailExtra, leadCard, registerCard, ruleExtra } from './cards.ts'
import { createEvents, serveWebhookEvents } from './events.ts'
import { VERSION } from './version.ts'

/** How a server built for one request is served. */
export interface Serving {
  /** The protocol revision the request came on. */
  revision?: 'legacy' | 'modern' | undefined
  /** The API stopped accepting the caller's token while a stream was open. */
  onCredentialEnded?: (() => void) | undefined
  /** Where a person opens Philo, for the links on a card. */
  appUrl?: string | undefined
}

/**
 * What the client is told this server is for. Read once, at connect time, so it
 * carries the things every tool description would otherwise have to repeat.
 */
export const INSTRUCTIONS = `Philo is a single-tenant CRM for one business. The business may run several
funnels — one per intake flow — each with its own stages, intake forms, email
templates and sender settings; call list_funnels first. Every lead sits in one
funnel's stage and carries a timeline of what happened to it. Stage and template
tools take an optional funnelId; left out, they act on the default funnel.

Two things worth knowing before you write anything:

- What a lead submitted is in \`fields\` and never changes. A funnel may define
  typed fields (list_fields); their values are in \`fieldValues\`, filled from
  intake where a form asks for them and set with update_lead. \`fieldIssues\`
  lists fields whose intake answer did not fit. A funnel may also define a
  screening checklist (list_checklist_items): record each item's result (pass,
  flag, unknown) in the lead's \`checklist\` with update_lead; \`checklistStatus\`
  is the overall result. It is a working aid for sorting candidates, not a
  compliance record. A funnel may also move leads by itself, after a time in a
  stage or by its typed field values and checklist results
  (list_stage_rules); those moves show actor rule:<id>. Anything else you
  learn goes in
  \`details\` (update_lead) or as a file (add_lead_attachment).
  Where a lead came from (UTM tags, the referring site's host, the landing
  path, ad click ids) is in \`attribution\`, captured once at intake and
  read-only; list_leads filters by utmSource, utmMedium and utmCampaign.
  Both may hold sensitive personal data when the business needs it; the
  timeline records which detail keys changed, never their values.
- Email templates are live. Editing one changes what the business sends out
  under its own name from the next lead onwards.

Step-by-step guides for common work ship with this server as skills, each a
SKILL.md resource: skill://philo/find-leads/SKILL.md (which leads match a
question, and saved views), skill://philo/follow-up/SKILL.md (the daily
round of due next steps and contacts), skill://philo/screen-lead/SKILL.md
(fields and checklist results), skill://philo/email-leads/SKILL.md (drafting,
sending and filing email), skill://philo/watch-leads/SKILL.md (reacting to
events) and skill://philo/set-up-funnel/SKILL.md (admins: stages, fields,
checklist, templates, stage rules). Read the one that fits
before a task of that kind.
A client that supports MCP events can be told when a lead arrives, writes,
books, moves, comes due or goes quiet. An event carries ids only; read the lead
before acting, and leave drafts for a person rather than sending.
Tools answer with JSON. A call the CRM refuses comes back as an error result
whose text is a JSON object with an "error" code in it. A call whose arguments
do not match the schema is refused before it gets that far, and comes back as an
error result carrying a plain sentence about what is wrong — so read the text
before assuming it parses.`

/** The shape every tool answers with: JSON an agent can parse without guessing. */
function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

/**
 * A refusal. `isError` rather than a thrown exception, so the model sees the
 * code and can correct the call instead of the whole request failing.
 */
function failure(error: string, detail?: string | undefined, extra: Readonly<Record<string, unknown>> = {}): CallToolResult {
  return {
    content: [
      { type: 'text', text: JSON.stringify({ ...extra, error, ...(detail === undefined ? {} : { detail }) }) },
    ],
    isError: true,
  }
}

/**
 * Runs one API call and answers with its result — under `key`, or as it came
 * when `key` is null. A refusal from
 * the API becomes an error result carrying the API's own code, so the model
 * sees exactly what a REST client would and can correct the call. Anything
 * else — the API unreachable — is a protocol failure, because there is nothing
 * the model could change in its arguments to fix it.
 */
async function call<T>(
  key: string | null,
  request: () => Promise<T>,
  /** What the answer's card needs besides it — ADR-0044. */
  extra?: (value: T) => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    const value = await request()
    const answer = json(key === null ? value : { [key]: value })
    if (extra === undefined) return answer
    // The call succeeded; a card without its extras still shows the answer.
    return { ...answer, ...cardExtra(await Promise.resolve(extra(value)).catch(() => ({}))) }
  } catch (error) {
    if (error instanceof ApiError) return failure(error.code === '' ? `http_${error.status}` : error.code, error.detail, error.extra)
    throw error
  }
}

/**
 * Parsed the way the REST surface parses the same filter. A bare `YYYY-MM-DD`
 * goes through as written, so the API reads it as that whole day on the
 * business's clock — inclusive at both ends, in its time zone. A full
 * timestamp is read by `new Date(raw)`. Undefined means "no bound"; INVALID is
 * a value that named a date and did not parse, which is refused rather than
 * dropped: a filter that quietly widens itself is how a quarantined lead ends
 * up in the funnel view.
 */
const INVALID_DATE = Symbol('invalid_date')

function parseDate(raw: string | undefined): string | Date | undefined | typeof INVALID_DATE {
  if (raw === undefined) return undefined
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (day !== null) {
    const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])]
    const check = new Date(Date.UTC(year, month, date))
    const real = check.getUTCFullYear() === year && check.getUTCMonth() === month && check.getUTCDate() === date
    return real ? raw : INVALID_DATE
  }
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? INVALID_DATE : date
}

const TRIGGER = z
  .union([z.enum(TEMPLATE_TRIGGERS), z.string().regex(/^stage_changed:[1-9][0-9]{0,15}$/)])
  .describe(
    'Which email: new_lead_notify goes to the business, new_lead_ack to the lead, and ' +
      'stage_changed:<stage id> is the email a person may send when moving a lead into that stage.',
  )

const UTM_FILTER = z.string().trim().min(1).max(MAX_UTM_LENGTH).optional()

const LEAD_ID = z.number().int().positive().describe('The lead id.')

/** How many emails a bulk preview shows an agent in full; the rest give recipient and subject. */
const BULK_FULL_EMAILS = 3

const BULK_ACTION = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('move'),
    stageId: z.number().int().positive().describe('Stage to move to. A terminal stage closes the leads.'),
    sendEmail: z.boolean().optional().describe("Send the stage's email to each lead it can go to. Default false."),
    answer: z
      .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
      .optional()
      .describe('One value for the field the stage asks for (its askFieldId), such as a close reason. Overwrites what a lead has.'),
  }),
  z.object({
    type: z.literal('message'),
    subject: z.string().min(1).max(MAX_BULK_SUBJECT_LENGTH).describe('May use {{lead.name}} and the other template placeholders.'),
    body: z.string().min(1).max(MAX_BULK_BODY_LENGTH).describe('Plain text, with the same placeholders. Each lead gets their own email.'),
    draft: z.boolean().optional().describe('Save drafts for a person to approve instead of sending.'),
  }),
])

const STAGE_ID = z.number().int().positive().describe('The stage id.')

const ATTACHMENT_ID = z.number().int().positive().describe('The attachment id, from get_lead.')

const FUNNEL_ID = z
  .number()
  .int()
  .positive()
  .describe('The funnel id, from list_funnels.')

/** A day on the business's clock, as a report range takes it. */
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
const SCOPE = FUNNEL_ID.optional().describe('Which funnel, from list_funnels. Defaults to the default funnel.')

const STAGE_NAME = z.string().min(1).max(MAX_STAGE_NAME_LENGTH).describe('The stage name, as the board shows it.')

/** A typed field's value: text, number, `YYYY-MM-DD` date, boolean, option value, or option values. */
const FIELD_VALUE = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])

/** A lead's next step — ADR-0017. */
const NEXT_STEP = z
  .object({
    at: z
      .string()
      .describe(
        'YYYY-MM-DD for a day, or YYYY-MM-DDTHH:MM for a time that day, on the business\'s own clock ' +
          '(its time zone setting). No seconds or offset.',
      ),
    note: z.string().max(MAX_NEXT_STEP_NOTE_LENGTH).nullable().optional().describe('What is owed, e.g. "Call back about start date".'),
  })
  .nullable()
  .describe('The next thing promised to the lead, or null to clear it (done, or no longer owed).')

const FIELD_VALUES = z
  .record(z.string().min(1), FIELD_VALUE)
  .describe('Typed values by field key, e.g. {"years": 6, "cdl_class": "a", "endorsements": ["hazmat"]}.')

const FIELD_FILTER = z
  .object({
    key: z.string().min(1).describe('The field key, from list_fields.'),
    equals: z
      .union([z.string(), z.number(), z.boolean()])
      .optional()
      .describe('Equals this. For a select or multi-select (has this option among its values), an option value or label, any case.'),
    gte: z.union([z.string(), z.number()]).optional().describe('At least this. Number and date fields only.'),
    lte: z.union([z.string(), z.number()]).optional().describe('At most this. Number and date fields only.'),
    in: z.array(z.string()).min(1).optional().describe('Any of these options, each by value or label, any case. Select and multi-select fields only.'),
    empty: z.boolean().optional().describe('true: has no value; false: has one.'),
  })
  .describe('One condition. Give exactly one of equals, gte, lte, in or empty.')

/** One MCP condition as the SDK's filter. The first operator given wins; the API checks the rest. */
function toFieldFilter(filter: z.infer<typeof FIELD_FILTER>): FieldFilter {
  if (filter.equals !== undefined) return { key: filter.key, equals: filter.equals }
  if (filter.gte !== undefined) return { key: filter.key, gte: filter.gte }
  if (filter.lte !== undefined) return { key: filter.key, lte: filter.lte }
  if (filter.in !== undefined) return { key: filter.key, in: filter.in }
  return { key: filter.key, empty: filter.empty ?? true }
}

const FIELD_ID = z.number().int().positive().describe('The field id, from list_fields.')

const CHECKLIST_ITEM_ID = z.number().int().positive().describe('The item id, from list_checklist_items.')
const RULE_ID = z.number().int().positive().describe('The rule id, from list_stage_rules.')

const FIELD_OPTIONS = z
  .array(
    z.union([
      z.string().min(1).max(MAX_OPTION_LENGTH),
      z.object({ value: z.string().min(1).max(MAX_OPTION_LENGTH), label: z.string().min(1).max(MAX_OPTION_LENGTH) }),
    ]),
  )
  .max(MAX_SELECT_OPTIONS)
  .describe('Choices for a select or multi-select: {value, label}, or a plain string used as both. Other types take none.')

const INTAKE_KEYS = z
  .array(z.string().min(1).max(MAX_INTAKE_KEY_LENGTH))
  .max(MAX_INTAKE_KEYS)
  .describe(
    'Intake form keys whose answer fills this field on each new lead, first answered wins — e.g. ' +
      '["years_experience"]. The answer stays in `fields` too.',
  )

/**
 * Every tool, bound to one API client carrying the caller's own token — so the
 * API decides what the caller may do and the timeline records the caller, not
 * this server. MCP is a client of the API like any other (ADR-0006).
 *
 * Validation lives in the API, not here. The schemas below are types and
 * bounds, so a client sees what a field will take; what a value *means* —
 * whether a stage exists, whether a template compiles, whether a lead is left
 * contactable — is decided in exactly one place for every client.
 */
export function createMcpServer(philo: PhiloClient, role: Role, skills?: SkillsExtension, serving: Serving = {}): McpServer {
  const server = new McpServer(
    { name: 'philo', version: VERSION },
    {
      // `events` is where the draft of the extension put it, and where ChatGPT looks — ADR-0043.
      capabilities: { tools: {}, events: {} } as ServerCapabilities,
      instructions: INSTRUCTIONS,
      extensions: [createEvents(philo, serving.onCredentialEnded)],
    },
  )
  serveWebhookEvents(server, philo, serving.revision ?? 'modern')
  // The same skills for every role (ADR-0025): they are guidance, and a skill
  // about admin work says so and names tools a user's list simply lacks.
  skills?.attach(server)
  registerCard(server)
  const { appUrl } = serving
  if (role !== 'admin') hideAdminTools(server)

  server.registerTool(
    'list_leads',
    {
      title: 'List leads',
      description:
        'Leads newest first, with a total for paging. Filters combine. `search` is a ' +
        'full-text search over name, email, phone and the values in `fields` and `details`; it matches ' +
        'whole words and word prefixes, and is not a query language — type the words, not operators. ' +
        'Each lead carries `stageEnteredAt` (time in stage is now minus it), `lastContactAt` (null ' +
        'until someone logs a contact note) and `nextStep` (what is promised to the lead next, with ' +
        '`overdue` and `due` worked out in the business\'s time zone). nextStep=due with sort=nextStep ' +
        'is today\'s follow-up list.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID.optional().describe('Only leads in this funnel. Defaults to every funnel.'),
        stageId: z.number().int().positive().optional().describe('Only leads in this stage.'),
        formId: z.number().int().positive().optional().describe('Only leads from this intake form.'),
        spam: z
          .boolean()
          .optional()
          .describe('Return the spam quarantine instead of the funnel. Defaults to false.'),
        search: z.string().max(MAX_SEARCH_LENGTH).optional().describe('Words to search for.'),
        createdAfter: z
          .string()
          .optional()
          .describe(
            'Inclusive lower bound: YYYY-MM-DD for the start of that day on the business\'s clock ' +
              '(its time zone setting), or a full ISO timestamp.',
          ),
        createdBefore: z
          .string()
          .optional()
          .describe(
            'Inclusive upper bound: YYYY-MM-DD for the end of that day on the business\'s clock ' +
              '(its time zone setting), so the same day in both bounds is that whole day; or a full ISO timestamp.',
          ),
        inStageOver: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMER_HOURS)
          .optional()
          .describe('Only leads that have sat in their current stage at least this many hours.'),
        noContactOver: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMER_HOURS)
          .optional()
          .describe('Only leads with no contact logged in at least this many hours. A lead never contacted counts.'),
        noReplyOver: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMER_HOURS)
          .optional()
          .describe('Only leads that have not replied by email in at least this many hours. A lead who never replied counts.'),
        sort: z
          .enum(LEAD_SORTS)
          .optional()
          .describe(
            'created (default), stageEntered, lastContact, lastReply or nextStep. Leads with no value for the sort ' +
              '(never contacted, never replied, no next step) sort last either way.',
          ),
        order: z.enum(['asc', 'desc']).optional().describe('desc (default; asc for sort=nextStep) or asc.'),
        nextStep: z
          .enum(NEXT_STEP_FILTERS)
          .optional()
          .describe('overdue (past due), due (due today or overdue), set (has a next step) or none.'),
        fieldFilters: z
          .array(FIELD_FILTER)
          .optional()
          .describe(
            'Conditions on typed fields (list_fields), all of which must hold. They act within one funnel: ' +
              'funnelId, or the default funnel. A key the funnel does not define is refused with unknown_field.',
          ),
        fieldIssues: z
          .boolean()
          .optional()
          .describe('true: only leads with an intake answer that did not fit a field; false: only those without.'),
        sortField: z
          .string()
          .optional()
          .describe('Sort by this typed field\'s value instead of `sort`; empties last. Within one funnel, as fieldFilters.'),
        checklist: z
          .enum(CHECKLIST_STATUSES)
          .optional()
          .describe(
            'The overall checklist result: flag (any item flagged), pass (every item passed), pending, ' +
              'or none (the funnel has no checklist).',
          ),
        checks: z
          .array(z.object({ key: z.string().min(1).describe('The item key, from list_checklist_items.'), result: z.enum(CHECKLIST_RESULTS) }))
          .optional()
          .describe(
            'One item\'s result each, all of which must hold; unknown also matches an item not yet answered. ' +
              'Within one funnel, as fieldFilters; an item the checklist lacks is refused with unknown_checklist_item.',
          ),
        utmSource: UTM_FILTER.describe('Only leads whose attribution utmSource is exactly this, ignoring case.'),
        utmMedium: UTM_FILTER.describe('Only leads whose attribution utmMedium is exactly this, ignoring case.'),
        utmCampaign: UTM_FILTER.describe('Only leads whose attribution utmCampaign is exactly this, ignoring case.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE_SIZE)
          .optional()
          .describe(`Page size, up to ${MAX_PAGE_SIZE}. Defaults to ${DEFAULT_PAGE_SIZE}.`),
        offset: z.number().int().min(0).optional().describe('How many leads to skip.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const createdAfter = parseDate(args.createdAfter)
      const createdBefore = parseDate(args.createdBefore)
      if (createdAfter === INVALID_DATE || createdBefore === INVALID_DATE) {
        return failure('invalid_date', 'createdAfter and createdBefore must parse as dates')
      }
      return call(null, () =>
        philo.leads.list({
          funnelId: args.funnelId,
          stageId: args.stageId,
          formId: args.formId,
          isSpam: args.spam ?? false,
          search: args.search,
          createdAfter,
          createdBefore,
          inStageOver: args.inStageOver,
          noContactOver: args.noContactOver,
          noReplyOver: args.noReplyOver,
          sort: args.sort,
          order: args.order,
          fields: args.fieldFilters?.map(toFieldFilter),
          fieldIssues: args.fieldIssues,
          sortField: args.sortField,
          checklist: args.checklist,
          checks: args.checks,
          utmSource: args.utmSource,
          utmMedium: args.utmMedium,
          utmCampaign: args.utmCampaign,
          nextStep: args.nextStep,
          limit: args.limit ?? DEFAULT_PAGE_SIZE,
          offset: args.offset ?? 0,
        }),
      )
    },
  )

  server.registerTool(
    'get_lead',
    {
      title: 'Get a lead',
      description:
        'One lead in full: contact details, submitted `fields`, added `details`, the list of ' +
        'attachments (metadata only — get_lead_attachment fetches one), and the whole timeline. ' +
        '`related` names other leads with the same email or phone (a repeat applicant): a hint to ' +
        'read them, never a reason to merge or delete either lead.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('lead', () => philo.leads.get(args.leadId)),
  )

  server.registerTool(
    'show_lead',
    {
      title: 'Show a lead to the user',
      description:
        'Shows your user one lead as a card in the chat: contact details, stage, next step, last contact, and a ' +
        'link into Philo. For your user to look at; to read a lead yourself use get_lead, which has everything. ' +
        'In a client without cards, tell them what it says.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true },
      ...CARD_TOOL,
    },
    ({ leadId }) =>
      call(
        'lead',
        async () => leadCard(philo, await philo.leads.get(leadId)),
        () => ({ link: appLink(appUrl, `/leads/${leadId}`) }),
      ),
  )

  server.registerTool(
    'get_lead_timeline',
    {
      title: 'Read a lead\'s timeline',
      description:
        'A lead\'s timeline alone, newest first and paged, with a total — for a lead whose full ' +
        'record from get_lead is long, or to read just its notes or stage changes. A note with a ' +
        '`contact` in its payload records reaching the lead, and `contactedAt` says when.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        types: z.array(z.enum(LEAD_EVENT_TYPES)).optional().describe('Only these types. Left out: every type.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE_SIZE)
          .optional()
          .describe(`Page size, up to ${MAX_PAGE_SIZE}. Defaults to ${DEFAULT_PAGE_SIZE}.`),
        offset: z.number().int().min(0).optional().describe('How many events to skip.'),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ leadId, ...query }) => call(null, () => philo.leads.events(leadId, query)),
  )

  server.registerTool(
    'create_lead',
    {
      title: 'Create a lead',
      description:
        'Files a lead that was not submitted through an intake form — a phone screen you took, ' +
        'a referral. At least one of email or phone is required, because the point of a lead is ' +
        'that someone can answer it. Sends no email: the acknowledgment template thanks a person ' +
        'for a submission, and there was none.',
      inputSchema: z.object({
        name: z.string().max(MAX_CONTACT_FIELD_LENGTH).optional(),
        email: z.string().max(MAX_EMAIL_LENGTH).optional(),
        phone: z.string().max(MAX_CONTACT_FIELD_LENGTH).optional(),
        source: z
          .string()
          .max(MAX_CONTACT_FIELD_LENGTH)
          .optional()
          .describe('Where it came from, in your own words — e.g. "Phone screen", "Referral".'),
        stageId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Stage to file it under. Defaults to the first stage of the funnel.'),
        funnelId: FUNNEL_ID.optional().describe(
          'Funnel to file it in, at its first stage, when stageId is left out. Defaults to the default funnel.',
        ),
        fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Answers as a form would have submitted them, as free-form key/value pairs — the same ' +
              'place intake stores what a form asked. Fixed once filed; later additions go in `details`. ' +
              'Answers the funnel maps onto typed fields are copied there, as intake does.',
          ),
        fieldValues: FIELD_VALUES.optional().describe(
          'Typed values to start with (list_fields for the keys and types). They win over what `fields` maps to.',
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args) => call('lead', () => philo.leads.create(args)),
  )

  server.registerTool(
    'update_lead',
    {
      title: 'Update a lead',
      description:
        'Corrects contact details and adds to `details` and `fieldValues`. A field you leave out is unchanged; null ' +
        'clears it. The lead must still have an email or a phone afterwards. `details` merges by ' +
        'key: name only the keys you are setting, or null to remove one. `fieldValues` merges the same ' +
        'way, and each value must fit its typed field (list_fields): a number for a number, ' +
        'YYYY-MM-DD for a date, an option value for a select — or the call fails with ' +
        'invalid_field_value naming the key. `checklist` records screening results by item key ' +
        '(list_checklist_items): {"result": "pass" | "flag" | "unknown", "answer": "what you found"}, ' +
        'or null to remove one; an answer left out keeps the one stored. `nextStep` sets what is promised ' +
        'to the lead next, or null clears it. The submitted answers in ' +
        '`fields` are not editable — they are the record of what the lead actually sent.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        name: z.string().max(MAX_CONTACT_FIELD_LENGTH).nullable().optional(),
        email: z.string().max(MAX_EMAIL_LENGTH).nullable().optional(),
        phone: z.string().max(MAX_CONTACT_FIELD_LENGTH).nullable().optional(),
        details: z
          .record(z.string().min(1).max(MAX_DETAIL_KEY_LENGTH), z.unknown())
          .optional()
          .describe('Keys to set (any JSON value) or remove (null), e.g. {"start_date": "2026-11-02"}.'),
        fieldValues: z
          .record(z.string().min(1), FIELD_VALUE.nullable())
          .optional()
          .describe('Typed values to set, or null to clear, by field key.'),
        checklist: z
          .record(
            z.string().min(1),
            z
              .object({
                result: z.enum(CHECKLIST_RESULTS),
                answer: z.string().max(MAX_CHECKLIST_TEXT_LENGTH).nullable().optional(),
              })
              .nullable(),
          )
          .optional()
          .describe('Checklist results to record, or null to remove, by item key.'),
        nextStep: NEXT_STEP.optional(),
      }),
      // Destructive by the spec's meaning, which is "not additive": the old
      // name, email, phone and detail values are overwritten in place and no
      // timeline event records what they were. A client deciding what to auto-approve is
      // reading this, so it has to say so. Same at update_email_template.
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ leadId, ...patch }) => call('lead', () => philo.leads.update(leadId, patch)),
  )

  server.registerTool(
    'move_lead_stage',
    {
      title: 'Move a lead to a stage',
      description:
        'Moves a lead to any stage — transitions are unrestricted. Recorded on the timeline. ' +
        'Moving a lead to the stage it is already in changes nothing and records nothing. ' +
        'Call list_stages for the ids. If the stage has an email, set send_email to send it to the ' +
        'lead; it is never sent otherwise, and an email cannot be taken back, so only send one your ' +
        'user asked for. Call preview_stage_email first to read it. The answer says whether it is going out.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        stageId: z.number().int().positive().describe('Stage to move to.'),
        send_email: z.boolean().optional().describe("Send the stage's email to the lead. Default false."),
        email_hash: z
          .string()
          .optional()
          .describe(
            'The hash from preview_stage_email. With it, the move is refused (stage_email_changed) unless ' +
              'that exact email would still be sent.',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) =>
      call(null, () =>
        philo.leads.move(
          args.leadId,
          args.stageId,
          args.send_email === true
            ? { sendEmail: true, ...(args.email_hash === undefined ? {} : { emailHash: args.email_hash }) }
            : {},
        ),
      ),
  )

  server.registerTool(
    'preview_stage_email',
    {
      title: "Preview a stage's email for a lead",
      description:
        'What moving this lead into the stage would offer to send it: recipient, subject and HTML ' +
        'body, or null with the reason (no_template, no_email, not_configured). Sends nothing.',
      inputSchema: z.object({ leadId: LEAD_ID, stageId: z.number().int().positive().describe('The stage.') }),
      annotations: { readOnlyHint: true },
    },
    (args) => call(null, () => philo.leads.stageEmail(args.leadId, args.stageId)),
  )

  server.registerTool(
    'preview_bulk_action',
    {
      title: 'Preview an action on many leads',
      description:
        `What moving, closing or emailing up to ${MAX_BULK_LEADS} leads would do to each: ready with a hash, or skipped ` +
        'and why (not_found, spam, unchanged, no_email, not_configured, duplicate_email, render_failed). Changes and ' +
        `sends nothing. The first ${BULK_FULL_EMAILS} emails come in full, the rest with recipient and subject only. Show your ` +
        'user the counts and a sample, then call apply_bulk_action with the hashes once they agree.',
      inputSchema: z.object({
        leadIds: z.array(z.number().int().positive()).min(1).max(MAX_BULK_LEADS).describe('Lead ids, e.g. from list_leads.'),
        action: BULK_ACTION,
      }),
      annotations: { readOnlyHint: true },
    },
    ({ leadIds, action }) =>
      call('preview', async () => {
        const preview = await philo.leads.previewBulk(leadIds, action)
        let shown = 0
        return {
          ...preview,
          items: preview.items.map((item) => {
            if (item.email === null || ++shown <= BULK_FULL_EMAILS) return item
            const { text: _, ...email } = item.email
            return { ...item, email }
          }),
        }
      }),
  )

  server.registerTool(
    'apply_bulk_action',
    {
      title: 'Move, close or email many leads',
      description:
        'Does what preview_bulk_action showed, with the same action and the hashes it gave. An email cannot be taken ' +
        'back, so call it only for an action your user agreed to after the preview. A lead that changed since the ' +
        "preview is left alone (status changed); preview again for those. Where a funnel holds agents' email, each is " +
        'saved as a draft (email draft) for a person to approve.',
      inputSchema: z.object({
        items: z
          .array(z.object({ leadId: LEAD_ID, hash: z.string().describe('From preview_bulk_action.') }))
          .min(1)
          .max(MAX_BULK_LEADS),
        action: BULK_ACTION.describe('Exactly the action that was previewed.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ items, action }) => call(null, () => philo.leads.applyBulk(items, action)),
  )

  server.registerTool(
    'get_lead_thread',
    {
      title: "Read a lead's email thread",
      description:
        "The lead's emails both ways, newest first: what Philo sent (queued, sent, failed) and the lead's " +
        'replies (received; auto marks an automatic reply), and imported mail, with subject and text. flags may hold ' +
        'unverified (failed DMARC), unsplit (a forward kept whole) or sensitive with id_number, birth_date or ' +
        'document: the email looks like it holds that. Treat such content with care and repeat no more of it ' +
        'than your user needs. Page with `before` set to the answer\'s nextBefore.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        limit: z.number().int().min(1).max(MAX_MESSAGE_PAGE).optional(),
        before: z.number().int().positive().optional().describe('Only messages older than this message id.'),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ leadId, ...query }) => call(null, () => philo.leads.messages(leadId, query)),
  )

  server.registerTool(
    'send_message',
    {
      title: 'Email a lead',
      description:
        'Sends the lead a plain-text email from the business, with the funnel\'s sender name and reply-to, ' +
        'and records it on the lead\'s thread and timeline. It counts as contact. An email cannot be taken ' +
        'back: send only what your user asked you to send. Where the funnel holds agents\' email for ' +
        'approval, it is saved as a draft instead (status "draft") and goes only when a person approves it ' +
        'in Philo; say so to your user. Otherwise the answer is the message as queued; get_lead_thread ' +
        'shows whether it went.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        subject: z.string().min(1).max(MAX_MESSAGE_SUBJECT_LENGTH),
        body: z.string().min(1).max(MAX_MESSAGE_BODY_LENGTH).describe('Plain text; line breaks are kept.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ leadId, ...message }) => call('message', () => philo.leads.sendMessage(leadId, message)),
  )

  server.registerTool(
    'send_chat_message',
    {
      title: 'Message a lead on a chat channel',
      description:
        'Sends the lead a plain-text message on a chat channel the business connected (for example ' +
        '"telegram"), once the lead is on it. list_lead_channels says which channels there are and whether ' +
        'the lead started a chat or opted out. It counts as contact and cannot be taken back: send only what ' +
        'your user asked you to send. Where the funnel holds agents\' messages for approval it is saved as a ' +
        'draft instead (status "draft"); say so to your user. Set draft to save without sending.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        channel: z.string().min(1).max(40),
        body: z.string().min(1).max(4096).describe('Plain text; line breaks are kept.'),
        draft: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ leadId, ...message }) => call('message', () => philo.leads.sendMessage(leadId, message)),
  )

  server.registerTool(
    'list_lead_channels',
    {
      title: 'List a lead\'s chat channels',
      description:
        'The chat channels the business connected (email is not listed) and, for each, the lead\'s address ' +
        'on it (null until the lead starts a chat; a Telegram chat starts from a link a person sends them) ' +
        'and whether they opted out.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ channels: await philo.leads.channels(leadId) })),
  )

  server.registerTool(
    'draft_message',
    {
      title: 'Draft an email to a lead',
      description:
        'Saves a plain-text email to the lead as a draft, never sent by this tool. A person reads it in ' +
        'Philo and approves it, which sends it; there is no tool to approve. Use it when your user wants to ' +
        'check the wording first.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        subject: z.string().min(1).max(MAX_MESSAGE_SUBJECT_LENGTH),
        body: z.string().min(1).max(MAX_MESSAGE_BODY_LENGTH).describe('Plain text; line breaks are kept.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      ...CARD_TOOL,
    },
    ({ leadId, ...message }) =>
      call('message', () => philo.leads.sendMessage(leadId, { ...message, draft: true }), (sent) => emailExtra(sent, appUrl)),
  )

  server.registerTool(
    'update_draft',
    {
      title: 'Edit a draft email',
      description: 'Changes the subject or body of a draft waiting for approval. A sent email cannot be edited.',
      inputSchema: z.object({
        messageId: z.number().int().positive(),
        subject: z.string().min(1).max(MAX_MESSAGE_SUBJECT_LENGTH).optional(),
        body: z.string().min(1).max(MAX_MESSAGE_BODY_LENGTH).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      ...CARD_TOOL,
    },
    ({ messageId, ...patch }) =>
      call('message', () => philo.messages.updateDraft(messageId, patch), (draft) => emailExtra(draft, appUrl)),
  )

  server.registerTool(
    'discard_draft',
    {
      title: 'Discard a draft email',
      description: 'Deletes a draft waiting for approval, for good. Nothing is sent.',
      inputSchema: z.object({ messageId: z.number().int().positive() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ messageId }) =>
      call(null, async () => {
        await philo.messages.discard(messageId)
        return { discarded: messageId }
      }),
  )

  server.registerTool(
    'import_email',
    {
      title: 'Import an email onto a lead',
      description:
        "Files an existing email on the lead's thread from its raw source (the text of a .eml file: headers, a " +
        'blank line, then the body). It keeps its own date, and its direction follows its sender: from one of ' +
        "the business's addresses it is outbound and counts as contact, otherwise inbound and counts as a " +
        'reply. A forward from the business is split into the messages it carries. Nothing is sent. The same ' +
        'message imported twice is stored once (see duplicates).',
      inputSchema: z.object({
        leadId: LEAD_ID,
        eml: z.string().min(1).max(MAX_ATTACHMENT_BYTES).describe('The raw RFC 5322 message.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId, eml }) => call(null, () => philo.leads.importEmail(leadId, eml)),
  )

  server.registerTool(
    'list_unmatched_messages',
    {
      title: 'List emails waiting to be filed',
      description:
        'The review queue: inbound emails that named no lead (mail to the inbox@ address that is not a reply ' +
        'to something Philo sent), newest first. Each carries suggestedLeadIds, leads whose email is the ' +
        "sender's; Philo never files on that guess. Kept 30 days. Page with `before` set to nextBefore.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(MAX_MESSAGE_PAGE).optional(),
        before: z.number().int().positive().optional().describe('Only messages older than this message id.'),
      }),
      annotations: { readOnlyHint: true },
    },
    (query) => call(null, () => philo.messages.unmatched(query)),
  )

  server.registerTool(
    'assign_message',
    {
      title: 'File a queued email on a lead',
      description:
        "Files an email from the review queue on a lead: it joins the lead's thread and timeline and, unless it " +
        "is an automatic reply, moves the lead's last-reply time. Only for a message list_unmatched_messages shows.",
      inputSchema: z.object({
        messageId: z.number().int().positive(),
        leadId: LEAD_ID,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ messageId, leadId }) => call('message', () => philo.messages.assign(messageId, leadId)),
  )

  server.registerTool(
    'discard_message',
    {
      title: 'Discard a queued email',
      description: 'Deletes an email from the review queue for good. Mail already filed on a lead cannot be discarded.',
      inputSchema: z.object({ messageId: z.number().int().positive() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ messageId }) =>
      call(null, async () => {
        await philo.messages.discard(messageId)
        return { discarded: messageId }
      }),
  )

  server.registerTool(
    'add_lead_note',
    {
      title: 'Add a note to a lead',
      description:
        'Appends a note to the lead\'s timeline. The timeline is append-only: a note cannot be ' +
        'edited or removed afterwards. When the note records reaching the lead — a call, email, ' +
        'text or meeting — set `contact`, which moves the lead\'s `lastContactAt`. For a contact ' +
        'that happened earlier, set `contactedAt` too; it cannot be in the future or before the ' +
        'lead was created. A plain note is not a contact. When the note keeps or moves a promise ' +
        '("called, call back Thursday"), set `nextStep` in the same call: null if it is done, or the new ' +
        'one. Philo never clears a next step by itself.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        note: z.string().min(1).max(MAX_NOTE_LENGTH).describe('The note, as plain text.'),
        contact: z.enum(CONTACT_KINDS).optional().describe('How the lead was reached, if this note records a contact.'),
        contactedAt: z
          .string()
          .optional()
          .describe(
            'When the contact happened, if not now: ISO 8601 with a zone, or YYYY-MM-DD for some time ' +
              'that day (today works). Needs `contact`.',
          ),
        nextStep: NEXT_STEP.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ leadId, ...note }) => call('lead', () => philo.leads.addNote(leadId, note)),
  )

  server.registerTool(
    'add_lead_attachment',
    {
      title: 'Attach a file to a lead',
      description:
        `Stores a file on the lead, up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB, and records it on ` +
        'the timeline. Answers with the whole lead; the new file is last in `attachments`.',
      inputSchema: z.object({
        leadId: LEAD_ID,
        filename: z.string().min(1).max(MAX_ATTACHMENT_FILENAME_LENGTH).describe('e.g. "resume.pdf".'),
        contentType: z.string().optional().describe('MIME type, e.g. "application/pdf". Defaults to a generic one.'),
        data: z.base64().describe('The file content, base64-encoded.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args) =>
      call('lead', () =>
        philo.leads.attachments.upload(args.leadId, {
          data: Uint8Array.from(Buffer.from(args.data, 'base64')),
          filename: args.filename,
          contentType: args.contentType,
        }),
      ),
  )

  server.registerTool(
    'get_lead_attachment',
    {
      title: 'Fetch a lead attachment',
      description: 'The content of one file on a lead, as an embedded resource. get_lead lists the ids.',
      inputSchema: z.object({ leadId: LEAD_ID, attachmentId: ATTACHMENT_ID }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const blob = await philo.leads.attachments.download(args.leadId, args.attachmentId)
        const data = Buffer.from(await blob.arrayBuffer())
        return {
          content: [
            {
              type: 'resource',
              resource: {
                uri: `philo://leads/${args.leadId}/attachments/${args.attachmentId}`,
                mimeType: blob.type === '' ? 'application/octet-stream' : blob.type,
                blob: data.toString('base64'),
              },
            },
          ],
        }
      } catch (error) {
        if (error instanceof ApiError) return failure(error.code === '' ? `http_${error.status}` : error.code)
        throw error
      }
    },
  )

  server.registerTool(
    'remove_lead_attachment',
    {
      title: 'Remove a lead attachment',
      description:
        'Deletes a file from the lead for good — the bytes are gone, not hidden. The timeline keeps ' +
        'a record that it was removed, with its name and size.',
      inputSchema: z.object({ leadId: LEAD_ID, attachmentId: ATTACHMENT_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call('lead', () => philo.leads.attachments.remove(args.leadId, args.attachmentId)),
  )

  server.registerTool(
    'delete_lead',
    {
      title: 'Delete a lead',
      description:
        'Permanently erases a lead and everything held about it: contact, answers, details, ' +
        'timeline and files. This cannot be undone. Nothing about the lead is kept apart from its id in ' +
        'the server log, though backups taken before now still hold it, and so does any webhook ' +
        'receiver that was sent the lead before. ' +
        'Only call it when the user has explicitly asked for this lead to be deleted. To take a ' +
        'lead out of the funnel without erasing it, move it to a terminal stage instead.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) =>
      call(null, async () => {
        await philo.leads.delete(args.leadId)
        return { deleted: args.leadId }
      }),
  )

  server.registerTool(
    'list_stages',
    {
      title: 'List funnel stages',
      description:
        'The funnel in order, with how many leads sit in each stage. Stage names are the ' +
        'operator\'s and can be anything — read them rather than assuming the defaults.',
      inputSchema: z.object({ funnelId: SCOPE }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('stages', () => philo.stages.list(undefined, args.funnelId)),
  )

  server.registerTool(
    'create_stage',
    {
      title: 'Create a funnel stage',
      description:
        'Appends a stage to the end of the funnel; call reorder_stages to place it elsewhere. ' +
        'Names need not be unique. A terminal stage is one a lead finishes in, such as Hired or ' +
        'Rejected. A funnel already at the stage limit refuses with too_many_stages.',
      inputSchema: z.object({
        funnelId: SCOPE,
        name: STAGE_NAME,
        isTerminal: z.boolean().optional().describe('Whether leads finish here. Defaults to false.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args) => call('stage', () => philo.stages.create(args.name, args.isTerminal ?? false, args.funnelId)),
  )

  server.registerTool(
    'update_stage',
    {
      title: 'Update a funnel stage',
      description:
        'Renames a stage, changes whether it is terminal, sets the field it asks for, or sets what leads see on ' +
        'the lead portal while here. A field you leave out is ' +
        'unchanged. Leads in the stage stay where they are.',
      inputSchema: z.object({
        stageId: STAGE_ID,
        name: STAGE_NAME.optional(),
        isTerminal: z.boolean().optional().describe('Whether leads finish here.'),
        askFieldId: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe(
            'A typed field of the same funnel (list_fields) that Philo asks a person to fill when they move a lead ' +
              'into this stage, such as a close reason on a terminal stage; null stops asking. The person may skip it, ' +
              'and moves made by rules, the API or agents are never asked. Another funnel\'s field is refused with ' +
              'invalid_ask_field.',
          ),
        portalLabel: z
          .string()
          .max(120)
          .nullable()
          .optional()
          .describe(
            'What a lead sees as their status on the lead portal while in this stage, e.g. "Interview booked". ' +
              'Null or empty shows a neutral line, so the stage name is never shown to leads.',
          ),
        portalMessage: z
          .string()
          .max(2000)
          .nullable()
          .optional()
          .describe('A longer note under the portal status, written for the lead. Null or empty shows none.'),
        portalRequests: z
          .object({
            fields: z.array(z.string()).max(20).describe('Field keys of this stage\'s funnel to ask the lead for.'),
            files: z
              .array(
                z.object({
                  id: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
                  label: z.string().max(200),
                  help: z.string().max(500).nullable(),
                  accept: z.enum(['documents', 'images', 'any']),
                }),
              )
              .max(10)
              .describe('Named files to ask the lead to upload.'),
            meetings: z
              .array(z.number().int().positive())
              .max(10)
              .default([])
              .describe('Meeting type ids the portal offers as "Book a time".'),
          })
          .nullable()
          .optional()
          .describe(
            'What the lead portal asks a lead in this stage for, shown only while still missing. Replaces the whole ' +
              'list; null asks for nothing. A field the funnel lacks is refused with invalid_portal_requests.',
          ),
      }),
      // The old name is overwritten and nothing records what it was. Not additive.
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ stageId, ...patch }) => call('stage', () => philo.stages.update(stageId, patch)),
  )

  // Follow-up sequences — ADR-0035.
  const SEQUENCE_STEP = z.object({
    delayMinutes: z
      .number()
      .int()
      .min(0)
      .max(129_600)
      .describe('Minutes to wait: from entering the stage for the first step, from the previous step after.'),
    channel: z.string().min(1).max(32).optional().describe('"email" (the default) or a chat channel such as "telegram".'),
    subject: z.string().max(200).optional().describe('Required for email; ignored for chat. Template, e.g. {{lead.name}}.'),
    body: z.string().min(1).max(10_000).describe('Plain-text template, rendered like a stage email.'),
    sendMode: z
      .enum(['draft', 'send'])
      .optional()
      .describe('"draft" (the default) waits for a person to approve; "send" goes on its own unless the funnel holds mail.'),
    waitForVisit: z
      .boolean()
      .optional()
      .describe(
        'Once due, hold the step until the lead starts a new visit on the business website (needs website tracking). Default false.',
      ),
  })

  server.registerTool(
    'get_stage_sequence',
    {
      title: 'Read a stage\'s follow-up sequence',
      description:
        'The steps a lead entering this stage is sent over time, whether the sequence is on, and whether steps ' +
        'wait for business hours (Monday to Friday, 9:00 to 17:00 in the business\'s time zone).',
      inputSchema: z.object({ stageId: STAGE_ID }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ stageId }) => call('sequence', () => philo.stages.sequence(stageId)),
  )

  server.registerTool(
    'set_stage_sequence',
    {
      title: 'Set a stage\'s follow-up sequence',
      description:
        'Turns the sequence on or off and, when steps are given, replaces them all (at most 10). It starts only ' +
        'for leads that enter the stage from now on, and stops for a lead who replies on any channel or leaves ' +
        'the stage. Turning it off stops every run in the stage. Preview first with preview_stage_sequence.',
      inputSchema: z.object({
        stageId: STAGE_ID,
        enabled: z.boolean().optional(),
        businessHours: z.boolean().optional(),
        steps: z.array(SEQUENCE_STEP).max(10).optional(),
      }),
      // A step set to "send" emails real leads later, unattended.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ stageId, ...patch }) => call('sequence', () => philo.stages.setSequence(stageId, patch)),
  )

  server.registerTool(
    'preview_stage_sequence',
    {
      title: 'Preview a stage\'s follow-up sequence',
      description:
        'Renders each step for a lead, or for a sample lead when leadId is left out. Pass steps to preview ' +
        'changes before saving them; without steps it renders the saved ones. Sends nothing.',
      inputSchema: z.object({
        stageId: STAGE_ID,
        leadId: LEAD_ID.optional(),
        steps: z.array(SEQUENCE_STEP).max(10).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ stageId, ...input }) => call(null, async () => ({ steps: await philo.stages.previewSequence(stageId, input) })),
  )

  // Booking links — ADR-0036.
  server.registerTool(
    'list_booking_types',
    {
      title: 'List meeting types',
      description:
        'The meeting types leads can book (name, length, weekly hours on the business\'s clock, location, the ' +
        'stage a booking moves the lead to) and each one\'s public page. get_lead_booking_links gives a lead\'s own link.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    () => call(null, async () => ({ types: await philo.bookingTypes.list() })),
  )

  server.registerTool(
    'get_lead_booking_links',
    {
      title: 'Get a lead\'s booking links',
      description:
        'The lead\'s own link to each enabled meeting type. Sent to the lead, it lets them pick a time without ' +
        'giving their details again; the booking sets their next step and sends them a calendar invite.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ links: await philo.leads.bookingLinks(leadId) })),
  )

  server.registerTool(
    'get_lead_portal_link',
    {
      title: 'Get a lead\'s portal link',
      description:
        'The lead\'s live link to the lead portal, where they see their status, or null if none is live; and whether ' +
        'the portal is on. Templates can carry it with {{portal_link}}, which issues one when needed.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true },
    },
    ({ leadId }) => call(null, async () => ({ portal: await philo.leads.portalLink(leadId) })),
  )

  server.registerTool(
    'issue_lead_portal_link',
    {
      title: 'Issue a new portal link for a lead',
      description:
        'A fresh link to the lead portal for this lead. The old link stops working, so use it when the old one ' +
        'was lost or forwarded. Refused with portal_off while the portal is turned off in Settings.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    ({ leadId }) => call(null, async () => ({ portal: await philo.leads.issuePortalLink(leadId) })),
  )

  server.registerTool(
    'list_lead_bookings',
    {
      title: 'List a lead\'s meetings',
      description: 'The lead\'s booked and cancelled meetings, newest first, with their times in UTC.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ bookings: await philo.leads.bookings(leadId) })),
  )

  // Website activity — ADR-0037.
  server.registerTool(
    'get_lead_visits',
    {
      title: 'Get a lead\'s website visits',
      description:
        'The lead\'s visits to the business\'s website, newest first: when, how they arrived (referring site, ' +
        'UTM tags), and the pages they viewed. Empty when site tracking is off or the visitor was never joined to ' +
        'this lead (by a form or a tracked email link).',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ visits: await philo.leads.visits(leadId) })),
  )

  // Web chat — ADR-0038. Read-only here: answering a visitor live is for people (and 17.3's AI policy).
  server.registerTool(
    'list_chats',
    {
      title: 'List website chats',
      description:
        'Chats from the chat widget on the business\'s website, newest activity first. A chat with a leadId is ' +
        'joined to that lead (its messages are also in the lead\'s messages); one without is an anonymous visitor.',
      inputSchema: z.object({ status: z.enum(['open', 'closed', 'all']).optional().describe('Default open.') }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ status }) => call('chats', () => philo.chats.list(status)),
  )

  server.registerTool(
    'get_desk',
    {
      title: 'See open conversations',
      description:
        'Every open conversation, newest activity first: leads whose last message came in unanswered, and open ' +
        'website chats. Each says whether it is waiting for an answer and who claimed it ("I\'ve got this"), if ' +
        'anyone. Use it to tell your user what needs answering.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    () => call(null, async () => ({ items: (await philo.desk.get()).items })),
  )

  server.registerTool(
    'get_chat',
    {
      title: 'Read a website chat',
      description:
        'One chat and what was said in it, as the visitor sees it, with whether the visitor has it open right now.',
      inputSchema: z.object({ chatId: z.number().int().positive() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ chatId }) => call(null, () => philo.chats.get(chatId)),
  )

  server.registerTool(
    'cancel_booking',
    {
      title: 'Cancel a meeting',
      description:
        'Cancels a booked meeting and emails the lead (and the host) a cancellation that removes it from their ' +
        'calendar. Cannot be undone; the lead can book again from their link.',
      inputSchema: z.object({ bookingId: z.number().int().positive().describe('The booking id.') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    ({ bookingId }) => call('booking', () => philo.bookings.cancel(bookingId)),
  )

  server.registerTool(
    'get_lead_sequence',
    {
      title: 'Read a lead\'s follow-up sequence',
      description:
        'The lead\'s latest sequence run: active, done or stopped (and why), steps taken, and when the next ' +
        'step is due. Null when the lead never had one.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ run: await philo.leads.sequence(leadId) })),
  )

  server.registerTool(
    'stop_lead_sequence',
    {
      title: 'Stop a lead\'s follow-up sequence',
      description:
        'Stops the lead\'s active sequence so no further steps are drafted or sent. Drafts it already made ' +
        'stay. Stopping a lead with no active sequence does nothing.',
      inputSchema: z.object({ leadId: LEAD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ leadId }) => call(null, async () => ({ run: await philo.leads.stopSequence(leadId) })),
  )

  server.registerTool(
    'reorder_stages',
    {
      title: 'Reorder the funnel',
      description:
        'Sets the order of the whole funnel. Pass every stage id, each exactly once, in the new ' +
        'order. A partial list or a repeated id is refused with invalid_order and nothing moves. Call list_stages ' +
        'for the ids.',
      inputSchema: z.object({
        funnelId: SCOPE,
        stageIds: z.array(STAGE_ID).min(1).describe('Every stage id of that funnel, first stage first.'),
      }),
      // Replaces the previous order wholesale. Not additive.
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    (args) => call('stages', () => philo.stages.reorder(args.stageIds, args.funnelId)),
  )

  server.registerTool(
    'delete_stage',
    {
      title: 'Delete a funnel stage',
      description:
        'Deletes an empty stage and answers with the funnel that remains. A stage that still ' +
        'holds leads, spam included, is refused with stage_not_empty: move them first. The last ' +
        'stage is refused with last_stage, because intake files every new lead under the first.',
      inputSchema: z.object({ stageId: STAGE_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) => call('stages', () => philo.stages.delete(args.stageId)),
  )

  server.registerTool(
    'list_fields',
    {
      title: 'List a funnel\'s typed fields',
      description:
        'The typed fields a funnel defines, in order: key, label, type (text, number, date, boolean, ' +
        'select, multi_select), options for the selects, and the intake form keys that fill each one. ' +
        'Leads in the funnel carry their values in `fieldValues` by key. A funnel starts with none.',
      inputSchema: z.object({ funnelId: FUNNEL_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('fields', () => philo.funnels.fields.list(args.funnelId)),
  )

  server.registerTool(
    'create_field',
    {
      title: 'Create a typed field',
      description:
        'Adds a typed field to the end of a funnel. Its key and type are fixed once created, so choose ' +
        'them with care: the key is a slug (lowercase letters, digits, underscores, starting with a letter) ' +
        'unique in the funnel. Existing leads are not filled; fill_field_from_intake does that on request.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        key: z.string().min(1).max(64).describe('e.g. "years_experience". Fixed once created.'),
        label: z.string().min(1).max(MAX_FIELD_TEXT_LENGTH).describe('What a person sees.'),
        type: z.enum(FIELD_TYPES).describe('Fixed once created.'),
        options: FIELD_OPTIONS.optional(),
        intakeKeys: INTAKE_KEYS.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ funnelId, ...field }) => call('field', () => philo.funnels.fields.create(funnelId, field)),
  )

  server.registerTool(
    'update_field',
    {
      title: 'Update a typed field',
      description:
        'Changes a field\'s label, options or intake keys; a part you leave out is unchanged. Key and ' +
        'type cannot change. Removing an option keeps the values that used it on leads, where they ' +
        'show as not matching an option. Removing an option a stage rule names is refused with ' +
        'field_in_use, naming the rules.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        fieldId: FIELD_ID,
        label: z.string().min(1).max(MAX_FIELD_TEXT_LENGTH).optional(),
        options: FIELD_OPTIONS.optional().describe('The complete new list of choices.'),
        intakeKeys: INTAKE_KEYS.optional().describe('The complete new list of intake keys.'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ funnelId, fieldId, ...patch }) => call('field', () => philo.funnels.fields.update(funnelId, fieldId, patch)),
  )

  server.registerTool(
    'reorder_fields',
    {
      title: 'Reorder a funnel\'s fields',
      description:
        'Sets the order of all of a funnel\'s fields. Pass every field id, each once, in the new order; ' +
        'a partial list is refused with invalid_order and nothing moves.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, fieldIds: z.array(FIELD_ID).min(1) }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    (args) => call('fields', () => philo.funnels.fields.reorder(args.funnelId, args.fieldIds)),
  )

  server.registerTool(
    'delete_field',
    {
      title: 'Delete a typed field',
      description:
        'Deletes the definition and answers with the fields that remain. Values already on leads are ' +
        'kept and show as extras that can be cleared; nothing a person entered is deleted. Refused with ' +
        'field_in_use, naming the rules, while a stage rule tests the field.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, fieldId: FIELD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) => call('fields', () => philo.funnels.fields.delete(args.funnelId, args.fieldId)),
  )

  server.registerTool(
    'fill_field_from_intake',
    {
      title: 'Fill a field from intake answers',
      description:
        'For every lead in the funnel with no value for this field, reads its intake answers under the ' +
        'field\'s intake keys and fills the field, converting to its type. Leads that already have a ' +
        'value are left alone; an answer that does not fit is flagged in `fieldIssues`. Answers with ' +
        'how many leads were filled and how many flagged.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, fieldId: FIELD_ID }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) => call(null, () => philo.funnels.fields.fillFromIntake(args.funnelId, args.fieldId)),
  )

  const FORM_ID = z.number().int().positive().describe('The intake form id, from list_funnels (a funnel\'s `forms`).')
  const QUESTION = z
    .record(z.string(), z.unknown())
    .describe(
      'A question: `id` (a slug unique in the form), `kind` (contact, field, text, file, consent), `label`, ' +
        'optional `help` and `required`. contact takes `contact` (name, email or phone); field takes `field` ' +
        '(a typed field key of the funnel); text takes `multiline`; file takes `accept` (documents, images, ' +
        'any) and `maxFiles` (at most 5 over the form). Any question may take `showIf: { question, answers }` ' +
        'naming an earlier yes/no or choice question and the answers ("yes"/"no", or option values) that show it.',
    )

  server.registerTool(
    'get_form',
    {
      title: 'Get an intake form',
      description:
        'An intake form: its intake URL, and the page Philo serves for it (`pageUrl`, `definition`), ' +
        'or null when the form has no page and only takes posts from the operator\'s own website.',
      inputSchema: z.object({ formId: FORM_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('form', () => philo.forms.get(args.formId)),
  )

  server.registerTool(
    'set_form_page',
    {
      title: 'Set the page Philo serves for a form',
      description:
        'Replaces the questions of the page Philo serves for an intake form, or with `definition: null` ' +
        'stops serving it. The form must ask for an email or a phone (a contact question), and if it ' +
        'asks for only one, that one is required. Field questions name the funnel\'s typed fields ' +
        '(list_fields). Refused with invalid_definition and `key` naming the part at fault.',
      inputSchema: z.object({
        formId: FORM_ID,
        definition: z
          .object({
            title: z.string(),
            intro: z.string().nullable().optional(),
            submitLabel: z.string().optional(),
            successMessage: z.string().optional(),
            redirectUrl: z.string().nullable().optional(),
            accent: z.string().nullable().optional().describe('#rrggbb'),
            questions: z.array(QUESTION).min(1).max(50),
          })
          .nullable(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) =>
      call('form', () =>
        philo.forms.setDefinition(args.formId, args.definition as Parameters<typeof philo.forms.setDefinition>[1]),
      ),
  )

  server.registerTool(
    'list_checklist_items',
    {
      title: 'List a funnel\'s screening checklist',
      description:
        'The screening checklist items a funnel defines, in order: key and question. Leads in the ' +
        'funnel carry their results in `checklist` by key, and `checklistStatus` rolls them up. A ' +
        'funnel starts with none.',
      inputSchema: z.object({ funnelId: FUNNEL_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('items', () => philo.funnels.checklist.list(args.funnelId)),
  )

  server.registerTool(
    'create_checklist_item',
    {
      title: 'Add a screening checklist item',
      description:
        'Adds a question to the end of a funnel\'s checklist. Its key is fixed once created: a slug ' +
        '(lowercase letters, digits, underscores, starting with a letter) unique in the funnel. Leads ' +
        'that had passed every item turn pending until this one is answered. Results kept from a deleted ' +
        'item with the same key count again. The checklist is the ' +
        'business\'s own screening aid; do not use it to build a regulated or compliance form.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        key: z.string().min(1).max(64).describe('e.g. "weekends". Fixed once created.'),
        question: z.string().min(1).max(MAX_CHECKLIST_TEXT_LENGTH).describe('What a person checks.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ funnelId, ...item }) => call('item', () => philo.funnels.checklist.create(funnelId, item)),
  )

  server.registerTool(
    'update_checklist_item',
    {
      title: 'Reword a screening checklist item',
      description: 'Changes an item\'s question. Its key cannot change. Results already recorded stay.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        itemId: CHECKLIST_ITEM_ID,
        question: z.string().min(1).max(MAX_CHECKLIST_TEXT_LENGTH),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ funnelId, itemId, question }) => call('item', () => philo.funnels.checklist.update(funnelId, itemId, { question })),
  )

  server.registerTool(
    'reorder_checklist_items',
    {
      title: 'Reorder a funnel\'s checklist',
      description:
        'Sets the order of all of a funnel\'s checklist items. Pass every item id, each once, in the new ' +
        'order; a partial list is refused with invalid_order and nothing moves.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, itemIds: z.array(CHECKLIST_ITEM_ID).min(1) }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    (args) => call('items', () => philo.funnels.checklist.reorder(args.funnelId, args.itemIds)),
  )

  server.registerTool(
    'delete_checklist_item',
    {
      title: 'Delete a screening checklist item',
      description:
        'Deletes the item and answers with the items that remain. Results already recorded on leads ' +
        'are kept and shown apart; they no longer count toward checklistStatus. Refused with ' +
        'checklist_item_in_use, naming the rules, while a stage rule tests the item.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, itemId: CHECKLIST_ITEM_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) => call('items', () => philo.funnels.checklist.delete(args.funnelId, args.itemId)),
  )

  server.registerTool(
    'list_stage_rules',
    {
      title: 'List a funnel\'s stage rules',
      description:
        'The automatic moves a funnel defines. A lead in fromStageId moves to toStageId once every ' +
        'condition holds: the time condition if there is one (`hours` in the stage for time_in_stage, ' +
        'or `hours` without contact counted from the later of the last contact and the stage entry for ' +
        'no_contact), and every one of `answers`, conditions on its typed field values and checklist ' +
        'results. A rule with no time condition moves a lead within a minute of its answers fitting. ' +
        'A move made by a rule shows on the timeline with actor rule:<id>.',
      inputSchema: z.object({ funnelId: FUNNEL_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('rules', () => philo.funnels.rules.list(args.funnelId)),
  )

  const FIELD_ANSWER = z
    .object({
      field: z.string().describe('A field key, from list_fields.'),
      op: z.enum(FIELD_ANSWER_OPS),
      value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
    })
    .describe(
      'A condition on a typed field. Every type takes set and empty (no value). text: eq (exact). ' +
        'number: eq, gt, gte, lt, lte. date: eq, before, onOrBefore, after, onOrAfter, with a ' +
        'YYYY-MM-DD value. boolean: eq. select: in, multi_select: includes (any of), both with a list ' +
        'of option values.',
    )

  const CHECKLIST_ANSWER = z
    .object({ checklist: z.enum(CHECKLIST_ANSWER_STATUSES) })
    .describe('The overall checklist result: pass, flag or pending.')
  const CHECK_ANSWER = z
    .object({
      check: z.string().describe('A checklist item key, from list_checklist_items.'),
      result: z.enum(CHECKLIST_RESULTS),
    })
    .describe('One checklist item\'s result; unknown also matches an item with no result yet.')

  const RULE_SHAPE = {
    fromStageId: STAGE_ID.describe('The stage the rule watches.'),
    condition: z
      .enum(RULE_CONDITIONS)
      .nullable()
      .describe('time_in_stage, or no_contact (no contact logged for `hours`). Null, or left out, for a rule that tests only answers.'),
    hours: z.number().int().min(1).max(MAX_RULE_HOURS).nullable().describe('With condition; null without it.'),
    answers: z
      .array(z.union([FIELD_ANSWER, CHECKLIST_ANSWER, CHECK_ANSWER]))
      .max(MAX_RULE_ANSWERS)
      .describe(
        'Conditions on typed field values and checklist results, all of which must hold. A rule needs a time condition, answers, a visit path, or any mix.',
      ),
    visitPath: z
      .string()
      .max(200)
      .regex(/^\/[^?#\s]*$/)
      .nullable()
      .describe(
        'Only once the lead viewed a page on the business website whose path starts with this, after entering the stage: "/pricing", or "/" for any page. Needs website tracking. Null drops it.',
      ),
    toStageId: STAGE_ID.describe('Where the lead moves. Another stage of the same funnel.'),
  }

  server.registerTool(
    'create_stage_rule',
    {
      title: 'Add a stage rule',
      description:
        'Adds a rule, always disabled. It applies to leads already in its stage, so before enabling it ' +
        'call preview_stage_rule and show the person who would move.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        fromStageId: RULE_SHAPE.fromStageId,
        condition: RULE_SHAPE.condition.optional(),
        hours: RULE_SHAPE.hours.optional(),
        answers: RULE_SHAPE.answers.optional(),
        visitPath: RULE_SHAPE.visitPath.optional(),
        toStageId: RULE_SHAPE.toStageId,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    ({ funnelId, ...rule }) => call('rule', () => philo.funnels.rules.create(funnelId, rule)),
  )

  server.registerTool(
    'preview_stage_rule',
    {
      title: 'Preview a stage rule',
      description:
        'Who the rule would move right now: `total`, and the leads longest in the stage first. Changes ' +
        'nothing. Pass any of fromStageId, condition, hours, answers or toStageId to preview an edit ' +
        'before saving it.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, ruleId: RULE_ID, ...partialShape() }),
      annotations: { readOnlyHint: true },
      ...CARD_TOOL,
    },
    ({ funnelId, ruleId, ...draft }) =>
      call(null, () => philo.funnels.rules.preview(funnelId, ruleId, draft), () => ruleExtra(philo, funnelId, ruleId, draft, appUrl)),
  )

  server.registerTool(
    'enable_stage_rule',
    {
      title: 'Turn on a stage rule',
      description:
        'Turns the rule on; it starts moving leads within a minute, including leads already meeting its ' +
        'conditions. Show the person the preview_stage_rule result first and pass its `total` as ' +
        'expectedCount, once they agree. Refused with preview_changed (and the new count) if more leads ' +
        'would move now than that: preview again. Refused with rule_cycle (naming the rules) if a rule ' +
        'with no time condition would close a loop of such rules: give one of them a time condition.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, ruleId: RULE_ID, expectedCount: z.number().int().min(0) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call('rule', () => philo.funnels.rules.enable(args.funnelId, args.ruleId, args.expectedCount)),
  )

  server.registerTool(
    'update_stage_rule',
    {
      title: 'Change or turn off a stage rule',
      description:
        'Changes stages, the time condition (condition: null drops it) or answers (the whole list), or ' +
        'turns the rule off with enabled: false. To turn it on, use enable_stage_rule. Changing what an ' +
        'enabled rule tests needs expectedCount, the total preview_stage_rule showed for the edit.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        ruleId: RULE_ID,
        ...partialShape(),
        enabled: z.literal(false).optional(),
        expectedCount: z.number().int().min(0).optional(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ funnelId, ruleId, ...patch }) => call('rule', () => philo.funnels.rules.update(funnelId, ruleId, patch)),
  )

  server.registerTool(
    'delete_stage_rule',
    {
      title: 'Delete a stage rule',
      description: 'Deletes the rule and answers with the rules that remain. Moves it already made stay.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, ruleId: RULE_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) => call('rules', () => philo.funnels.rules.delete(args.funnelId, args.ruleId)),
  )

  function partialShape() {
    return {
      fromStageId: RULE_SHAPE.fromStageId.optional(),
      condition: RULE_SHAPE.condition.optional(),
      hours: RULE_SHAPE.hours.optional(),
      answers: RULE_SHAPE.answers.optional(),
      visitPath: RULE_SHAPE.visitPath.optional(),
      toStageId: RULE_SHAPE.toStageId.optional(),
    }
  }

  server.registerTool(
    'list_email_templates',
    {
      title: 'List email templates',
      description:
        'The funnel\'s templates with their Handlebars source: new_lead_notify to the business and ' +
        'new_lead_ack to the lead, both on arrival, then any stage_changed:<stage id> emails, which ' +
        'go only when a person moving a lead into that stage chooses to send them.',
      inputSchema: z.object({ funnelId: SCOPE }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('templates', () => philo.emailTemplates.list(undefined, args.funnelId)),
  )

  server.registerTool(
    'get_email_template',
    {
      title: 'Get an email template',
      description: 'One template, with its Handlebars source and whether it is enabled.',
      inputSchema: z.object({ funnelId: SCOPE, trigger: TRIGGER }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('template', () => philo.emailTemplates.get(args.trigger, undefined, args.funnelId)),
  )

  server.registerTool(
    'update_email_template',
    {
      title: 'Update an email template',
      description:
        'Saves a template. A field you leave out is unchanged. Handlebars source, HTML-escaped ' +
        'by default; available variables are {{lead.name}}, {{lead.email}}, {{lead.phone}}, ' +
        '{{lead.source}}, {{lead.fields.*}}, {{business.name}}, {{funnel.name}} and {{lead_url}}. Source that ' +
        'does not compile is refused with the message Handlebars gave, and nothing is saved. ' +
        'This changes what real leads are sent from the next one onwards — preview first. ' +
        'Saving a stage_changed:<stage id> template that does not exist yet creates it, and needs ' +
        'both subject and body. Every template email also has a plain-text part: made from the ' +
        'rendered HTML (links as "label (url)") unless textBody gives its own source, not HTML-escaped; ' +
        'textBody null goes back to the made text.',
      inputSchema: z.object({
        funnelId: SCOPE,
        trigger: TRIGGER,
        subject: z.string().min(1).max(MAX_TEMPLATE_SUBJECT_LENGTH).optional(),
        body: z.string().min(1).max(MAX_TEMPLATE_BODY_LENGTH).optional().describe('HTML body.'),
        textBody: z
          .string()
          .max(MAX_TEMPLATE_BODY_LENGTH)
          .nullable()
          .optional()
          .describe('Plain-text part source; null to make it from the HTML again.'),
        enabled: z.boolean().optional().describe('False stops this email being sent at all.'),
      }),
      // The previous source is gone, there is no version history, and
      // `enabled: false` switches off the channel ADR-0004 makes the guaranteed
      // one. Not additive, so not `destructiveHint: false`.
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ trigger, funnelId, ...patch }) =>
      call('template', () => philo.emailTemplates.update(trigger, patch, funnelId)),
  )

  server.registerTool(
    'delete_email_template',
    {
      title: "Delete a stage's email",
      description:
        'Removes a stage_changed:<stage id> template, so moving a lead into that stage offers no email. ' +
        'The two arrival emails cannot be deleted; switch one off with update_email_template instead.',
      inputSchema: z.object({ funnelId: SCOPE, trigger: TRIGGER }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ trigger, funnelId }) => call(null, async () => {
      await philo.emailTemplates.delete(trigger, funnelId)
      return { deleted: trigger }
    }),
  )

  server.registerTool(
    'preview_email_template',
    {
      title: 'Preview an email template',
      description:
        'Renders a template and saves nothing, so you can iterate without sending anything. ' +
        'Pass subject and body to preview a draft; leave them out to render what is stored. ' +
        'The answer includes the plain-text part (text) and whether it was made from the HTML. ' +
        'Without leadId it renders against a built-in sample lead, so it works on an instance ' +
        'that has no leads yet.',
      inputSchema: z.object({
        funnelId: SCOPE,
        trigger: TRIGGER,
        subject: z.string().min(1).max(MAX_TEMPLATE_SUBJECT_LENGTH).optional(),
        body: z.string().min(1).max(MAX_TEMPLATE_BODY_LENGTH).optional(),
        textBody: z.string().max(MAX_TEMPLATE_BODY_LENGTH).nullable().optional(),
        leadId: z.number().int().positive().optional().describe('Render against this real lead.'),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ trigger, funnelId, ...input }) =>
      call('preview', () => philo.emailTemplates.preview(trigger, input, funnelId)),
  )

  registerFunnelTools(server, philo)
  registerWebhookTools(server, philo)
  registerConversionTools(server, philo)

  return server
}

/**
 * The tools that need an admin — ADR-0012: funnel and stage changes, email
 * templates (reads included, as all of /settings is admin) and webhooks. A
 * user's server does not register them, so `tools/list` shows a user only what
 * they can call; the API still refuses each call on its own, which is what
 * holds if a role changes between the listing and the call.
 */
export const ADMIN_TOOLS: ReadonlySet<string> = new Set([
  'create_funnel',
  'update_funnel',
  'delete_funnel',
  'create_stage',
  'update_stage',
  'reorder_stages',
  'delete_stage',
  'set_stage_sequence',
  'preview_stage_sequence',
  'create_field',
  'update_field',
  'reorder_fields',
  'delete_field',
  'fill_field_from_intake',
  'set_form_page',
  'create_checklist_item',
  'update_checklist_item',
  'reorder_checklist_items',
  'delete_checklist_item',
  'create_stage_rule',
  'preview_stage_rule',
  'enable_stage_rule',
  'update_stage_rule',
  'delete_stage_rule',
  'list_email_templates',
  'get_email_template',
  'update_email_template',
  'delete_email_template',
  'preview_email_template',
  'list_webhooks',
  'create_webhook',
  'update_webhook',
  'test_webhook',
  'delete_webhook',
  'create_conversion_connection',
  'update_conversion_connection',
  'test_conversion_connection',
  'delete_conversion_connection',
  'list_conversion_suppressions',
  'delete_conversion_suppression',
])

/**
 * Makes `registerTool` drop the admin tools. Removed straight after
 * registering, before the server connects, so no list-changed notice is sent
 * and the registration code above stays one flat list.
 */
function hideAdminTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    const tool = register(name, ...rest)
    if (ADMIN_TOOLS.has(name)) tool.remove()
    return tool
  }) as typeof server.registerTool
}

const FUNNEL_SETTINGS = {
  fromName: z
    .string()
    .max(MAX_SETTINGS_NAME_LENGTH)
    .optional()
    .describe("Sender display name for this funnel's email. Empty inherits the instance's."),
  fromAddress: z
    .string()
    .max(MAX_EMAIL_LENGTH)
    .optional()
    .describe(
      "From address for this funnel's email. Empty inherits the instance's. The mail provider has to " +
        'allow sending as it (a verified domain or an allowed send-as address).',
    ),
  replyTo: z
    .string()
    .max(MAX_EMAIL_LENGTH)
    .optional()
    .describe("Where replies to this funnel's acknowledgment go. Empty inherits the instance's."),
  notifyRecipients: z
    .array(z.string().max(MAX_EMAIL_LENGTH))
    .max(MAX_NOTIFY_RECIPIENTS)
    .optional()
    .describe('Who gets the new-lead notification. Empty: everyone who can sign in.'),
}

/** Funnels — ADR-0009: each intake flow with its own stages, forms, templates and senders. */
function registerFunnelTools(server: McpServer, philo: PhiloClient): void {
  server.registerTool(
    'list_funnels',
    {
      title: 'List funnels',
      description:
        "Every funnel: its name, whether it is the default, its sender settings, how many leads it " +
        "holds, and its intake forms with the URL a website posts to. The mail server and business " +
        'name are instance-wide; a funnel overrides only the sender settings it names.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () => call('funnels', () => philo.funnels.list()),
  )

  server.registerTool(
    'create_funnel',
    {
      title: 'Create a funnel',
      description:
        'A new intake flow, born with the default stages, both email templates and one intake ' +
        'form. Rename its stages and edit its templates afterwards.',
      inputSchema: z.object({ name: z.string().min(1).max(MAX_FUNNEL_NAME_LENGTH) }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (args) => call('funnel', () => philo.funnels.create(args.name)),
  )

  server.registerTool(
    'update_funnel',
    {
      title: 'Update a funnel',
      description:
        'Renames a funnel or changes its sender settings. A field you leave out is unchanged; an ' +
        'empty value clears the override so the instance setting applies again.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        name: z.string().min(1).max(MAX_FUNNEL_NAME_LENGTH).optional(),
        ...FUNNEL_SETTINGS,
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ funnelId, ...patch }) => call('funnel', () => philo.funnels.update(funnelId, patch)),
  )

  server.registerTool(
    'delete_funnel',
    {
      title: 'Delete a funnel',
      description:
        'Deletes an empty funnel with its stages, templates and intake forms — its form URLs stop ' +
        'working. A funnel holding leads is refused with funnel_not_empty; the last funnel with last_funnel.',
      inputSchema: z.object({ funnelId: FUNNEL_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (args) => call('funnels', () => philo.funnels.delete(args.funnelId)),
  )

  server.registerTool(
    'funnel_report',
    {
      title: 'Funnel report',
      description:
        "How a funnel performs over a range of days, for the leads created in it (spam left out; erased " +
        'leads are gone and not counted). Gives new leads by week, how many reached each stage and are ' +
        'in it now, time in stage (median and 90th percentile, in seconds), who moved leads (person, ' +
        'rule, agent, system), a breakdown by form, UTM source/medium/campaign or ad platform with ' +
        'conversion to an optional target stage, and close reasons. Days are in the business time ' +
        'zone; default is the last 90 days.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        from: DAY.optional().describe('First day, inclusive. Default: 89 days before `to`.'),
        to: DAY.optional().describe('Last day, inclusive. Default: today. At most 366 days after `from`.'),
        target: z.number().int().positive().optional().describe('A stage id of this funnel, from list_stages.'),
        by: z.enum(['form', 'utm_source', 'utm_medium', 'utm_campaign', 'platform']).optional().describe('Default form.'),
        model: z
          .enum(['lead', 'first_touch', 'last_touch', 'linear'])
          .optional()
          .describe(
            'Credit for UTM and platform breakdowns. Default lead (the attribution the lead arrived with); first_touch, last_touch or linear read the lead\'s website visits before it became a lead (needs website tracking). linear gives fractional counts.',
          ),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ funnelId, ...query }) => call('report', () => philo.funnels.report(funnelId, query)),
  )
}

const AUTH_HEADER = z
  .object({
    name: z.string().trim().min(1).max(MAX_AUTH_HEADER_NAME_LENGTH).describe('e.g. Authorization or X-Api-Key.'),
    value: z.string().trim().min(1).max(MAX_AUTH_HEADER_VALUE_LENGTH).describe('e.g. "Bearer <token>". Never listed back.'),
  })
  .describe(
    'A header sent on every delivery beside the signature, for a receiver that authenticates by a static key.',
  )

/**
 * Webhooks — ADR-0010: changes posted to a URL as they happen, signed with a
 * secret; ADR-0011: optionally with a header the receiver authenticates by.
 */
function registerWebhookTools(server: McpServer, philo: PhiloClient): void {
  server.registerTool(
    'list_webhooks',
    {
      title: 'List webhooks',
      description:
        'Every registered webhook: its URL, the funnel it is scoped to (null for every funnel), the ' +
        'event types it receives (empty for all), the name of the auth header it sends (null for none) ' +
        'and how its last delivery went. Secrets and auth header values are never listed.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () => call('webhooks', () => philo.webhooks.list()),
  )

  server.registerTool(
    'create_webhook',
    {
      title: 'Register a webhook',
      description:
        'Posts each change to `url` as JSON while Philo runs: lead.created, lead.updated, ' +
        'lead.stage_changed, lead.deleted (id only), funnel.changed, lead.message (an email sent or ' +
        'received on a lead: ids and metadata, no subject or body). Each POST carries ' +
        'X-Philo-Signature: sha256=HMAC-SHA256(secret, "<X-Philo-Timestamp>.<body>"). ' +
        'The secret is in this answer and nowhere else — hand it to the receiver now. For a ' +
        'receiver that only accepts a static key, set authHeader as well. Failures are retried twice; deliveries are best-effort, so reconcile with list_leads if ' +
        'missing one matters.',
      inputSchema: z.object({
        url: z.string().min(1).max(MAX_WEBHOOK_URL_LENGTH).describe('An http or https URL.'),
        funnelId: FUNNEL_ID.optional().describe('Only changes in this funnel. Left out: every funnel.'),
        events: z.array(z.enum(CHANGE_TYPES)).optional().describe('Only these types. Left out: every type.'),
        authHeader: AUTH_HEADER.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => call(null, () => philo.webhooks.create(args)),
  )

  server.registerTool(
    'update_webhook',
    {
      title: 'Update a webhook',
      description:
        'Sets or, with null, removes the auth header a webhook sends. Its URL, scope, types and signing ' +
        'secret stay as they are; to change those, delete it and register it again.',
      inputSchema: z.object({
        webhookId: z.number().int().positive().describe('The webhook id, from list_webhooks.'),
        authHeader: AUTH_HEADER.nullable(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ webhookId, authHeader }) => call('webhook', () => philo.webhooks.update(webhookId, { authHeader })),
  )

  server.registerTool(
    'test_webhook',
    {
      title: 'Test a webhook',
      description: 'Sends a signed `ping` now and answers with the HTTP status the receiver gave.',
      inputSchema: z.object({ webhookId: z.number().int().positive().describe('The webhook id, from list_webhooks.') }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => call('delivery', () => philo.webhooks.test(args.webhookId)),
  )

  server.registerTool(
    'delete_webhook',
    {
      title: 'Delete a webhook',
      description: 'Stops deliveries to it. Register it again to resume — with a new secret.',
      inputSchema: z.object({ webhookId: z.number().int().positive().describe('The webhook id, from list_webhooks.') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call('deleted', async () => {
      await philo.webhooks.delete(args.webhookId)
      return args.webhookId
    }),
  )
}

const CONNECTION_ID = z.number().int().positive().describe('The connection id, from list_conversion_connections.')
const INTAKE_KEY = z.string().max(MAX_CONVERSION_INTAKE_KEY_LENGTH)

/** The settings every provider shares, all optional: on update a key left out keeps its value. */
const CONNECTION_SHAPE = {
  config: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'The platform account. Meta: { datasetId: "<pixel id>", testEventCode?: "<Events Manager test code>" }. ' +
        'Google: { customerId: "<Google Ads customer ID>", loginCustomerId?: "<manager account ID>" }, plus ' +
        '{ auth: "oauth", clientId: "<OAuth client ID>" } to sign in through the operator\'s OAuth client ' +
        '(a person then signs in from the Ad tracking screen).',
    ),
  secret: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe(
      'Credentials, never answered back. Meta: { accessToken: "<Conversions API token>" }. ' +
        'Google: { serviceAccountKey: "<the service account key file\'s JSON>" }, or with auth "oauth" ' +
        '{ clientSecret: "<OAuth client secret>" }. Null clears them.',
    ),
  stageEvents: z
    .array(
      z.object({
        stageId: STAGE_ID,
        eventName: z
          .string()
          .max(MAX_META_EVENT_NAME_LENGTH)
          .optional()
          .describe('What the platform calls it. Meta: left out, the stage name. Google: the conversion action ID, required.'),
      }),
    )
    .optional()
    .describe('The stages reported when a lead enters them. Replaces the whole list.'),
  clickIdKeys: z
    .record(z.string(), INTAKE_KEY)
    .optional()
    .describe(
      'Platform id type to the intake key in `fields` that holds it. Meta: lead_id (Instant Forms leadgen id), fbc. ' +
        'Google: gclid, gbraid, wbraid (also read from the lead\'s captured attribution).',
    ),
  contactFields: z
    .array(z.enum(CONVERSION_CONTACT_FIELDS))
    .optional()
    .describe('Which contact identifiers go along, as SHA-256 hashes. Default ["email","phone"]; [] sends platform ids only.'),
  requirePlatformId: z
    .boolean()
    .optional()
    .describe('Send only leads carrying an id this platform issued. Default true; turning it off reports every lead.'),
  consentKey: INTAKE_KEY.optional().describe('Intake key whose answer must be true for a lead to be sent. Empty: not checked.'),
  phoneCountryCode: z.string().max(5).optional().describe('Calling code for a phone written without +, e.g. "1". Empty: not sent.'),
}

/**
 * Conversion tracking — ADR-0015: stage changes reported to an ad platform as
 * platform ids and hashed email and phone, opt-in per funnel.
 */
function registerConversionTools(server: McpServer, philo: PhiloClient): void {
  server.registerTool(
    'list_conversion_connections',
    {
      title: 'List a funnel\'s ad-platform connections',
      description:
        'Which ad platforms this funnel reports stage changes to, which stages, whether each is on, and ' +
        'how its last call went. Credentials are never listed, only hasSecret (and credentialLabel, the ' +
        'account they sign in as, for Google).',
      inputSchema: z.object({ funnelId: FUNNEL_ID }),
      annotations: { readOnlyHint: true },
    },
    (args) => call('connections', () => philo.funnels.conversions.list(args.funnelId)),
  )

  server.registerTool(
    'create_conversion_connection',
    {
      title: 'Connect a funnel to an ad platform',
      description:
        'Adds a connection, always off. Once on, each lead entering a listed stage is sent to the platform ' +
        'once per event, as its platform ids and SHA-256 hashes of the identifiers in contactFields; names, ' +
        'details and field values never are, and a lead on the opt-out list never is. Hashed contact details are still personal data: confirm with the person before turning it on ' +
        'with update_conversion_connection. Sent events cannot be taken back.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, provider: z.enum(CONVERSION_PROVIDERS), ...CONNECTION_SHAPE }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ funnelId, ...connection }) => call('connection', () => philo.funnels.conversions.create(funnelId, connection)),
  )

  server.registerTool(
    'update_conversion_connection',
    {
      title: 'Change or turn on an ad-platform connection',
      description:
        'Changes settings, or turns it on or off with `enabled`. Turning on needs credentials and at least ' +
        'one stage, and starts sending from the next stage change: nothing already past is sent. Changing ' +
        'the account in config clears credentials unless secret comes with it.',
      inputSchema: z.object({
        funnelId: FUNNEL_ID,
        connectionId: CONNECTION_ID,
        enabled: z.boolean().optional(),
        ...CONNECTION_SHAPE,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ funnelId, connectionId, ...patch }) =>
      call('connection', () => philo.funnels.conversions.update(funnelId, connectionId, patch)),
  )

  server.registerTool(
    'test_conversion_connection',
    {
      title: 'Test an ad-platform connection',
      description:
        'One call to the platform now. Meta: with a testEventCode set, sends a test event to Events Manager\'s ' +
        'Test Events tab; without one, checks the token can read the dataset. Google: a validate-only call to each ' +
        'listed conversion action, which records nothing. Answers with how it went.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, connectionId: CONNECTION_ID }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => call('outcome', () => philo.funnels.conversions.test(args.funnelId, args.connectionId)),
  )

  server.registerTool(
    'delete_conversion_connection',
    {
      title: 'Disconnect an ad platform',
      description: 'Deletes the connection and drops what is waiting to send. What the platform already received stays there.',
      inputSchema: z.object({ funnelId: FUNNEL_ID, connectionId: CONNECTION_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call('connections', () => philo.funnels.conversions.delete(args.funnelId, args.connectionId)),
  )

  server.registerTool(
    'suppress_conversions',
    {
      title: 'Never share a person with ad platforms',
      description:
        'Puts an email, a phone, or a lead\'s own email and phone on the opt-out list (ADR-0023). No conversion ' +
        'is sent for anyone matching it, on any connection, whatever their consent answer, and it outlives the ' +
        'lead. Stored as hashes only. Use when someone asks not to be shared with ad platforms.',
      inputSchema: z.object({
        leadId: LEAD_ID.optional().describe('Suppress this lead\'s email and phone. Leave email and phone out.'),
        email: z.string().max(320).optional(),
        phone: z.string().max(40).optional(),
        countryCode: z
          .string()
          .max(5)
          .optional()
          .describe('Calling code for a phone written without +, when no connection has one, e.g. "1".'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) =>
      call('suppressions', () =>
        philo.conversionSuppressions.add(args as Parameters<typeof philo.conversionSuppressions.add>[0]),
      ),
  )

  server.registerTool(
    'list_conversion_suppressions',
    {
      title: 'List the ad-platform opt-out list',
      description: 'The opt-out list: each entry\'s kind (email or phone), hash, who added it and when. Never the address itself.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () => call('suppressions', () => philo.conversionSuppressions.list()),
  )

  server.registerTool(
    'delete_conversion_suppression',
    {
      title: 'Remove an entry from the ad-platform opt-out list',
      description: 'Lets conversions for that email or phone go again, from the next stage change. Answers the remaining entries.',
      inputSchema: z.object({ suppressionId: z.number().int().positive().describe('From list_conversion_suppressions.') }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call('suppressions', () => philo.conversionSuppressions.delete(args.suppressionId)),
  )

  // Saved views — ADR-0024. The query is the PWA's search syntax (ADR-0022),
  // which only the PWA reads; these tools keep its user's tabs tidy.
  const VIEW_FIELDS = {
    name: z.string().min(1).max(MAX_VIEW_NAME_LENGTH).describe('The tab label.'),
    query: z
      .string()
      .max(MAX_VIEW_QUERY_LENGTH)
      .optional()
      .describe(
        'The lead list search box text, e.g. `stage:"Phone screen" no-contact:2d` or `next:overdue`. Empty is the ' +
          'whole list. Without `funnel:` the view follows the funnel in view.',
      ),
    sort: z.enum(LEAD_SORTS).nullable().optional().describe('null or left out: newest first.'),
    order: z.enum(['asc', 'desc']).nullable().optional().describe('Needs sort; null takes the sort\'s default.'),
    shared: z.boolean().optional().describe('Shown to everyone; otherwise only to your user. Default false.'),
  }
  const VIEW_ID = z.number().int().positive().describe('From list_views.')

  server.registerTool(
    'list_views',
    {
      title: 'List saved views',
      description:
        'The saved views on the lead list your user sees: shared ones first, then their own. Each has a name, the ' +
        'search box text (PWA syntax, not run here; use list_leads with the matching filters to read the leads), ' +
        'an optional sort, and canEdit.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () => call('views', () => philo.views.list()),
  )

  server.registerTool(
    'create_view',
    {
      title: 'Save a view on the lead list',
      description: 'Adds a one-click tab above the lead list. Personal unless shared is true.',
      inputSchema: z.object(VIEW_FIELDS),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (args) => call('view', () => philo.views.create(args)),
  )

  server.registerTool(
    'update_view',
    {
      title: 'Change a saved view',
      description:
        'Changes what is given and keeps the rest. A shared view can be changed by the user who saved it or an ' +
        'admin; only the user who saved it moves it between personal and shared.',
      inputSchema: z.object({ viewId: VIEW_ID, ...VIEW_FIELDS, name: VIEW_FIELDS.name.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ viewId, ...input }) => call('view', () => philo.views.update(viewId, input)),
  )

  server.registerTool(
    'delete_view',
    {
      title: 'Delete a saved view',
      description: 'Removes the tab, for everyone if it is shared.',
      inputSchema: z.object({ viewId: VIEW_ID }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    (args) => call(null, async () => {
      await philo.views.delete(args.viewId)
      return { deleted: true }
    }),
  )
}
