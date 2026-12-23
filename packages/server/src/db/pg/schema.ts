import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp as pgTimestamp,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

/*
 * The Postgres schema — ADR-0027. It describes the same tables and columns as
 * ../sqlite/schema.ts, the SQLite schema services type-check against;
 * test/pg-schema.test.ts holds the two in step. Comments about a column's
 * meaning live there. Here a column differs only in its Postgres type:
 * timestamps are `timestamptz`, flags are `boolean`, bytes are `bytea`, and
 * JSON stays text (checked with `IS JSON`) so a row reads back the same.
 */

/**
 * Identity columns never hand a deleted row's id to a later row, as
 * AUTOINCREMENT does on SQLite: that would silently repoint links and events
 * at the wrong record.
 */
function id() {
  return integer('id').primaryKey().generatedByDefaultAsIdentity()
}

/**
 * The business a row belongs to — ADR-0027. Postgres only: a SQLite file
 * holds one business. The default reads the connection's `philo.tenant_id`
 * setting, which the backend sets from the tenant context, so services insert
 * without naming it; with the setting missing the insert fails rather than
 * landing nowhere. Row-level security (drizzle-pg/0003) compares every row to
 * the same setting.
 */
function tenantId() {
  return text('tenant_id').notNull().default(sql`current_setting('philo.tenant_id')`)
}

function timestamp(name: string) {
  return pgTimestamp(name, { withTimezone: true, mode: 'date', precision: 3 })
}

/** File bytes, as SQLite's `blob({ mode: 'buffer' })` hands them over. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
})

function createdAt() {
  return timestamp('created_at')
    .notNull()
    .$defaultFn(() => new Date())
}

function updatedAt() {
  return timestamp('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date())
}

/**
 * A funnel — ADR-0009. The table keeps its kickoff name; everything above the
 * schema says funnel. The lowest-numbered row is the default, which every route
 * that names no funnel acts on.
 */
export const pipelines = pgTable('pipelines', {
  tenantId: tenantId(),
  id: id(),
  name: text('name').notNull(),
  /** From display name for this funnel's mail. Empty inherits `email.from_name`. */
  fromName: text('from_name').notNull().default(''),
  /**
   * From address for this funnel's mail. Empty inherits `email.from_address`.
   * The provider has to allow sending as it — docs/EMAIL.md.
   */
  fromAddress: text('from_address').notNull().default(''),
  /** Where replies to this funnel's acknowledgment land. Empty inherits `email.reply_to`. */
  replyTo: text('reply_to').notNull().default(''),
  /** JSON array of addresses for the new-lead notification. Empty: everyone who can sign in. */
  notifyRecipients: text('notify_recipients').notNull().default('[]'),
  /**
   * Approve before send — ADR-0019: `off`, `agents` (mail an API key or
   * connector writes waits for a person) or `everyone` (all mail waits).
   */
  approval: text('approval', { enum: ['off', 'agents', 'everyone'] }).notNull().default('off'),
  createdAt: createdAt(),
})

export const stages = pgTable(
  'stages',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Sort order within the pipeline. Not unique: reordering swaps positions. */
    position: integer('position').notNull(),
    isTerminal: boolean('is_terminal').notNull().default(false),
    /**
     * A typed field of this funnel that the PWA asks for when a person moves a
     * lead in — ADR-0024 (on a terminal stage, the close reason). Skippable,
     * and never asked of a rule, the API or an agent. Deleting the field
     * clears it.
     */
    askFieldId: integer('ask_field_id').references((): AnyPgColumn => funnelFields.id, { onDelete: 'set null' }),
    /** What a lead sees on the portal while here; null shows a neutral line — ADR-0041. */
    portalLabel: text('portal_label'),
    portalMessage: text('portal_message'),
    /** JSON `{ fields, files }`: what the portal asks a lead here for, while still missing — ADR-0041. */
    portalRequests: text('portal_requests'),
  },
  (table) => [index('stages_pipeline_position_idx').on(table.pipelineId, table.position)],
)

/**
 * A typed field a funnel defines — ADR-0014. `key` and `type` are fixed once
 * created; label, options, intake keys and position can change. Values live on
 * the lead, in `leads.field_values`, keyed by `key`.
 */
export const funnelFields = pgTable(
  'funnel_fields',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    label: text('label').notNull(),
    type: text('type', { enum: ['text', 'number', 'date', 'boolean', 'select', 'multi_select'] }).notNull(),
    /** JSON array of `{ value, label }`; empty for every type but the two selects. */
    options: text('options').notNull().default('[]'),
    /** JSON array of the intake form keys that fill this field. */
    intakeKeys: text('intake_keys').notNull().default('[]'),
    /** Never sent to a model — ADR-0033. */
    aiExcluded: boolean('ai_excluded').notNull().default(false),
    position: integer('position').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('funnel_fields_pipeline_key_idx').on(table.pipelineId, table.key),
    index('funnel_fields_pipeline_position_idx').on(table.pipelineId, table.position),
  ],
)

/**
 * A screening checklist item a funnel defines — ADR-0014. `key` is fixed once
 * created; the question and position can change. Results live on the lead, in
 * `leads.checklist`, keyed by `key`.
 */
export const funnelChecklistItems = pgTable(
  'funnel_checklist_items',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    question: text('question').notNull(),
    position: integer('position').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('funnel_checklist_items_pipeline_key_idx').on(table.pipelineId, table.key),
    index('funnel_checklist_items_pipeline_position_idx').on(table.pipelineId, table.position),
  ],
)

/**
 * A stage-timer rule — ADR-0014: after a time condition in one stage, move the
 * lead to another stage of the same funnel. Created disabled; enabled only
 * against a preview's count. The one unattended writer in Philo.
 */
export const stageRules = pgTable(
  'stage_rules',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    // The service refuses to delete a stage a rule names; the cascade is only
    // for a whole funnel going, which takes its stages and rules together.
    fromStageId: integer('from_stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'cascade' }),
    /**
     * The time condition, optional since ADR-0016: `condition` and `hours` are
     * both set or both null, and a rule with neither tests only its answers.
     */
    condition: text('condition', { enum: ['time_in_stage', 'no_contact'] }),
    hours: integer('hours'),
    /**
     * A visit condition — ADR-0037: the lead viewed a page whose path starts
     * with this on the operator's site since entering the stage. `/` is any
     * page; null tests no visit.
     */
    visitPath: text('visit_path'),
    /** Answer conditions, all of which must hold — ADR-0016. A JSON list. */
    answers: text('answers').notNull().default('[]'),
    toStageId: integer('to_stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(false),
    createdAt: createdAt(),
    /** Who created it, in the timeline's words. */
    actor: text('actor').notNull(),
  },
  (table) => [
    index('stage_rules_pipeline_idx').on(table.pipelineId),
    index('stage_rules_from_stage_idx').on(table.fromStageId),
    check('stage_rules_answers_json', sql`${table.answers} IS JSON`),
    check('stage_rules_time_pair', sql`(${table.condition} IS NULL) = (${table.hours} IS NULL)`),
  ],
)

export const intakeForms = pgTable('intake_forms', {
  tenantId: tenantId(),
  id: id(),
  name: text('name').notNull(),
  /** Unguessable slug in the public POST URL. Identifies a form; never authenticates. */
  formKey: text('form_key').notNull().unique(),
  /** The form Philo serves at /f/{form_key} — ADR-0032. JSON; null serves no page. */
  definition: text('definition'),
  /** JSON array of origins echoed on CORS preflight. */
  allowedOrigins: text('allowed_origins').notNull().default('[]'),
  /**
   * The funnel a submission is filed into — ADR-0009. Nullable only because
   * SQLite cannot add a NOT NULL foreign key to existing rows; null means the
   * default funnel.
   */
  pipelineId: integer('pipeline_id').references(() => pipelines.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
})

export const leads = pgTable(
  'leads',
  {
    tenantId: tenantId(),
    id: id(),
    name: text('name'),
    email: text('email'),
    phone: text('phone'),
    /** `phone` reduced by leads/phone-key.ts, for the repeat-applicant hint — DESIGN.md. */
    phoneKey: text('phone_key'),
    source: text('source'),
    /** Null for leads created through REST or MCP rather than an intake form. */
    formId: integer('form_id').references(() => intakeForms.id, { onDelete: 'set null' }),
    currentStageId: integer('current_stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'restrict' }),
    /** Raw intake payload minus the reserved keys — see ADR-0003. */
    fields: text('fields').notNull().default('{}'),
    /** What users and agents add as the lead moves through the funnel — ADR-0008. */
    details: text('details').notNull().default('{}'),
    isSpam: boolean('is_spam').notNull().default(false),
    /**
     * When the lead entered `current_stage_id` — ADR-0014. Written with every
     * insert and every stage change, in the same statement. The SQL default only
     * exists so the column could be added to a table with rows; the migration
     * backfilled those, and every write since sets it.
     */
    stageEnteredAt: timestamp('stage_entered_at')
      .notNull()
      .default(sql`to_timestamp(0)`)
      .$defaultFn(() => new Date()),
    /**
     * The latest time the business reached the lead — ADR-0014. Until two-way
     * email, only a note logged as a contact moves it, and never backwards.
     */
    lastContactAt: timestamp('last_contact_at'),
    /**
     * The latest reply from the lead — ADR-0019: the date of a matched inbound
     * message that is not an auto-reply, clamped to now and to the lead's
     * creation, never moved backwards.
     */
    lastReplyAt: timestamp('last_reply_at'),
    /**
     * The local part of the lead's reply address — ADR-0019, ADR-0020: 10
     * random base32 characters, made when the first email with it is sent and
     * never reused. Goes with the row, so mail to a deleted lead is refused.
     */
    replyToken: text('reply_token'),
    /**
     * The next thing promised to the lead — ADR-0017: local wall-clock text in
     * the instance's time zone, `YYYY-MM-DD` (a day) or `YYYY-MM-DDTHH:MM` (a
     * time that day). Null when nothing is owed. ISO text sorts as stored.
     */
    nextStepAt: text('next_step_at'),
    /** A short note on the next step, up to 200 characters. Null without `next_step_at`. */
    nextStepNote: text('next_step_note'),
    /**
     * Typed values for the fields the lead's funnel defines, keyed by field key
     * — ADR-0014. The service checks types; the database only that it is JSON.
     * Its `json_valid` CHECK is on the column itself, written by hand in
     * 0016_typed_fields.sql: as a table-level check here, drizzle-kit would
     * rebuild `leads` to add it, dropping the FTS triggers.
     */
    fieldValues: text('field_values').notNull().default('{}'),
    /** JSON array of field keys whose intake answer did not fit the field's type. No values. */
    fieldIssues: text('field_issues').notNull().default('[]'),
    /**
     * Checklist results by item key — ADR-0014: `{ result, answer, at, by }`.
     * The overall result is derived from the funnel's current items, never
     * stored. Not searched. Its `json_valid` CHECK is on the column, written by
     * hand in its migration, for the reason given on `field_values`.
     */
    checklist: text('checklist').notNull().default('{}'),
    /**
     * Where the lead came from — ADR-0018: UTM tags, the referrer's host, the
     * landing path and platform click ids, filled once at intake and never
     * changed. Not searched (the same values are in `fields`). Its `json_valid`
     * CHECK is on the column, for the reason given on `field_values`.
     */
    attribution: text('attribution').notNull().default('{}'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('leads_current_stage_idx').on(table.currentStageId),
    index('leads_stage_entered_at_idx').on(table.stageEnteredAt),
    index('leads_last_contact_at_idx').on(table.lastContactAt),
    index('leads_last_reply_at_idx').on(table.lastReplyAt),
    uniqueIndex('leads_reply_token_idx').on(table.replyToken),
    index('leads_next_step_at_idx').on(table.nextStepAt),
    index('leads_created_at_idx').on(table.createdAt),
    index('leads_email_idx').on(table.email),
    index('leads_phone_key_idx').on(table.phoneKey),
    index('leads_is_spam_idx').on(table.isSpam),
    // The FTS trigger walks this with `json_tree`, which errors on malformed
    // input; rejecting it at write time keeps a bad write from wedging inserts.
    check('leads_fields_json', sql`${table.fields} IS JSON`),
    check('leads_details_json', sql`${table.details} IS JSON`),
  ],
)

/**
 * Append-only timeline. A log, never the source of truth — nothing replays it,
 * and on disagreement the row it describes wins.
 */
export const leadEvents = pgTable(
  'lead_events',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    type: text('type', {
      enum: [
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
      ],
    }).notNull(),
    payload: text('payload').notNull().default('{}'),
    /**
     * Who caused it: `user:<id>`, `api_key:<id>`, `oauth:<client_id>`,
     * `form:<form_key>`, `system`.
     */
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index('lead_events_lead_created_idx').on(table.leadId, table.createdAt),
    check('lead_events_payload_json', sql`${table.payload} IS JSON`),
  ],
)

/**
 * Every email to (and, from 5.3, from) a lead — ADR-0019. The timeline's
 * `message_*` events carry only the id; the body lives here and goes with the
 * lead. A queued row is the durable send queue: the sender retries from
 * `next_attempt_at`, so a restart loses nothing.
 */
export const leadMessages = pgTable(
  'lead_messages',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'cascade' }),
    direction: text('direction', { enum: ['out', 'in'] }).notNull(),
    /** `received` is inbound filed on a lead; `unmatched` waits in the review queue with no lead. */
    status: text('status', { enum: ['draft', 'queued', 'sent', 'failed', 'received', 'unmatched'] }).notNull(),
    /** `imported`: forwarded to the lead's address by someone in the business, or uploaded as a .eml (5.5). */
    kind: text('kind', { enum: ['composed', 'stage_email', 'reply', 'imported'] }).notNull(),
    fromAddr: text('from_addr').notNull(),
    toAddr: text('to_addr').notNull(),
    subject: text('subject').notNull(),
    bodyText: text('body_text').notNull(),
    /** Outbound from a template only: the HTML the operator wrote, rendered. Never inbound HTML. */
    bodyHtml: text('body_html'),
    /**
     * The RFC 5322 Message-ID, angle brackets included: the one Philo set, or
     * the sender's on inbound mail. A second copy of an inbound Message-ID is
     * the same mail delivered again, and is not filed twice.
     */
    messageId: text('message_id').notNull(),
    /** ADR-0034: `email`, or the driver that carried the message (`telegram`, `webhook`, hosted ids). */
    channel: text('channel').notNull().default('email'),
    /** ADR-0034: the provider's id for the message, for delivery reports and dedupe. */
    externalId: text('external_id'),
    /** Inbound: the `In-Reply-To` header as received, for threading. */
    inReplyTo: text('in_reply_to'),
    /** Inbound: an auto-reply or bulk mail, which never moves `last_reply_at`. */
    auto: boolean('auto').notNull().default(false),
    /**
   * JSON list of labels on the message: `unverified` (failed DMARC, ADR-0020),
   * `unsplit` (a forward kept whole), `sensitive` plus `id_number`,
   * `birth_date` or `document` (ADR-0019 D1, a label only).
   */
    flags: text('flags').notNull().default('[]'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at'),
    lastError: text('last_error'),
    actor: text('actor').notNull(),
    /** Approve before send — ADR-0019: the person whose approval sent a draft, and when. */
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at'),
    createdAt: createdAt(),
    sentAt: timestamp('sent_at'),
  },
  (table) => [
    index('lead_messages_lead_idx').on(table.leadId, table.id),
    index('lead_messages_queue_idx').on(table.status, table.nextAttemptAt),
    uniqueIndex('lead_messages_message_id_idx').on(table.tenantId, table.messageId),
  ],
)

/**
 * Attachments on mail waiting in the review queue — ADR-0019 (5.5). Held here,
 * with no lead, until the message is assigned (they become lead attachments
 * then) or discarded or purged (they go with it).
 */
export const heldAttachments = pgTable(
  'held_attachments',
  {
    tenantId: tenantId(),
    id: id(),
    messageId: integer('message_id')
      .notNull()
      .references(() => leadMessages.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    /** Bytes from before ADR-0027, until the boot move empties it. New rows use `blobKey`. */
    data: bytea('data'),
    /** Where the bytes live in the blob store — ADR-0027. Null only on a row not yet moved. */
    blobKey: text('blob_key'),
    createdAt: createdAt(),
  },
  (table) => [
    index('held_attachments_message_idx').on(table.messageId),
    uniqueIndex('held_attachments_blob_key_idx').on(table.blobKey),
  ],
)

/**
 * Files on a lead — ADR-0008. The bytes live in the blob store under `blob_key`
 * (ADR-0027); rows from before it keep them in `lead_attachment_blobs` until
 * the boot move carries them over.
 */
export const leadAttachments = pgTable(
  'lead_attachments',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    /** Where the bytes live in the blob store — ADR-0027. Null only on a row not yet moved. */
    blobKey: text('blob_key'),
    /** Same vocabulary as `lead_events.actor`. */
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index('lead_attachments_lead_idx').on(table.leadId),
    uniqueIndex('lead_attachments_blob_key_idx').on(table.blobKey),
  ],
)

/**
 * Blob keys whose row is gone, waiting for their bytes to be deleted — ADR-0027.
 * Filled by triggers on `lead_attachments` and `held_attachments`, so every way
 * a row goes (its own delete, a lead's or a message's cascade) is caught in the
 * same transaction. A key still named by a row is skipped, not deleted.
 */
export const blobDeletions = pgTable('blob_deletions', {
  tenantId: tenantId(),
  blobKey: text('blob_key').primaryKey(),
  createdAt: createdAt(),
})

/** Pre-ADR-0027 attachment bytes. Emptied by the boot move; dropped in a later release. */
export const leadAttachmentBlobs = pgTable('lead_attachment_blobs', {
  tenantId: tenantId(),
  attachmentId: integer('attachment_id')
    .primaryKey()
    .references(() => leadAttachments.id, { onDelete: 'cascade' }),
  data: bytea('data').notNull(),
})

/** One per trigger per funnel — ADR-0009. */
export const emailTemplates = pgTable(
  'email_templates',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    /**
     * `new_lead_notify`, `new_lead_ack`, or `stage_changed:<stage id>` for an
     * email a person may send on moving a lead into that stage — ADR-0019.
     * Checked by `isEmailTrigger` in email/templates.ts; SQLite holds text.
     */
    trigger: text('trigger').$type<'new_lead_notify' | 'new_lead_ack' | `stage_changed:${number}`>().notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    /**
     * The plain-text part's Handlebars source, when the operator wrote one
     * (#175). Null: it is made from the rendered HTML each time it is sent.
     */
    textBody: text('text_body'),
    enabled: boolean('enabled').notNull().default(true),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex('email_templates_pipeline_trigger_idx').on(table.pipelineId, table.trigger)],
)

/** Everything configurable that the process does not need before it can serve. */
export const settings = pgTable(
  'settings',
  {
    tenantId: tenantId(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    updatedAt: updatedAt(),
  },
  // Each business has its own settings: the key is unique within one.
  (table) => [primaryKey({ name: 'settings_tenant_key_pk', columns: [table.tenantId, table.key] })],
)

export const users = pgTable(
  'users',
  {
    tenantId: tenantId(),
    id: id(),
    email: text('email').notNull(),
    /** argon2id. */
    passwordHash: text('password_hash').notNull(),
    name: text('name'),
    /**
     * `<iss> <sub>` from an external IdP — ADR-0006. The stable identity the
     * operator is bound to once seen; an email address can change at the IdP,
     * this cannot.
     */
    externalSubject: text('external_subject'),
    /**
     * `user` or `admin` — ADR-0012. Null means the account has no access (an
     * external IdP stopped granting it a scope). Enforced in code rather than by
     * a CHECK, which SQLite could only add by rebuilding the table.
     */
    role: text('role', { enum: ['user', 'admin'] }),
    /** When the role was last confirmed by the IdP; API keys of an external account depend on it. */
    roleConfirmedAt: timestamp('role_confirmed_at'),
    /** Set when an admin deactivates the account. Every credential it holds is refused. */
    disabledAt: timestamp('disabled_at'),
    /**
     * Whether the daily follow-up digest reaches this person — ADR-0017. On by
     * default; each person turns it off for themselves, both channels at once.
     */
    followUpDigest: boolean('follow_up_digest').notNull().default(true),
    /** The language of this person's screens and emails — ADR-0040. Null follows the browser. */
    language: text('language'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // An address or IdP identity is unique within one business, not across them.
  (table) => [
    uniqueIndex('users_tenant_email_idx').on(table.tenantId, table.email),
    uniqueIndex('users_tenant_external_subject_idx').on(table.tenantId, table.externalSubject),
  ],
)

/**
 * One-time links into the built-in IdP — ADR-0012. An `invite` lets a new
 * person set their name and password; a `reset` sets a new password. Hashed
 * at rest, like every other credential: the row is the secret until it is used.
 */
export const accountLinks = pgTable(
  'account_links',
  {
    tenantId: tenantId(),
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: ['invite', 'reset'] }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    /** Voiding a link moves this to the moment it was voided, so an unused one still says an invite is pending. */
    expiresAt: timestamp('expires_at').notNull(),
    /** The admin who issued it. Null when the server's command printed it. */
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    usedAt: timestamp('used_at'),
    createdAt: createdAt(),
  },
  (table) => [index('account_links_user_idx').on(table.userId)],
)

export const sessions = pgTable(
  'sessions',
  {
    tenantId: tenantId(),
    /** The session token itself, hashed — a stolen DB must not yield live sessions. */
    tokenHash: text('token_hash').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [index('sessions_expires_at_idx').on(table.expiresAt)],
)

export const apiKeys = pgTable('api_keys', {
  tenantId: tenantId(),
  id: id(),
  name: text('name').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  /** Leading `philo_…` characters, so the UI can label a key it can never show again. */
  keyPrefix: text('key_prefix').notNull(),
  /**
   * Whose key it is: the key acts with this user's authority — ADR-0007.
   * Nullable only because SQLite cannot add a NOT NULL column to existing
   * rows; the migration backfills it, and a key without one resolves to nobody.
   */
  userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
  lastUsedAt: timestamp('last_used_at'),
})

/**
 * Clients registered through RFC 7591 dynamic registration — DESIGN.md (Auth and
 * access). Nobody types these in: an MCP client that wants OAuth registers
 * itself, so the table is written by strangers and pruned in clients.ts.
 */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    tenantId: tenantId(),
    /**
     * The `client_id` handed out at registration. A UUID; never guessed, only
     * echoed. Unique per tenant, so every tenant has the first-party client under
     * the same fixed id — ADR-0029.
     */
    clientId: text('client_id').notNull(),
    /** SHA-256 of the issued secret. Null for a public client (`token_endpoint_auth_method: none`). */
    clientSecretHash: text('client_secret_hash'),
    /** Whatever the client called itself. Untrusted display text — escape it. */
    clientName: text('client_name'),
    /** JSON array of registered redirect URIs. */
    redirectUris: text('redirect_uris').notNull(),
    clientUri: text('client_uri'),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method').notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ name: 'oauth_clients_tenant_client_pk', columns: [table.tenantId, table.clientId] })],
)

/** A grant's client, in the grant's own tenant — ADR-0029. */
function clientOf(table: { tenantId: AnyPgColumn; clientId: AnyPgColumn }, name: string) {
  return foreignKey({
    name,
    columns: [table.tenantId, table.clientId],
    foreignColumns: [oauthClients.tenantId, oauthClients.clientId],
  }).onDelete('cascade')
}

/**
 * One-shot authorization codes. Hashed at rest for the same reason session
 * tokens are: the row is the credential until it is redeemed.
 */
export const authorizationCodes = pgTable(
  'authorization_codes',
  {
    tenantId: tenantId(),
    codeHash: text('code_hash').primaryKey(),
    clientId: text('client_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Where the code was sent. The token request must present the same one. */
    redirectUri: text('redirect_uri').notNull(),
    /** PKCE S256 challenge. Only S256 is accepted, so the method needs no column. */
    codeChallenge: text('code_challenge').notNull(),
    /** RFC 8707 target, when the client named one. */
    resource: text('resource'),
    scope: text('scope').notNull(),
    /** OIDC: echoed into the id_token so the client can tie it to its request. */
    nonce: text('nonce'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [
    index('authorization_codes_expires_at_idx').on(table.expiresAt),
    clientOf(table, 'authorization_codes_tenant_client_fk'),
  ],
)

export const accessTokens = pgTable(
  'access_tokens',
  {
    tenantId: tenantId(),
    tokenHash: text('token_hash').primaryKey(),
    clientId: text('client_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    resource: text('resource'),
    scope: text('scope').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [
    index('access_tokens_expires_at_idx').on(table.expiresAt),
    clientOf(table, 'access_tokens_tenant_client_fk'),
  ],
)

/** Rotated on every use: redeeming one deletes it and issues its replacement. */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    tenantId: tenantId(),
    tokenHash: text('token_hash').primaryKey(),
    clientId: text('client_id').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    resource: text('resource'),
    scope: text('scope').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [
    index('refresh_tokens_expires_at_idx').on(table.expiresAt),
    clientOf(table, 'refresh_tokens_tenant_client_fk'),
  ],
)

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    tenantId: tenantId(),
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('push_subscriptions_endpoint_idx').on(table.tenantId, table.endpoint)],
)

/**
 * Outbound change notifications — ADR-0010. The secret is kept as-is because
 * every delivery is signed with it; it is shown once, at creation.
 */
export const webhooks = pgTable('webhooks', {
  tenantId: tenantId(),
  id: id(),
  url: text('url').notNull(),
  /** Null: every funnel. */
  pipelineId: integer('pipeline_id').references(() => pipelines.id, { onDelete: 'cascade' }),
  /** JSON array of change types; empty means every type. */
  events: text('events').notNull().default('[]'),
  secret: text('secret').notNull(),
  /**
   * One header a receiver authenticates by, sent beside the signature — ADR-0011.
   * Both null or both set; the value is kept as-is because it is sent, and never listed.
   */
  authHeaderName: text('auth_header_name'),
  authHeaderValue: text('auth_header_value'),
  /** The credential that registered it, as the timeline names actors. */
  actor: text('actor').notNull(),
  createdAt: createdAt(),
  /** The last attempt's outcome, for the settings screen. Null until the first one. */
  lastAttemptAt: timestamp('last_attempt_at'),
  /** The HTTP status; null when there was none — a timeout or a refused connection. */
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
})

/**
 * A funnel's link to one ad platform account — ADR-0015. Off when created. The
 * provider is code, never configuration: `provider` names an adapter shipped in
 * this release. `secret` holds the adapter's credentials, kept as-is because
 * sending needs them, and never listed.
 */
export const conversionConnections = pgTable(
  'conversion_connections',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** JSON object: the adapter's non-secret settings, such as an account id. */
    config: text('config').notNull().default('{}'),
    /** JSON object of the adapter's credentials, or null when none are set. */
    secret: text('secret'),
    /** JSON array of `{ stageId, eventName }`: the stages reported, and what each is called. */
    stageEvents: text('stage_events').notNull().default('[]'),
    /** JSON object: the adapter's id type to the intake key in `fields` that holds it. */
    clickIdKeys: text('click_id_keys').notNull().default('{}'),
    /** JSON array of the contact identifiers sent, hashed: `"email"`, `"phone"` — ADR-0023. */
    contactFields: text('contact_fields').notNull().default('["email","phone"]'),
    requirePlatformId: boolean('require_platform_id').notNull().default(true),
    /** Intake key whose answer must be true for a lead to be sent. Empty: not checked. */
    consentKey: text('consent_key').notNull().default(''),
    /** Calling code for a phone written without `+`. Empty: such a number is not sent. */
    phoneCountryCode: text('phone_country_code').notNull().default(''),
    actor: text('actor').notNull(),
    createdAt: createdAt(),
    lastAttemptAt: timestamp('last_attempt_at'),
    /** The HTTP status; null when there was none — a timeout or a refused connection. */
    lastStatus: integer('last_status'),
    lastError: text('last_error'),
  },
  (table) => [uniqueIndex('conversion_connections_pipeline_provider_idx').on(table.pipelineId, table.provider)],
)

/**
 * What each connection already reported — ADR-0023: one row per lead, event and
 * connection, claimed when the conversion is queued and stamped when it went.
 * A row whose `sent_at` is null is a send in flight.
 */
export const conversionSends = pgTable(
  'conversion_sends',
  {
    tenantId: tenantId(),
    connectionId: integer('connection_id')
      .notNull()
      .references(() => conversionConnections.id, { onDelete: 'cascade' }),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    eventName: text('event_name').notNull(),
    sentAt: timestamp('sent_at'),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.connectionId, table.leadId, table.eventName] })],
)

/**
 * People who asked not to be shared with ad platforms — ADR-0023. Hashes only,
 * and no link to a lead, so an entry outlives the lead it came from.
 */
export const conversionSuppressions = pgTable(
  'conversion_suppressions',
  {
    tenantId: tenantId(),
    id: id(),
    /** `email` or `phone`. */
    kind: text('kind').notNull(),
    /** SHA-256 hex of the normalized email or the E.164 digits. */
    hash: text('hash').notNull(),
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('conversion_suppressions_kind_hash_idx').on(table.tenantId, table.kind, table.hash)],
)

/**
 * A saved view on the lead list — ADR-0024: a name, a search string in the
 * ADR-0022 syntax and an optional sort. The server stores the string and never
 * parses it. `ownerId` null means shared; `createdBy` is who may change it
 * besides an admin, and outlives a deleted user as null.
 */
export const savedViews = pgTable(
  'saved_views',
  {
    tenantId: tenantId(),
    id: id(),
    name: text('name').notNull(),
    query: text('query').notNull(),
    /** A `GET /leads` sort key, or null for the list's default order. */
    sort: text('sort'),
    /** `asc` or `desc`; null takes the sort's own default. */
    sortOrder: text('sort_order'),
    ownerId: integer('owner_id').references(() => users.id, { onDelete: 'cascade' }),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index('saved_views_owner_idx').on(table.ownerId)],
)

/**
 * One call to the model — ADR-0033. Holds counts and outcome only: the prompt
 * and the answer are never stored, so the log carries no lead content.
 */
export const aiRequests = pgTable(
  'ai_requests',
  {
    tenantId: tenantId(),
    id: id(),
    feature: text('feature').notNull(),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    durationMs: integer('duration_ms').notNull(),
    /** `ok`, `error` or `limit`. */
    outcome: text('outcome').notNull(),
    createdAt: createdAt(),
  },
  (table) => [index('ai_requests_created_idx').on(table.createdAt)],
)

/**
 * The latest AI brief of a lead — ADR-0033. `inputHash` is the hash of what the
 * model was given; a lead whose context hashes differently shows it as stale.
 */
export const aiBriefs = pgTable(
  'ai_briefs',
  {
    tenantId: tenantId(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    inputHash: text('input_hash').notNull(),
    model: text('model').notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ name: 'ai_briefs_tenant_lead_pk', columns: [table.tenantId, table.leadId] })],
)

/**
 * Who a lead is on a chat channel — ADR-0034. Written by a driver when a reply
 * token matched, or by a person filing an unfiled chat. Email needs none.
 */
export const leadChannelIdentities = pgTable(
  'lead_channel_identities',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    /** The channel's own id for the lead: a chat id, a phone number, a gateway's address. */
    address: text('address').notNull(),
    createdAt: createdAt(),
    /** Set by an opt-out (`/stop`, STOP, a block); sends on this identity are refused while set. */
    optedOutAt: timestamp('opted_out_at'),
  },
  (table) => [
    uniqueIndex('lead_channel_identities_address_idx').on(table.tenantId, table.channel, table.address),
    index('lead_channel_identities_lead_idx').on(table.leadId),
  ],
)

/** A stage's follow-up sequence — ADR-0035. One per stage; runs for leads that enter it while enabled. */
export const stageSequences = pgTable(
  'stage_sequences',
  {
    tenantId: tenantId(),
    id: id(),
    stageId: integer('stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(false),
    /** Steps wait for Monday to Friday, 9:00 to 17:00 in the business's time zone. */
    businessHours: boolean('business_hours').notNull().default(true),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (table) => [uniqueIndex('stage_sequences_stage_idx').on(table.tenantId, table.stageId)],
)

/** One step of a stage's sequence — ADR-0035. */
export const sequenceSteps = pgTable(
  'sequence_steps',
  {
    tenantId: tenantId(),
    id: id(),
    stageId: integer('stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    /** From entering the stage for the first step, from the previous step after. */
    delayMinutes: integer('delay_minutes').notNull(),
    /** `email` or a chat channel — ADR-0034. */
    channel: text('channel').notNull().default('email'),
    /** Template sources, rendered like a stage email; empty for a chat step. */
    subject: text('subject').notNull().default(''),
    body: text('body').notNull(),
    /** `draft` waits for a person (the default); `send` goes on its own. */
    sendMode: text('send_mode', { enum: ['draft', 'send'] }).notNull().default('draft'),
    /** Hold the step until the lead starts a new visit on the operator's site — ADR-0037. */
    waitForVisit: boolean('wait_for_visit').notNull().default(false),
  },
  (table) => [index('sequence_steps_stage_idx').on(table.stageId, table.position)],
)

/** A lead's run through a stage's sequence — ADR-0035. At most one active per lead. */
export const leadSequenceRuns = pgTable(
  'lead_sequence_runs',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    stageId: integer('stage_id')
      .notNull()
      .references(() => stages.id, { onDelete: 'cascade' }),
    /** Index into the steps, by position order; equal to the step count once done. */
    nextStep: integer('next_step').notNull().default(0),
    nextAt: timestamp('next_at'),
    status: text('status', { enum: ['active', 'done', 'stopped'] }).notNull(),
    stopReason: text('stop_reason'),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at'),
  },
  (table) => [
    index('lead_sequence_runs_lead_idx').on(table.leadId),
    index('lead_sequence_runs_due_idx').on(table.status, table.nextAt),
  ],
)

/** A meeting type a lead can book — ADR-0036. */
export const bookingTypes = pgTable(
  'booking_types',
  {
    tenantId: tenantId(),
    id: id(),
    pipelineId: integer('pipeline_id')
      .notNull()
      .references(() => pipelines.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    bufferMinutes: integer('buffer_minutes').notNull().default(0),
    minNoticeMinutes: integer('min_notice_minutes').notNull().default(240),
    horizonDays: integer('horizon_days').notNull().default(30),
    /** JSON: weekday (0 Sunday) to `HH:MM-HH:MM` windows on the business's clock. */
    availability: text('availability').notNull(),
    location: text('location').notNull().default(''),
    hostUserId: integer('host_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** A stage of the same funnel the lead moves to on booking. */
    stageId: integer('stage_id').references(() => stages.id, { onDelete: 'set null' }),
    /** Read-only free/busy; may carry credentials, so never returned by the API. */
    caldavUrl: text('caldav_url'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('booking_types_slug_idx').on(table.tenantId, table.slug)],
)

/** A booked meeting — ADR-0036. */
export const bookings = pgTable(
  'bookings',
  {
    tenantId: tenantId(),
    id: id(),
    typeId: integer('type_id')
      .notNull()
      .references(() => bookingTypes.id, { onDelete: 'cascade' }),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    startsAt: timestamp('starts_at').notNull(),
    endsAt: timestamp('ends_at').notNull(),
    status: text('status', { enum: ['booked', 'cancelled'] }).notNull(),
    /** The iCalendar UID, so a cancel matches the invite. */
    uid: text('uid').notNull(),
    cancelToken: text('cancel_token').notNull(),
    createdAt: createdAt(),
    cancelledAt: timestamp('cancelled_at'),
  },
  (table) => [
    index('bookings_lead_idx').on(table.leadId),
    index('bookings_time_idx').on(table.status, table.startsAt),
    uniqueIndex('bookings_cancel_token_idx').on(table.tenantId, table.cancelToken),
  ],
)

// Website activity — ADR-0037.

/** Which lead a site visitor id belongs to. Erasing the lead deletes the row, so the id is forgotten. */
export const siteVisitors = pgTable(
  'site_visitors',
  {
    tenantId: tenantId(),
    id: id(),
    visitorId: text('visitor_id').notNull(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    joinedAt: createdAt(),
  },
  (table) => [uniqueIndex('site_visitors_visitor_idx').on(table.tenantId, table.visitorId), index('site_visitors_lead_idx').on(table.leadId)],
)

/** Page views less than 30 minutes apart. `leadId` is null until the visitor is joined to a lead. */
export const siteVisits = pgTable(
  'site_visits',
  {
    tenantId: tenantId(),
    id: id(),
    visitorId: text('visitor_id').notNull(),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at').notNull(),
    lastAt: timestamp('last_at').notNull(),
    landingPath: text('landing_path').notNull(),
    referrerHost: text('referrer_host'),
    /** ADR-0018's keys, from the visit's first page. */
    attribution: text('attribution').notNull().default('{}'),
    pageCount: integer('page_count').notNull().default(1),
  },
  (table) => [
    index('site_visits_visitor_idx').on(table.visitorId, table.lastAt),
    index('site_visits_lead_idx').on(table.leadId, table.startedAt),
    index('site_visits_last_idx').on(table.lastAt),
  ],
)

export const sitePageViews = pgTable(
  'site_page_views',
  {
    tenantId: tenantId(),
    id: id(),
    visitId: integer('visit_id')
      .notNull()
      .references(() => siteVisits.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    at: timestamp('at').notNull(),
  },
  (table) => [index('site_page_views_visit_idx').on(table.visitId, table.at)],
)

// Live chat — ADR-0038.

/**
 * A chat from the website widget. `publicId` is its address on the `webchat`
 * channel; the widget holds a secret token, stored here only as a hash.
 * `leadId` is null while the chat is anonymous; an anonymous chat idle past
 * `chat.retention_days` is deleted with its messages.
 */
export const webChats = pgTable(
  'web_chats',
  {
    tenantId: tenantId(),
    id: id(),
    publicId: text('public_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    visitorId: text('visitor_id'),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['open', 'closed'] }).notNull().default('open'),
    /** The AI handed this chat to a person, or a person answered: the AI stays out — ADR-0038. */
    aiPaused: boolean('ai_paused').notNull().default(false),
    origin: text('origin').notNull(),
    createdAt: createdAt(),
    lastAt: timestamp('last_at').notNull(),
  },
  (table) => [
    uniqueIndex('web_chats_public_idx').on(table.tenantId, table.publicId),
    uniqueIndex('web_chats_token_idx').on(table.tenantId, table.tokenHash),
    index('web_chats_lead_idx').on(table.leadId),
    index('web_chats_last_idx').on(table.status, table.lastAt),
  ],
)

/** What was said in a chat while it was anonymous. Moved into `lead_messages` when it attaches to a lead. */
export const webChatMessages = pgTable(
  'web_chat_messages',
  {
    tenantId: tenantId(),
    id: id(),
    chatId: integer('chat_id')
      .notNull()
      .references(() => webChats.id, { onDelete: 'cascade' }),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    body: text('body').notNull(),
    /** `visitor`, or who answered: `user:<id>`. */
    actor: text('actor').notNull(),
    at: timestamp('at').notNull(),
  },
  (table) => [index('web_chat_messages_chat_idx').on(table.chatId, table.at)],
)

/**
 * "I've got this one" on a conversation in the desk — ADR-0038. One row per
 * lead or chat; it stops nobody, and lapses after 30 minutes without a
 * message from the person who claimed it.
 */
export const conversationClaims = pgTable(
  'conversation_claims',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'cascade' }),
    chatId: integer('chat_id').references(() => webChats.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    claimedAt: createdAt(),
    lastAt: timestamp('last_at').notNull(),
  },
  (table) => [uniqueIndex('conversation_claims_lead_idx').on(table.tenantId, table.leadId), uniqueIndex('conversation_claims_chat_idx').on(table.tenantId, table.chatId)],
)

/** Replies people reuse in the desk — ADR-0038. Shared by everyone, edited by admins. */
export const savedReplies = pgTable('saved_replies', {
  tenantId: tenantId(),
  id: id(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at').notNull(),
})

/** Who changed what in the instance's setup — ADR-0039; see the SQLite schema. */
export const auditEvents = pgTable(
  'audit_events',
  {
    tenantId: tenantId(),
    id: id(),
    createdAt: createdAt(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    userName: text('user_name').notNull(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    target: text('target'),
    fields: text('fields').notNull(),
  },
  (table) => [index('audit_events_created_idx').on(table.createdAt), index('audit_events_user_idx').on(table.userId)],
)

/** An authenticator app as a second factor — ADR-0039; see the SQLite schema. */
export const totpFactors = pgTable(
  'totp_factors',
  {
    tenantId: tenantId(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    secret: text('secret').notNull(),
    lastStep: integer('last_step'),
    confirmedAt: timestamp('confirmed_at'),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ name: 'totp_factors_tenant_user_pk', columns: [table.tenantId, table.userId] })],
)

/** One-time recovery codes — ADR-0039; see the SQLite schema. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    tenantId: tenantId(),
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at'),
    createdAt: createdAt(),
  },
  (table) => [index('recovery_codes_user_idx').on(table.userId)],
)

/** A passkey — ADR-0039; see the SQLite schema. */
export const passkeys = pgTable(
  'passkeys',
  {
    tenantId: tenantId(),
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    publicKey: text('public_key').notNull(),
    algorithm: integer('algorithm').notNull(),
    counter: integer('counter').notNull(),
    transports: text('transports').notNull(),
    name: text('name').notNull(),
    lastUsedAt: timestamp('last_used_at'),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('passkeys_credential_idx').on(table.credentialId),
    index('passkeys_user_idx').on(table.userId),
  ],
)

/** A lead's own link to the portal — ADR-0041. One live link per lead. */
export const portalLinks = pgTable(
  'portal_links',
  {
    tenantId: tenantId(),
    id: id(),
    leadId: integer('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    /** Kept as issued: later messages carry the same link. */
    token: text('token').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    lastUsedAt: timestamp('last_used_at'),
    revokedAt: timestamp('revoked_at'),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('portal_links_token_idx').on(table.token), index('portal_links_lead_idx').on(table.leadId)],
)

/**
 * What agents can be told about over MCP — ADR-0042: ids and times, never a
 * lead's details. A week is kept, so a reader that was away resumes from its
 * cursor, which is the id of the last row it saw. The lead is not a foreign
 * key: a reader skips a deleted lead's rows, and a row going early would read
 * as lost history.
 */
export const agentEvents = pgTable(
  'agent_events',
  {
    tenantId: tenantId(),
    id: id(),
    /** Sent as part of each event's id, so a reader drops one it already handled. */
    eventId: text('event_id').notNull(),
    name: text('name').notNull(),
    leadId: integer('lead_id').notNull(),
    funnelId: integer('funnel_id').notNull(),
    /** The credential behind the change, so an agent is not woken by its own work. */
    actor: text('actor').notNull(),
    /** JSON object of ids, numbers and flags, by event name. */
    data: text('data').notNull(),
    occurredAt: timestamp('occurred_at').notNull(),
  },
  (table) => [index('agent_events_name_idx').on(table.name, table.id), index('agent_events_occurred_idx').on(table.occurredAt)],
)

/**
 * Where an agent asked to have events posted — ADR-0042. It ends with its
 * time limit, its user's access or its credential, whichever goes first. The
 * secret is the client's own and is kept as-is because every delivery is
 * signed with it.
 */
export const agentEventSubscriptions = pgTable(
  'agent_event_subscriptions',
  {
    tenantId: tenantId(),
    id: id(),
    /** Derived from the subscriber, URL, event and arguments, so asking again finds the same row. */
    key: text('key').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The credential that subscribed, as the timeline names actors. */
    actor: text('actor').notNull(),
    name: text('name').notNull(),
    /** JSON object, keys sorted. */
    arguments: text('arguments').notNull(),
    url: text('url').notNull(),
    secret: text('secret').notNull(),
    /** Also signed with until `previous_secret_until`, so a rotation drops nothing. */
    previousSecret: text('previous_secret'),
    previousSecretUntil: timestamp('previous_secret_until'),
    /** The last `agent_events` id delivered, or passed over. */
    position: integer('position').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    lastDeliveryAt: timestamp('last_delivery_at'),
    lastError: text('last_error'),
    failedSince: timestamp('failed_since'),
    /** Set when retries ran out; a refresh clears it and delivery resumes from `position`. */
    suspendedAt: timestamp('suspended_at'),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('agent_event_subscriptions_key_idx').on(table.key),
    index('agent_event_subscriptions_user_idx').on(table.userId),
  ],
)
