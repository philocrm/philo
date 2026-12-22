import {
  ApiError,
  MAX_API_KEY_NAME_LENGTH,
  MAX_ATTACHMENT_BYTES,
  MAX_FUNNEL_NAME_LENGTH,
  MAX_NOTIFY_RECIPIENTS,
  MAX_PERSON_NAME_LENGTH,
  MAX_RULE_HOURS,
  MAX_SETTINGS_NAME_LENGTH,
  MAX_STAGE_NAME_LENGTH,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  MAX_VIEW_NAME_LENGTH,
  MAX_VIEW_QUERY_LENGTH,
  MAX_VIEWS,
  MIN_PASSWORD_LENGTH,
  type Account,
  type AccountPatch,
  type ApiKeyRecord,
  type ChangeEvent,
  type ChecklistItem,
  type ChecklistPatchEntry,
  type ConversionConnection,
  type ConversionConnectionInput,
  type ConversionOutcome,
  type ConversionProvider,
  type AiSettings,
  type AiSettingsPatch,
  type LeadBrief,
  type FieldSuggestion,
  type NextStepSuggestion,
  type LeadChannel,
  type LeadSequenceRun,
  type Booking,
  type BookingLink,
  type BookingType,
  type BookingTypeInput,
  type SequenceStepInput,
  type SequenceStepPreview,
  type StageSequence,
  type StageSequencePatch,
  type TelegramSettings,
  type TrackingSettings,
  type TrackingSettingsPatch,
  type PortalLinkState,
  type PortalRequests,
  type PortalSettings,
  type PortalSettingsPatch,
  type BackupSettings,
  type BackupSettingsPatch,
  type ServerStatus,
  type AuditEntry,
  type SecondFactorStatus,
  type Passkey,
  type PasskeyCreationOptions,
  type PasskeyRegistration,
  type TotpEnrollment,
  type SecuritySettings,
  type ChatSettings,
  type ChatSettingsPatch,
  type Chat,
  type ChatEvent,
  type ChatMessage,
  type Desk,
  type DeskEvent,
  type SavedReply,
  type SavedReplyInput,
  type SiteVisit,
  type GatewaySettings,
  type EmailSettings,
  type EmailSettingsPatch,
  type EmailTemplate,
  type EmailTemplateDraft,
  type EmailTemplatePreview,
  type FieldDefinition,
  type FieldFillResult,
  type FieldPatch,
  type FieldValue,
  type FunnelPatch,
  type FunnelRecord,
  type NewField,
  type NewStageRule,
  type StageRule,
  type StageRulePatch,
  type StageRulePreview,
  type LeadDetail,
  type LeadPage,
  type LeadQuery as SdkLeadQuery,
  type NewNote,
  type NextStepPatch,
  type ScheduleSettings,
  type LeadRecord,
  type LiveNotification,
  type NewLead,
  type NewWebhook,
  type NewWebhookResult,
  type PeopleList,
  type Person,
  type InviteResult,
  type ResetLink,
  type Role,
  type LeadMessage,
  type LeadMessagePage,
  type UnmatchedMessagePage,
  type EmailImportResult,
  type StageEmailPreview,
  type StageEmailSkip,
  type StageMove,
  type StageRecord,
  type WebhookDelivery,
  type WebhookRecord,
  type ConversionSuppression,
  type ConversionSuppressionInput,
  type SavedView,
  type SavedViewInput,
  type FunnelReport,
  type FunnelReportQuery,
  type CsvImportResult,
  type FormDefinition,
  type FormRecord,
} from '@philo/sdk'
import { philo } from './client.ts'

export type {
  Account,
  PortalRequests,
  Language,
  TrackingSettings,
  PortalLinkState,
  PortalSettings,
  BackupSettings,
  ServerStatus,
  AuditEntry,
  SecondFactorStatus,
  Passkey,
  TotpEnrollment,
  SecuritySettings,
  ChatSettings,
  Chat,
  ChatMessage,
  Desk,
  DeskItem,
  DeskPerson,
  SavedReply,
  SiteVisit,
  Booking,
  BookingLink,
  BookingType,
  BookingTypeInput,
  WeeklyAvailability,
  LeadSequenceRun,
  SequenceStep,
  SequenceStepInput,
  SequenceStepPreview,
  StageSequence,
  StageSequencePatch,
  AiSettings,
  LeadBrief,
  FieldSuggestion,
  NextStepSuggestion,
  LeadChannel,
  TelegramSettings,
  GatewaySettings,
  AiSettingsPatch,
  CsvImportResult,
  FormDefinition,
  FormQuestion,
  FormRecord,
  RelatedLead,
  FunnelReport,
  FunnelReportQuery,
  AccountPatch,
  ApiKeyRecord,
  InviteResult,
  PeopleList,
  Person,
  PersonStatus,
  ResetLink,
  Role,
  ChangeEvent,
  ChangeType,
  ChecklistEntry,
  ChecklistItem,
  ChecklistPatchEntry,
  ChecklistResult,
  ChecklistStatus,
  ConversionConnection,
  ConversionOutcome,
  ConversionProvider,
  ConversionSuppression,
  SavedView,
  NewLead,
  NewWebhookResult,
  WebhookDelivery,
  WebhookRecord,
  EmailSettings,
  EmailSettingsPatch,
  EmailTemplate,
  EmailTemplateDraft,
  EmailTemplatePreview,
  FieldDefinition,
  FieldOption,
  FieldType,
  FieldValue,
  FunnelForm,
  FunnelPatch,
  FunnelRecord,
  LeadAttachmentRecord,
  LeadDetail,
  LeadEventRecord,
  LeadPage,
  Attribution,
  LeadRecord,
  LeadSort,
  LiveNotification,
  NewNote,
  NextStep,
  NextStepFilter,
  NextStepPatch,
  ScheduleSettings,
  ContactKind,
  RuleCondition,
  AnswerCondition,
  FieldAnswerOp,
  NewStageRule,
  LeadMessage,
  LeadMessagePage,
  UnmatchedMessage,
  UnmatchedMessagePage,
  EmailImportResult,
  HeldAttachment,
  StageEmailPreview,
  StageEmailSkip,
  StageMove,
  StageRecord,
  StageRule,
  StageRulePreview,
} from '@philo/sdk'

/** The screens always say which view they want and page explicitly. */
export interface LeadQuery extends SdkLeadQuery {
  isSpam: boolean
  limit: number
  offset: number
}

/** Rows per page. Well under the server's MAX_PAGE_SIZE, and a screenful. */
export const PAGE_SIZE = 50

/**
 * Cards per board column. A board is read for the shape of the funnel rather
 * than paged through, so a column shows its newest cards and says how many it
 * left out — see BoardColumn.
 */
export const BOARD_COLUMN_SIZE = 25

export {
  MAX_UTM_LENGTH,
  CHANGE_TYPES,
  MAX_CONVERSION_INTAKE_KEY_LENGTH,
  MAX_META_EVENT_NAME_LENGTH,
  MAX_RULE_HOURS,
  MAX_RULE_ANSWERS,
  RULE_PREVIEW_LIMIT,
  CHECKLIST_RESULTS,
  CONTACT_KINDS,
  FIELD_KEY_PATTERN,
  MAX_CHECKLIST_TEXT_LENGTH,
  FIELD_TYPES,
  MAX_FIELD_TEXT_LENGTH,
  MAX_OPTION_LENGTH,
  HONEYPOT_FIELD,
  MAX_API_KEY_NAME_LENGTH,
  MAX_ATTACHMENT_BYTES,
  MAX_CONTACT_FIELD_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_DETAIL_KEY_LENGTH,
  MAX_FUNNEL_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_NEXT_STEP_NOTE_LENGTH,
  MAX_NOTIFY_RECIPIENTS,
  MAX_PERSON_NAME_LENGTH,
  MAX_SETTINGS_NAME_LENGTH,
  MAX_STAGE_NAME_LENGTH,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  MAX_MESSAGE_BODY_LENGTH,
  MAX_MESSAGE_SUBJECT_LENGTH,
  MAX_VIEW_NAME_LENGTH,
  MIN_PASSWORD_LENGTH,
} from '@philo/sdk'


const MESSAGES: Record<string, string> = {
  message_not_found: 'That email is no longer in the queue. Reload to see what is left.',
  lead_not_found: 'There is no lead with that number.',
  not_found: 'That lead no longer exists.',
  invalid_stage: 'That stage no longer exists. Reload and try again.',
  no_email: 'This lead has no email address to write to.',
  not_on_channel: 'The lead has not started a chat there yet. Send them a start link first.',
  opted_out: 'The lead opted out of that channel.',
  invalid_token: 'That does not look like a bot token. Copy the whole token @BotFather gave you.',
  token_refused: 'Telegram did not accept that token. Check it with @BotFather and try again.',
  invalid_url: 'Enter a full http or https address, with no user name or password in it.',
  invalid_address: 'Enter the address the gateway knows this lead by, such as a phone number.',
  lead_first: 'On this channel the lead has to start the chat.',
  not_configured: 'Email is not set up yet. An admin can set it up in Server settings.',
  invalid_subject: 'Give the email a subject.',
  invalid_body: 'The email has nothing in it.',
  stage_email_changed: 'That stage’s email changed while you were reading it, so nothing moved. Try the move again.',
  draft_changed: 'This draft was changed while you were reading it, so nothing was sent. Read it again before approving.',
  invalid_note: 'A note has to have text, and fit within 5,000 characters.',
  invalid_contact_kind: 'Pick how you reached the lead: call, email, text or meeting.',
  invalid_contacted_at: 'A contact cannot be dated in the future, or before the lead came in.',
  invalid_field_value: 'That value does not fit the field. Check the highlighted field and try again.',
  invalid_field_values: 'Those field values could not be saved.',
  invalid_checklist_item: 'That checklist item is no longer on this funnel\'s checklist. Reload and try again.',
  invalid_checklist: 'Those checklist results could not be saved.',
  invalid_contact: 'Those contact details are not valid.',
  invalid_next_step: 'A next step needs a real date, within ten years, and a note of 200 characters or fewer.',
  email_or_phone_required: 'A lead needs either an email address or a phone number.',
  invalid_details: 'Those details could not be saved — a name may be too long, or the lead holds too much already.',
  invalid_attachment: 'That file is empty or its name cannot be used.',
  attachment_too_large: `A file can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`,
  attachment_quota_exceeded: 'There is no room left for that file. Remove files from this lead, or ask an admin to raise the limit.',
  attachment_upload_busy: 'Other uploads are in progress. Try again in a moment.',
  attachment_not_found: 'That file has already been removed. Reload to see the current list.',
  invalid_request: 'The server could not read that request.',
  unauthorized: 'Your session has expired. Sign in again.',
}

/**
 * The same codes read differently when the subject is a stage rather than a
 * lead — `not_found` above is about a lead, and telling someone renaming a
 * column that "that lead no longer exists" is worse than saying nothing.
 */
const STAGE_MESSAGES: Record<string, string> = {
  not_found: 'That stage no longer exists. Reload and try again.',
  invalid_name: `A stage needs a name of ${MAX_STAGE_NAME_LENGTH} characters or fewer.`,
  invalid_terminal: 'The server could not read that request.',
  invalid_order: 'The funnel changed while that reorder was in flight. Reload and try again.',
  stage_not_empty: 'Move its leads to another stage before deleting this one.',
  last_stage: 'A funnel has to keep at least one stage.',
  stage_in_use: 'An automatic rule uses this stage. Delete that rule under Funnel settings, Rules, first.',
  too_many_stages: 'That is as many stages as one funnel can hold.',
  no_pipeline: 'The funnel is unavailable. Reload and try again.',
  funnel_not_found: 'That funnel no longer exists. Reload and try again.',
}

/**
 * What a lead screen shows a person. A non-`ApiError` never came from the API,
 * so it is reported as a connection problem rather than as a rejection.
 */
export function apiErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'Could not reach the server. Check your connection and try again.'
  }
  return MESSAGES[error.code] ?? `Something went wrong (HTTP ${error.status}).`
}

/** The same, for a failure that came from editing the funnel rather than a lead. */
export function stageErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = STAGE_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

/** `funnelId` left out means the default funnel. */
export function fetchStages(signal?: AbortSignal, funnelId?: number): Promise<StageRecord[]> {
  return philo.stages.list(signal, funnelId)
}

/** Appended to the end of the funnel — the server decides the position. */
export function createStage(name: string, isTerminal: boolean, funnelId?: number): Promise<StageRecord> {
  return philo.stages.create(name, isTerminal, funnelId)
}

export function updateStage(
  id: number,
  patch: {
    name?: string
    isTerminal?: boolean
    askFieldId?: number | null
    portalLabel?: string | null
    portalMessage?: string | null
    portalRequests?: PortalRequests | null
  },
): Promise<StageRecord> {
  return philo.stages.update(id, patch)
}

/**
 * Takes the complete funnel in its new order; the server refuses a partial one,
 * because a half-applied order leaves two stages claiming the same position.
 */
export function reorderStages(stageIds: number[], funnelId?: number): Promise<StageRecord[]> {
  return philo.stages.reorder(stageIds, funnelId)
}

/** Answers with the remaining funnel, so the board never has to refetch it. */
export function deleteStage(id: number): Promise<StageRecord[]> {
  return philo.stages.delete(id)
}

export interface BoardColumn {
  stage: StageRecord
  /** The newest cards in the stage, capped at BOARD_COLUMN_SIZE. */
  leads: LeadRecord[]
  /**
   * Every non-spam lead in the stage. Not `stage.leadCount`, which counts
   * quarantined leads too — the board shows none of those, so counting them
   * would label a column with a number nothing on screen adds up to.
   */
  total: number
}

/**
 * The whole board in one call: the funnel, then a page of cards per stage.
 * N+1 requests, where N is the number of stages a person is willing to read
 * across — the alternative is a board-shaped endpoint the REST surface does
 * not have.
 */
export async function fetchBoard(signal?: AbortSignal, funnelId?: number): Promise<BoardColumn[]> {
  const stages = await fetchStages(signal, funnelId)
  return Promise.all(
    stages.map(async (stage) => {
      const page = await fetchLeads(
        { funnelId, stageId: stage.id, isSpam: false, limit: BOARD_COLUMN_SIZE, offset: 0 },
        signal,
      )
      return { stage, leads: page.leads, total: page.total }
    }),
  )
}

export function fetchLeads(query: LeadQuery, signal?: AbortSignal): Promise<LeadPage> {
  return philo.leads.list(query, signal)
}

/** Entered by hand: sends no email. */
export function createLead(lead: NewLead): Promise<LeadDetail> {
  return philo.leads.create(lead)
}

export function fetchLead(id: number, signal?: AbortSignal): Promise<LeadDetail> {
  return philo.leads.get(id, signal)
}

export function moveLeadStage(id: number, stageId: number): Promise<LeadDetail> {
  return philo.leads.moveStage(id, stageId)
}

/** The lead's email thread, newest first — ADR-0019. */
export function fetchLeadMessages(id: number, signal?: AbortSignal, before?: number): Promise<LeadMessagePage> {
  return philo.leads.messages(id, before === undefined ? {} : { before }, signal)
}

/** Writes to the lead. Answers with the message as queued; it is sent right after. */
export function sendLeadMessage(id: number, message: { subject: string; body: string }): Promise<LeadMessage> {
  return philo.leads.sendMessage(id, message)
}

/** Files a .eml on the lead as imported mail — roadmap 5.5. */
export function importLeadEmail(id: number, file: File): Promise<EmailImportResult> {
  return philo.leads.importEmail(id, file)
}

/** A file held with a review-queue message until it is filed. */
export function downloadHeldAttachment(messageId: number, attachmentId: number): Promise<Blob> {
  return philo.messages.downloadAttachment(messageId, attachmentId)
}

/** The review queue: inbound mail that named no lead — ADR-0019. */
export function fetchUnmatchedMessages(signal?: AbortSignal): Promise<UnmatchedMessagePage> {
  return philo.messages.unmatched({}, signal)
}

export function assignMessage(id: number, leadId: number): Promise<LeadMessage> {
  return philo.messages.assign(id, leadId)
}

export function discardMessage(id: number): Promise<void> {
  return philo.messages.discard(id)
}

/** Drafts waiting for a person's approval, across funnels — ADR-0019. */
export function fetchDrafts(signal?: AbortSignal): Promise<LeadMessagePage> {
  return philo.messages.drafts(signal)
}

export function updateDraft(id: number, patch: { subject: string; body?: string }): Promise<LeadMessage> {
  return philo.messages.updateDraft(id, patch)
}

/** Approving sends it — only while it still holds the text `draftHash` names. */
export function approveDraft(id: number, draftHash: string): Promise<LeadMessage> {
  return philo.messages.approve(id, draftHash)
}

/**
 * Saves a person's edit to a draft, then approves what was saved. An edit
 * that leaves the body out keeps the stored one, so that must still be the
 * body the person read.
 */
export async function saveAndApproveDraft(read: LeadMessage, patch: { subject: string; body?: string }): Promise<LeadMessage> {
  const saved = await philo.messages.updateDraft(read.id, patch)
  if (saved.draftHash === null || (patch.body === undefined && saved.bodyText !== read.bodyText)) {
    throw new ApiError(409, 'draft_changed')
  }
  return philo.messages.approve(read.id, saved.draftHash)
}

/** A move that sends the stage's email too — ADR-0019. Only after the mover said yes. */
export function moveLeadAndEmail(id: number, stageId: number, emailHash: string): Promise<StageMove> {
  return philo.leads.move(id, stageId, { sendEmail: true, emailHash })
}

/** What moving into a stage would offer to send this lead, or null and why not. */
export function fetchStageEmail(
  id: number,
  stageId: number,
  signal?: AbortSignal,
): Promise<{ email: StageEmailPreview; reason: null } | { email: null; reason: StageEmailSkip }> {
  return philo.leads.stageEmail(id, stageId, signal)
}

/** Why a stage email the mover asked for did not go, in their words. */
export const STAGE_EMAIL_SKIPPED: Record<StageEmailSkip, string> = {
  not_requested: 'No email was requested.',
  unchanged: 'The lead was already in that stage, so no email was sent.',
  no_template: 'That stage has no email to send.',
  no_email: 'This lead has no email address, so no email was sent.',
  not_configured: 'Email is not set up yet, so no email was sent.',
  spam: 'This lead is quarantined as spam, so no email was sent.',
}

export function addLeadNote(id: number, note: string | NewNote): Promise<LeadDetail> {
  return philo.leads.addNote(id, note)
}

/** The spam view's "not spam": clears the flag and fires the held-back pipeline. */
export function promoteLead(id: number): Promise<LeadDetail> {
  return philo.leads.markNotSpam(id)
}

/** Sets each key given; a null value removes that key. Other keys are untouched. */
export function updateLeadDetails(id: number, details: Record<string, unknown>): Promise<LeadDetail> {
  return philo.leads.update(id, { details })
}

/** Typed values by key; `null` clears one — ADR-0014. */
export function updateLeadFieldValues(id: number, fieldValues: Record<string, FieldValue | null>): Promise<LeadDetail> {
  return philo.leads.update(id, { fieldValues })
}

/** Sets the next step, or clears it with `null` — ADR-0017. */
export function updateLeadNextStep(id: number, nextStep: NextStepPatch): Promise<LeadDetail> {
  return philo.leads.update(id, { nextStep })
}

/** Results by checklist item key; `null` removes one — ADR-0014. */
export function updateLeadChecklist(id: number, checklist: Record<string, ChecklistPatchEntry | null>): Promise<LeadDetail> {
  return philo.leads.update(id, { checklist })
}

export function uploadAttachment(id: number, file: File): Promise<LeadDetail> {
  return philo.leads.attachments.upload(id, { data: file, filename: file.name })
}

export function downloadAttachment(id: number, attachmentId: number): Promise<Blob> {
  return philo.leads.attachments.download(id, attachmentId)
}

export function removeAttachment(id: number, attachmentId: number): Promise<LeadDetail> {
  return philo.leads.attachments.remove(id, attachmentId)
}

export function deleteLead(id: number): Promise<void> {
  return philo.leads.delete(id)
}

const SETTINGS_MESSAGES: Record<string, string> = {
  invalid_timezone: 'Pick a time zone from the list.',
  invalid_digest_hour: 'Pick an hour from the list.',
  invalid_smtp_host: 'Enter the SMTP host your provider gave you.',
  invalid_smtp_port: 'A port is a whole number between 1 and 65535.',
  invalid_smtp_secure: 'The server could not read that request.',
  invalid_smtp_username: 'That username is too long.',
  invalid_smtp_password: 'That password is too long.',
  invalid_from_name: `A sender name has to fit within ${MAX_SETTINGS_NAME_LENGTH} characters.`,
  invalid_from_address: 'The sender address has to be a valid email address.',
  invalid_reply_to: 'The reply-to address has to be a valid email address.',
  invalid_reply_domain: 'Enter a domain name such as reply.example.com, without an @.',
  invalid_business_name: `A business name has to fit within ${MAX_SETTINGS_NAME_LENGTH} characters.`,
  invalid_email: 'Enter the address the test should be sent to.',
  not_configured: 'Fill in an SMTP host and a sender address first, then save.',
  send_failed: 'The mail server refused the message.',
  invalid_subject: `A subject needs text, and has to fit within ${MAX_TEMPLATE_SUBJECT_LENGTH} characters.`,
  invalid_body: `A body needs text, and has to fit within ${MAX_TEMPLATE_BODY_LENGTH} characters.`,
  invalid_enabled: 'The server could not read that request.',
  // Both carry what Handlebars said, which `settingsErrorMessage` appends —
  // "Parse error on line 2" is the half that says where to look.
  invalid_subject_template: 'The subject is not valid Handlebars, so nothing was saved.',
  invalid_body_template: 'The body is not valid Handlebars, so nothing was saved.',
  invalid_text_body: `The plain text has to fit within ${MAX_TEMPLATE_BODY_LENGTH} characters.`,
  invalid_text_body_template: 'The plain text is not valid Handlebars, so nothing was saved.',
  invalid_lead: 'That lead no longer exists, so there was nothing to preview against.',
  not_found: 'That template no longer exists. Reload and try again.',
  // Reachable before the body's own cap bites: the server bounds the request in
  // bytes and the box counts characters, which differ for anything non-ASCII.
  payload_too_large: 'That is larger than the server will accept. Shorten the body.',
  invalid_subscription: 'This browser gave out a push subscription the server could not use.',
  too_many_subscriptions:
    'That is as many devices as Philo will send notifications to. Turn notifications off on one you no longer use first.',
}

/**
 * A settings failure in words. `send_failed` appends whatever the SMTP server
 * said, because that sentence — not the code — is the thing an operator needs
 * in order to fix their configuration.
 */
export function settingsErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = SETTINGS_MESSAGES[error.code]
    if (message !== undefined) {
      return error.detail === undefined ? message : `${message} ${error.detail}`
    }
  }
  return apiErrorMessage(error)
}

/** The business's time zone — ADR-0017. Admin only. */
export function fetchScheduleSettings(signal?: AbortSignal): Promise<ScheduleSettings> {
  return philo.scheduleSettings.get(signal)
}

export function updateScheduleSettings(patch: Partial<ScheduleSettings>): Promise<ScheduleSettings> {
  return philo.scheduleSettings.update(patch)
}

/** Whether an admin has turned AI on — ADR-0033. */
export function fetchAiEnabled(signal?: AbortSignal): Promise<boolean> {
  return philo.ai.enabled(signal)
}

export function fetchLeadBrief(leadId: number, signal?: AbortSignal): Promise<LeadBrief | null> {
  return philo.ai.brief(leadId, signal)
}

export function writeLeadBrief(leadId: number): Promise<LeadBrief> {
  return philo.ai.writeBrief(leadId)
}

/** A plain-language request turned into the lead list's search — ADR-0033, roadmap 12.4. */
export function compileAiSearch(text: string, funnelId: number | undefined): Promise<string> {
  return philo.ai.compileSearch(text, funnelId)
}

/** Values the model read for empty fields — ADR-0033, roadmap 12.3. Nothing is written. */
/** The business's chat channels and where the lead stands on each — ADR-0034. */
export function fetchLeadChannels(leadId: number, signal?: AbortSignal): Promise<LeadChannel[]> {
  return philo.leads.channels(leadId, signal)
}

export function sendLeadChat(leadId: number, channel: string, body: string): Promise<LeadMessage> {
  return philo.leads.sendMessage(leadId, { channel, body })
}

export function telegramStartLink(leadId: number): Promise<string> {
  return philo.leads.telegramStartLink(leadId)
}

export function setLeadChannelAddress(leadId: number, channel: string, address: string): Promise<LeadChannel> {
  return philo.leads.setChannelAddress(leadId, channel, address)
}

export function fetchGatewaySettings(signal?: AbortSignal): Promise<GatewaySettings> {
  return philo.gatewaySettings.get(signal)
}

export function updateGatewaySettings(
  url: string | null,
  options: { rotateSecret?: boolean } = {},
): Promise<{ gateway: GatewaySettings; secret?: string }> {
  return philo.gatewaySettings.update(url, options)
}

export function fetchTelegramSettings(signal?: AbortSignal): Promise<TelegramSettings> {
  return philo.telegramSettings.get(signal)
}

export function updateTelegramSettings(botToken: string | null): Promise<TelegramSettings> {
  return philo.telegramSettings.update(botToken)
}

/** A proposed next step — ADR-0033, roadmap 12.5. */
export function suggestLeadNextStep(leadId: number): Promise<NextStepSuggestion | null> {
  return philo.ai.suggestNextStep(leadId)
}

export function suggestLeadFields(leadId: number): Promise<FieldSuggestion[]> {
  return philo.ai.suggestFields(leadId)
}

/** A reply the model drafts into the approval queue — ADR-0033, roadmap 12.2. */
export function draftAiReply(leadId: number, instruction?: string): Promise<LeadMessage> {
  return philo.ai.draftReply(leadId, instruction)
}

/** The model endpoint — ADR-0033. Admin only. */
export function fetchAiSettings(signal?: AbortSignal): Promise<AiSettings> {
  return philo.aiSettings.get(signal)
}

export function updateAiSettings(patch: AiSettingsPatch): Promise<AiSettings> {
  return philo.aiSettings.update(patch)
}

export function testAiSettings(): Promise<string> {
  return philo.aiSettings.test()
}

export function fetchEmailSettings(signal?: AbortSignal): Promise<EmailSettings> {
  return philo.emailSettings.get(signal)
}

export function updateEmailSettings(patch: EmailSettingsPatch): Promise<EmailSettings> {
  return philo.emailSettings.update(patch)
}

/**
 * Sends with the settings as stored, so the screen saves first — a green test
 * against unsaved values would say nothing about the next real lead.
 */
export function sendTestEmail(to: string): Promise<void> {
  return philo.emailSettings.sendTest(to)
}

export function fetchVapidPublicKey(signal?: AbortSignal): Promise<string> {
  return philo.push.publicKey(signal)
}

/** Takes the serialized `PushSubscription` as the browser hands it over. */
export function storePushSubscription(subscription: unknown): Promise<void> {
  return philo.push.subscribe(subscription)
}

export function forgetPushSubscription(endpoint: string): Promise<void> {
  return philo.push.unsubscribe(endpoint)
}

/** Settles when the server ends the stream; rejects on abort or a dropped connection. */
export function streamLeadNotifications(
  onNotification: (notification: LiveNotification) => void,
  signal: AbortSignal,
): Promise<void> {
  return philo.push.live(onNotification, signal)
}

/** Every change while open, optionally one funnel's. Settles when the server ends the stream. */
export function streamChanges(
  onEvent: (event: ChangeEvent) => void,
  signal: AbortSignal,
  funnelId?: number,
): Promise<void> {
  return philo.events.stream(onEvent, signal, funnelId)
}

/**
 * The same codes again, read as a key rather than a lead or a stage —
 * `not_found` here is about a key somebody else already revoked.
 */
const API_KEY_MESSAGES: Record<string, string> = {
  invalid_name: `A key needs a name of ${MAX_API_KEY_NAME_LENGTH} characters or fewer, so you can tell later what it was for.`,
  not_found: 'That key has already been revoked. Reload to see the current list.',
  invalid_request: 'The server could not read that request.',
}

export function apiKeyErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = API_KEY_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchApiKeys(signal?: AbortSignal): Promise<ApiKeyRecord[]> {
  return philo.apiKeys.list(signal)
}

/**
 * The one call that ever sees a secret. Nothing stores it — the screen shows it
 * until the next render that clears it, and after that it is unrecoverable.
 */
export function createApiKey(name: string): Promise<{ key: ApiKeyRecord; secret: string }> {
  return philo.apiKeys.create(name)
}

export function revokeApiKey(id: number): Promise<void> {
  return philo.apiKeys.revoke(id)
}

/** One funnel's templates; `funnelId` left out means the default funnel. */
export function fetchEmailTemplates(signal?: AbortSignal, funnelId?: number): Promise<EmailTemplate[]> {
  return philo.emailTemplates.list(signal, funnelId)
}

/** Refused outright if the source does not render, so nothing saves silently. */
export function updateEmailTemplate(
  trigger: string,
  patch: { subject?: string; body?: string; textBody?: string | null; enabled?: boolean },
  funnelId?: number,
): Promise<EmailTemplate> {
  return philo.emailTemplates.update(trigger, patch, funnelId)
}

/** A stage's email only; the two arrival emails are switched off instead. */
export function deleteEmailTemplate(trigger: string, funnelId?: number): Promise<void> {
  return philo.emailTemplates.delete(trigger, funnelId)
}

export function previewEmailTemplate(
  trigger: string,
  draft: EmailTemplateDraft,
  funnelId?: number,
): Promise<EmailTemplatePreview> {
  return philo.emailTemplates.preview(trigger, draft, funnelId)
}

/** The server's page a preview is shown in — EmailTemplates.tsx PreviewFrame. */
export function emailPreviewFrameUrl(): string {
  return philo.emailTemplates.previewFrameUrl()
}

/** Goes to the signed-in operator's own address — the server decides, not the screen. */
export function sendTemplateTestEmail(trigger: string, draft: EmailTemplateDraft, funnelId?: number): Promise<string> {
  return philo.emailTemplates.sendTest(trigger, draft, funnelId)
}

/** The same codes once more, read as a funnel — ADR-0009. */
const FUNNEL_MESSAGES: Record<string, string> = {
  not_found: 'That funnel no longer exists. Reload to see the current list.',
  invalid_name: `A funnel needs a name of ${MAX_FUNNEL_NAME_LENGTH} characters or fewer.`,
  invalid_from_name: `A sender name has to fit within ${MAX_SETTINGS_NAME_LENGTH} characters.`,
  invalid_from_address: 'The From address has to be a valid email address.',
  invalid_reply_to: 'The reply-to address has to be a valid email address.',
  invalid_notify_recipients: `List up to ${MAX_NOTIFY_RECIPIENTS} valid email addresses, one per line.`,
  too_many_funnels: 'That is as many funnels as one instance can hold.',
  funnel_not_empty: 'Move or delete its leads before deleting this funnel.',
  last_funnel: 'There has to be at least one funnel.',
}

export function funnelErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = FUNNEL_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchFunnels(signal?: AbortSignal): Promise<FunnelRecord[]> {
  return philo.funnels.list(signal)
}

/** An intake form and the page Philo serves for it — ADR-0032. */
export function fetchForm(id: number, signal?: AbortSignal): Promise<FormRecord> {
  return philo.forms.get(id, signal)
}

/** Replaces the page's questions, or with `null` stops serving it. Admin-only. */
export function saveFormDefinition(id: number, definition: FormDefinition | null): Promise<FormRecord> {
  return philo.forms.setDefinition(id, definition)
}

/** The leads a list query matches, as CSV text — DESIGN.md (CSV import and export). */
export function exportLeadsCsv(query: Omit<LeadQuery, 'limit' | 'offset'>): Promise<string> {
  return philo.leads.exportCsv(query)
}

/** Files a CSV's rows into a funnel, or with `dryRun` only checks them. Admin-only. */
export function importLeadsCsv(funnelId: number, file: Blob, dryRun: boolean): Promise<CsvImportResult> {
  return philo.funnels.importCsv(funnelId, file, { dryRun })
}

/** A funnel's report over a range of days — ADR-0031. */
export function fetchFunnelReport(funnelId: number, query: FunnelReportQuery, signal?: AbortSignal): Promise<FunnelReport> {
  return philo.funnels.report(funnelId, query, signal)
}

/** Born with the default stages, both templates, and an intake form. */
export function createFunnel(name: string): Promise<FunnelRecord> {
  return philo.funnels.create(name)
}

export function updateFunnel(id: number, patch: FunnelPatch): Promise<FunnelRecord> {
  return philo.funnels.update(id, patch)
}

export function deleteFunnel(id: number): Promise<FunnelRecord[]> {
  return philo.funnels.delete(id)
}

const WEBHOOK_MESSAGES: Record<string, string> = {
  invalid_url: 'That is not a web address Philo can post to. It needs to start with http:// or https://.',
  invalid_events: 'Pick changes from the list.',
  invalid_auth_header:
    'Philo cannot send that header. The name needs to be a plain header name that Philo does not set itself, ' +
    'and the value plain text on one line.',
  invalid_funnel: 'That funnel no longer exists. Reload and try again.',
  too_many_webhooks: 'That is as many webhooks as Philo keeps. Delete one first.',
  not_found: 'That webhook has already been deleted. Reload to see the current list.',
  invalid_request: 'The server could not read that request.',
}

export function webhookErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return apiErrorMessage(error)
  return WEBHOOK_MESSAGES[error.code] ?? apiErrorMessage(error)
}

export function fetchWebhooks(signal?: AbortSignal): Promise<WebhookRecord[]> {
  return philo.webhooks.list(signal)
}

/** The one call that ever sees the signing secret. */
export function createWebhook(webhook: NewWebhook): Promise<NewWebhookResult> {
  return philo.webhooks.create(webhook)
}

export function deleteWebhook(id: number): Promise<void> {
  return philo.webhooks.delete(id)
}

export function testWebhook(id: number): Promise<WebhookDelivery> {
  return philo.webhooks.test(id)
}

/** The same codes, read as a person or your own account — ADR-0012. */
const PEOPLE_MESSAGES: Record<string, string> = {
  not_found: 'That person is no longer on this instance. Reload to see the current list.',
  invalid_email: 'That is not a valid email address.',
  invalid_role: 'Pick a role from the list.',
  invalid_name: `A name has to fit within ${MAX_PERSON_NAME_LENGTH} characters.`,
  email_taken: 'Someone with that email address already has an account.',
  last_admin: 'This is the last admin. Make someone else an admin first, so the instance always has one.',
  cannot_change_self: 'You cannot change your own role or deactivate yourself. Ask another admin.',
  role_managed_by_idp: 'Roles are managed by your identity provider. Change it there.',
  managed_by_idp: 'Your identity provider manages this. Change it there.',
  not_invited: 'They have already accepted their invite. Issue a reset link instead.',
  account_disabled: 'That account is deactivated. Reactivate it first.',
  wrong_password: 'Your current password is not right.',
  invalid_password: `A new password needs at least ${MIN_PASSWORD_LENGTH} characters.`,
  busy: 'The server is busy. Wait a moment and try again.',
  admin_required: 'Only an admin can change this.',
  wrong_code: 'That code is not right. Use the newest code from the app, or a recovery code.',
  already_enrolled: 'Two-step sign-in is already on.',
  not_started: 'Start again: the setup expired.',
  not_enrolled: 'Two-step sign-in is off.',
  required: 'An admin requires two-step sign-in, so it stays on.',
  enroll_first: 'Turn on two-step sign-in for yourself first, so this can’t lock you out.',
  expired: 'That took too long. Try again.',
  not_verified: 'Philo could not check that passkey. Try again, or use another device.',
  too_many: 'You have as many passkeys as Philo keeps. Remove one first.',
}

export function peopleErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = PEOPLE_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

/** Every user may list people, so the timeline can name a colleague. */
export function fetchPeople(signal?: AbortSignal): Promise<PeopleList> {
  return philo.users.list(signal)
}

/** The one call that ever sees an invite link. */
export function invitePerson(person: { email: string; role: Role; name?: string | null }): Promise<InviteResult> {
  return philo.users.invite(person)
}

export function updatePerson(id: number, patch: { role?: Role; disabled?: boolean }): Promise<Person> {
  return philo.users.update(id, patch)
}

export function reinvitePerson(id: number): Promise<InviteResult> {
  return philo.users.reinvite(id)
}

export function issueResetLink(id: number): Promise<ResetLink> {
  return philo.users.resetLink(id)
}

export function fetchAccount(signal?: AbortSignal): Promise<Account> {
  return philo.account.get(signal)
}

export function updateAccount(patch: AccountPatch): Promise<Account> {
  return philo.account.update(patch)
}

/** Two-step sign-in — ADR-0039. */
export function fetchSecondFactor(signal?: AbortSignal): Promise<SecondFactorStatus> {
  return philo.account.secondFactor.get(signal)
}

export function startTotp(currentPassword: string): Promise<TotpEnrollment> {
  return philo.account.secondFactor.startTotp(currentPassword)
}

export function confirmTotp(code: string): Promise<string[]> {
  return philo.account.secondFactor.confirmTotp(code)
}

export function regenerateRecoveryCodes(code: string): Promise<string[]> {
  return philo.account.secondFactor.regenerateRecoveryCodes(code)
}

export function removeSecondFactor(code: string): Promise<void> {
  return philo.account.secondFactor.remove(code)
}

export function fetchSecuritySettings(signal?: AbortSignal): Promise<SecuritySettings> {
  return philo.securitySettings.get(signal)
}

export function updateSecuritySettings(patch: SecuritySettings): Promise<SecuritySettings> {
  return philo.securitySettings.update(patch)
}

export function fetchPasskeys(signal?: AbortSignal): Promise<Passkey[]> {
  return philo.account.passkeys.list(signal)
}

export function passkeyOptions(currentPassword: string): Promise<PasskeyCreationOptions> {
  return philo.account.passkeys.options(currentPassword)
}

export function addPasskey(
  response: PasskeyRegistration,
  name: string,
): Promise<{ passkey: Passkey; recoveryCodes: string[] | null }> {
  return philo.account.passkeys.add(response, name)
}

export function removePasskey(id: number): Promise<void> {
  return philo.account.passkeys.remove(id)
}

export function resetSecondFactor(id: number): Promise<void> {
  return philo.users.resetSecondFactor(id)
}

export function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  return philo.account.changePassword(currentPassword, newPassword)
}


const FIELD_MESSAGES: Record<string, string> = {
  funnel_not_found: 'That funnel no longer exists. Reload to see the current list.',
  field_not_found: 'That field no longer exists. Reload to see the current list.',
  invalid_key: 'A key starts with a lowercase letter and uses only lowercase letters, digits and underscores, up to 64 characters.',
  key_taken: 'This funnel already has a field with that key.',
  invalid_label: 'A field needs a label.',
  invalid_type: 'Pick a type for the field.',
  invalid_options: 'Each choice needs a name of up to 100 characters, and no two can be the same.',
  invalid_intake_keys: 'List up to 20 form keys, separated by commas.',
  field_fixed: 'A field\'s key and type cannot change. Add a new field instead.',
  too_many_fields: 'That is as many fields as one funnel can hold.',
  invalid_order: 'The fields changed while that was in flight. Reload and try again.',
  field_in_use: 'A rule tests this field or choice. Change or delete the rule first.',
}

export function fieldErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = FIELD_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchFields(funnelId: number, signal?: AbortSignal): Promise<FieldDefinition[]> {
  return philo.funnels.fields.list(funnelId, signal)
}

export function createField(funnelId: number, field: NewField): Promise<FieldDefinition> {
  return philo.funnels.fields.create(funnelId, field)
}

export function updateField(funnelId: number, fieldId: number, patch: FieldPatch): Promise<FieldDefinition> {
  return philo.funnels.fields.update(funnelId, fieldId, patch)
}

export function deleteField(funnelId: number, fieldId: number): Promise<FieldDefinition[]> {
  return philo.funnels.fields.delete(funnelId, fieldId)
}

export function reorderFields(funnelId: number, fieldIds: number[]): Promise<FieldDefinition[]> {
  return philo.funnels.fields.reorder(funnelId, fieldIds)
}

export function fillFieldFromIntake(funnelId: number, fieldId: number): Promise<FieldFillResult> {
  return philo.funnels.fields.fillFromIntake(funnelId, fieldId)
}

const CHECKLIST_MESSAGES: Record<string, string> = {
  invalid_key: 'A key starts with a lowercase letter and uses only lowercase letters, digits and underscores.',
  key_taken: 'This checklist already has an item with that key.',
  invalid_question: 'An item needs a question of up to 2,000 characters.',
  item_fixed: 'An item\'s key cannot change. Add a new item instead.',
  too_many_items: 'That is as many items as one checklist can hold.',
  invalid_order: 'The checklist changed while that was in flight. Reload and try again.',
  checklist_item_in_use: 'A rule tests this item. Change or delete the rule first.',
}

export function checklistErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = CHECKLIST_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchChecklist(funnelId: number, signal?: AbortSignal): Promise<ChecklistItem[]> {
  return philo.funnels.checklist.list(funnelId, signal)
}

export function createChecklistItem(funnelId: number, item: { key: string; question: string }): Promise<ChecklistItem> {
  return philo.funnels.checklist.create(funnelId, item)
}

export function updateChecklistItem(funnelId: number, itemId: number, question: string): Promise<ChecklistItem> {
  return philo.funnels.checklist.update(funnelId, itemId, { question })
}

export function deleteChecklistItem(funnelId: number, itemId: number): Promise<ChecklistItem[]> {
  return philo.funnels.checklist.delete(funnelId, itemId)
}

export function reorderChecklistItems(funnelId: number, itemIds: number[]): Promise<ChecklistItem[]> {
  return philo.funnels.checklist.reorder(funnelId, itemIds)
}

const RULE_MESSAGES: Record<string, string> = {
  invalid_stage: 'Pick two different stages of this funnel.',
  invalid_condition: 'Pick when the rule applies.',
  invalid_hours: `Hours must be a whole number from 1 to ${MAX_RULE_HOURS.toLocaleString('en-US')}.`,
  too_many_rules: 'That is as many rules as one funnel can hold.',
  rule_not_found: 'That rule no longer exists. Reload and try again.',
  preview_changed: 'More leads would move now than the preview showed. Check the new preview before turning it on.',
  invalid_answers: 'One of the rule\'s conditions does not fit this funnel\'s fields or checklist.',
  no_conditions: 'A rule needs a wait, a condition on the lead\'s answers, or both.',
  rule_cycle: 'This rule and another with no wait would move leads back and forth. Give one of them a wait.',
}

export function ruleErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = RULE_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchRules(funnelId: number, signal?: AbortSignal): Promise<StageRule[]> {
  return philo.funnels.rules.list(funnelId, signal)
}

export function createRule(funnelId: number, rule: NewStageRule): Promise<StageRule> {
  return philo.funnels.rules.create(funnelId, rule)
}

export function previewRule(funnelId: number, ruleId: number): Promise<StageRulePreview> {
  return philo.funnels.rules.preview(funnelId, ruleId)
}

/** `expectedCount` is the total the person was shown. */
export function enableRule(funnelId: number, ruleId: number, expectedCount: number): Promise<StageRule> {
  return philo.funnels.rules.enable(funnelId, ruleId, expectedCount)
}

export function updateRule(funnelId: number, ruleId: number, patch: StageRulePatch): Promise<StageRule> {
  return philo.funnels.rules.update(funnelId, ruleId, patch)
}

export function deleteRule(funnelId: number, ruleId: number): Promise<StageRule[]> {
  return philo.funnels.rules.delete(funnelId, ruleId)
}

const CONVERSION_MESSAGES: Record<string, string> = {
  invalid_click_id_keys: 'Form field names can be up to 100 characters.',
  invalid_consent_key: 'The consent field name can be up to 100 characters.',
  invalid_phone_country_code: 'The country code is digits only, such as 1 or 44.',
  connection_not_found: 'That connection no longer exists. Reload and try again.',
}

/** What each platform's refusals mean, in its own words. */
const PROVIDER_CONVERSION_MESSAGES: Record<ConversionProvider, Record<string, string>> = {
  meta: {
    invalid_config: 'Check the dataset ID: digits only. A test event code is letters and digits.',
    invalid_secret: 'Paste the access token exactly as Events Manager shows it.',
    invalid_stage_events: 'Each stage needs an event name of up to 100 characters.',
    provider_exists: 'This funnel is already connected to Meta. Reload to see it.',
    incomplete: 'It needs an access token and at least one stage before it can be on.',
  },
  google: {
    invalid_config: 'Check the customer ID: the 10 digits Google Ads shows, dashes allowed. A manager account ID is the same shape.',
    invalid_secret: 'Choose or paste the whole service account key file (JSON), as Google Cloud downloaded it.',
    invalid_stage_events: 'Each checked stage needs its conversion action ID, digits only.',
    provider_exists: 'This funnel is already connected to Google Ads. Reload to see it.',
    incomplete: 'It needs a service account key and at least one stage before it can be on.',
  },
}

export function conversionErrorMessage(error: unknown, provider: ConversionProvider = 'meta'): string {
  if (error instanceof ApiError) {
    const message = PROVIDER_CONVERSION_MESSAGES[provider][error.code] ?? CONVERSION_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

export function fetchConversionConnections(funnelId: number, signal?: AbortSignal): Promise<ConversionConnection[]> {
  return philo.funnels.conversions.list(funnelId, signal)
}

export function createConversionConnection(
  funnelId: number,
  provider: ConversionProvider,
  input: ConversionConnectionInput,
): Promise<ConversionConnection> {
  return philo.funnels.conversions.create(funnelId, { ...input, provider })
}

export function updateConversionConnection(
  funnelId: number,
  connectionId: number,
  patch: ConversionConnectionInput,
): Promise<ConversionConnection> {
  return philo.funnels.conversions.update(funnelId, connectionId, patch)
}

/** Google's consent page for a connection that signs in with the operator's OAuth client — ADR-0021. */
export function authorizeGoogleConnection(funnelId: number, connectionId: number): Promise<{ url: string; redirectUri: string }> {
  return philo.funnels.conversions.googleAuthorize(funnelId, connectionId)
}

/** Where Google sends the browser back: the API server's callback, which the OAuth client must list. */
export function googleRedirectUri(): string {
  const api = (import.meta.env.VITE_PHILO_API_URL as string | undefined) || window.location.origin
  return `${api.replace(/\/+$/, '')}/conversions/google/callback`
}

export function testConversionConnection(funnelId: number, connectionId: number): Promise<ConversionOutcome> {
  return philo.funnels.conversions.test(funnelId, connectionId)
}

export function deleteConversionConnection(funnelId: number, connectionId: number): Promise<ConversionConnection[]> {
  return philo.funnels.conversions.delete(funnelId, connectionId)
}

const SUPPRESSION_MESSAGES: Record<string, string> = {
  invalid_email: 'That does not look like an email address.',
  invalid_phone: 'That does not look like a phone number. Include the country code, such as +1 650 555 1212.',
  phone_needs_country_code: 'Write the number with its country code, such as +1 650 555 1212.',
  invalid_phone_country_code: 'The country code is digits only, such as 1 or 44.',
  nothing_to_suppress: 'Nothing to add: this lead has no email, and no phone with a country code.',
  lead_not_found: 'That lead no longer exists.',
  suppression_not_found: 'That entry has already been removed. Reload to see the current list.',
}

export function suppressionErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = SUPPRESSION_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

/** The ad-platform opt-out list — ADR-0023. Hashes only. */
export function fetchSuppressions(signal?: AbortSignal): Promise<ConversionSuppression[]> {
  return philo.conversionSuppressions.list(signal)
}

export function addSuppression(input: ConversionSuppressionInput): Promise<ConversionSuppression[]> {
  return philo.conversionSuppressions.add(input)
}

export function deleteSuppression(id: number): Promise<ConversionSuppression[]> {
  return philo.conversionSuppressions.delete(id)
}

const VIEW_MESSAGES: Record<string, string> = {
  invalid_name: `Give the view a name of up to ${MAX_VIEW_NAME_LENGTH} characters.`,
  invalid_query: `A saved search can be up to ${MAX_VIEW_QUERY_LENGTH} characters.`,
  too_many_views: `That is the limit of ${MAX_VIEWS} views. Delete one first.`,
  view_not_found: 'That view has been deleted. Reload to see the current list.',
  view_forbidden: 'Only the person who saved this view, or an admin, can change it.',
}

export function viewErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = VIEW_MESSAGES[error.code]
    if (message !== undefined) return message
  }
  return apiErrorMessage(error)
}

/** Saved views on the lead list — ADR-0024: shared first, then the user's own. */
export function fetchViews(signal?: AbortSignal): Promise<SavedView[]> {
  return philo.views.list(signal)
}

export function createView(input: SavedViewInput): Promise<SavedView> {
  return philo.views.create(input)
}

export function updateView(id: number, input: Partial<SavedViewInput>): Promise<SavedView> {
  return philo.views.update(id, input)
}

export function deleteView(id: number): Promise<void> {
  return philo.views.delete(id)
}

/** A stage's follow-up sequence — ADR-0035. */
export function fetchStageSequence(stageId: number, signal?: AbortSignal): Promise<StageSequence> {
  return philo.stages.sequence(stageId, signal)
}

/** Admin only. `steps` replaces them all. */
export function saveStageSequence(stageId: number, patch: StageSequencePatch): Promise<StageSequence> {
  return philo.stages.setSequence(stageId, patch)
}

export function previewStageSequence(stageId: number, steps: SequenceStepInput[], leadId?: number): Promise<SequenceStepPreview[]> {
  return philo.stages.previewSequence(stageId, { steps, leadId })
}

export function fetchLeadSequence(leadId: number, signal?: AbortSignal): Promise<LeadSequenceRun | null> {
  return philo.leads.sequence(leadId, signal)
}

export function stopLeadSequence(leadId: number): Promise<LeadSequenceRun | null> {
  return philo.leads.stopSequence(leadId)
}

/** Why a sequence did not save, naming the step when the server did. */
export function sequenceErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const step = typeof error.extra['step'] === 'number' ? (error.extra['step'] as number) + 1 : undefined
    if (error.code === 'invalid_step') {
      return `Step ${step ?? ''} is not complete: an email step needs a subject and every step needs a message and a wait of 0 to 90 days.`.replace('Step  ', 'A step ')
    }
    if (error.code === 'invalid_template') {
      return `Step ${step ?? ''} has a placeholder that does not work. Check the {{ }} parts.`.replace('Step  ', 'A step ')
    }
  }
  return apiErrorMessage(error)
}

// Booking links — ADR-0036.

export function fetchBookingTypes(signal?: AbortSignal): Promise<BookingType[]> {
  return philo.bookingTypes.list(signal)
}

/** Admin only. */
export function createBookingType(
  input: BookingTypeInput & { funnelId: number; slug: string; name: string; durationMinutes: number },
): Promise<BookingType> {
  return philo.bookingTypes.create(input)
}

/** Admin only. */
export function updateBookingType(id: number, patch: BookingTypeInput): Promise<BookingType> {
  return philo.bookingTypes.update(id, patch)
}

/** Admin only. Its past bookings go with it. */
export function deleteBookingType(id: number): Promise<void> {
  return philo.bookingTypes.delete(id)
}

export function fetchLeadBookings(leadId: number, signal?: AbortSignal): Promise<Booking[]> {
  return philo.leads.bookings(leadId, signal)
}

export function fetchLeadBookingLinks(leadId: number, signal?: AbortSignal): Promise<BookingLink[]> {
  return philo.leads.bookingLinks(leadId, signal)
}

export function cancelBooking(id: number): Promise<Booking> {
  return philo.bookings.cancel(id)
}

const BOOKING_ERRORS: Record<string, string> = {
  invalid_slug: 'The link name may use only lowercase letters, digits and dashes, 2 to 40 characters.',
  slug_taken: 'Another meeting type already uses that link name.',
  invalid_availability:
    'The weekly hours are not valid. Write each day as times like 09:00-12:00, 13:00-17:00, with no overlaps.',
  invalid_stage: 'That stage is not in this funnel.',
  invalid_host: 'That person cannot host meetings.',
  invalid_caldav_url: 'The calendar address must be a full http:// or https:// address.',
  too_many_types: 'There are already 50 meeting types.',
  already_cancelled: 'That meeting was already cancelled.',
}

export function bookingErrorMessage(error: unknown): string {
  if (error instanceof ApiError && BOOKING_ERRORS[error.code] !== undefined) return BOOKING_ERRORS[error.code]!
  return apiErrorMessage(error)
}

// Website activity — ADR-0037.

export function fetchTrackingSettings(signal?: AbortSignal): Promise<TrackingSettings> {
  return philo.trackingSettings.get(signal)
}

/** Admin only. */
export function updateTrackingSettings(patch: TrackingSettingsPatch): Promise<TrackingSettings> {
  return philo.trackingSettings.update(patch)
}

/** Admin only — ADR-0041. */
export function fetchPortalSettings(signal?: AbortSignal): Promise<PortalSettings> {
  return philo.portalSettings.get(signal)
}

/** Admin only. */
export function updatePortalSettings(patch: PortalSettingsPatch): Promise<PortalSettings> {
  return philo.portalSettings.update(patch)
}

/** The lead's portal link and whether the portal is on — ADR-0041. */
export function fetchPortalLink(leadId: number, signal?: AbortSignal): Promise<PortalLinkState> {
  return philo.leads.portalLink(leadId, signal)
}

export function issuePortalLink(leadId: number): Promise<PortalLinkState> {
  return philo.leads.issuePortalLink(leadId)
}

export function revokePortalLink(leadId: number): Promise<void> {
  return philo.leads.revokePortalLink(leadId)
}

/** Admin only — ADR-0038. */
/** How the server is doing — ADR-0039. */
export function fetchServerStatus(signal?: AbortSignal): Promise<ServerStatus> {
  return philo.server.status(signal)
}

/** The audit log, a page at a time — ADR-0039. */
export function fetchAuditLog(options: { before?: number } = {}, signal?: AbortSignal): Promise<AuditEntry[]> {
  return philo.audit.list(options, signal)
}

/** Scheduled backups — ADR-0039. */
export function fetchBackupSettings(signal?: AbortSignal): Promise<BackupSettings> {
  return philo.backupSettings.get(signal)
}

export function updateBackupSettings(patch: BackupSettingsPatch): Promise<BackupSettings> {
  return philo.backupSettings.update(patch)
}

export function runBackupNow(): Promise<BackupSettings> {
  return philo.backupSettings.run()
}

const BACKUP_ERRORS: Record<string, string> = {
  invalid_hour: 'Pick an hour from 0 to 23.',
  invalid_keep: 'Keep from 1 to 90 backups.',
  no_target: 'This server has nowhere to put backups. Whoever runs it sets PHILO_BACKUP_DIR or PHILO_BACKUP_TARGET.',
  busy: 'A backup is already running.',
}

export function backupErrorMessage(error: unknown): string {
  if (error instanceof ApiError && BACKUP_ERRORS[error.code] !== undefined) return BACKUP_ERRORS[error.code]!
  return apiErrorMessage(error)
}

export function fetchChatSettings(signal?: AbortSignal): Promise<ChatSettings> {
  return philo.chatSettings.get(signal)
}

/** Admin only. */
export function updateChatSettings(patch: ChatSettingsPatch): Promise<ChatSettings> {
  return philo.chatSettings.update(patch)
}

// The desk — ADR-0038.

export function fetchDesk(signal?: AbortSignal): Promise<Desk> {
  return philo.desk.get(signal)
}

export function streamDesk(onEvent: (event: DeskEvent) => void, signal: AbortSignal): Promise<void> {
  return philo.desk.stream(onEvent, signal)
}

export function claimConversation(kind: 'lead' | 'chat', id: number): Promise<unknown> {
  return philo.desk.claim(kind, id)
}

export function releaseConversation(kind: 'lead' | 'chat', id: number): Promise<void> {
  return philo.desk.release(kind, id)
}

export function fetchChat(id: number, signal?: AbortSignal): Promise<{ chat: Chat; messages: ChatMessage[] }> {
  return philo.chats.get(id, signal)
}

export function streamChat(id: number, onEvent: (event: ChatEvent) => void, signal: AbortSignal): Promise<void> {
  return philo.chats.stream(id, onEvent, signal)
}

export function replyToChat(id: number, text: string): Promise<{ id: string; status: string }> {
  return philo.chats.reply(id, text)
}

/** Tells the visitor and the others at the desk; best-effort. */
export function sayTyping(id: number): void {
  void philo.chats.typing(id).catch(() => {})
  void philo.desk.typing('chat', id).catch(() => {})
}

/** A reply the AI proposes for this chat — ADR-0038, 17.3. Sends nothing. */
export function suggestChatReply(id: number): Promise<string> {
  return philo.chats.suggest(id)
}

export function closeChat(id: number): Promise<void> {
  return philo.chats.close(id)
}

export function fetchSavedReplies(signal?: AbortSignal): Promise<SavedReply[]> {
  return philo.savedReplies.list(signal)
}

export function renderSavedReply(id: number, leadId: number | null): Promise<string> {
  return philo.savedReplies.render(id, leadId)
}

/** Admin only. */
export function createSavedReply(input: SavedReplyInput): Promise<SavedReply> {
  return philo.savedReplies.create(input)
}

/** Admin only. */
export function updateSavedReply(id: number, patch: Partial<SavedReplyInput>): Promise<SavedReply> {
  return philo.savedReplies.update(id, patch)
}

/** Admin only. */
export function deleteSavedReply(id: number): Promise<void> {
  return philo.savedReplies.delete(id)
}

const SAVED_REPLY_ERRORS: Record<string, string> = {
  invalid_title: 'A saved reply needs a title of 80 characters or fewer.',
  invalid_body: 'A saved reply needs text, up to 4,000 characters.',
  too_many: 'There are already 200 saved replies. Remove one first.',
}

export function savedReplyErrorMessage(error: unknown): string {
  if (error instanceof ApiError && SAVED_REPLY_ERRORS[error.code] !== undefined) return SAVED_REPLY_ERRORS[error.code]!
  return apiErrorMessage(error)
}

const CHAT_REPLY_ERRORS: Record<string, string> = {
  invalid_text: 'Write a message of up to 4,000 characters.',
  invalid_body: 'Write a message of up to 4,000 characters.',
  opted_out: 'This visitor closed the chat to messages.',
}

export function chatReplyErrorMessage(error: unknown): string {
  if (error instanceof ApiError && CHAT_REPLY_ERRORS[error.code] !== undefined) return CHAT_REPLY_ERRORS[error.code]!
  return apiErrorMessage(error)
}

const CHAT_ERRORS: Record<string, string> = {
  invalid_origins: 'Each site must be a full address starting with https:// or http://, up to 20 sites.',
  invalid_greeting: 'Keep the greeting to 300 characters.',
  invalid_retention_days: 'Keep anonymous chats for 1 to 90 days.',
  invalid_answer_policy: 'Pick who answers chats.',
  invalid_ai_notes: 'Keep the AI notes to 4,000 characters.',
}

export function chatErrorMessage(error: unknown): string {
  if (error instanceof ApiError && CHAT_ERRORS[error.code] !== undefined) return CHAT_ERRORS[error.code]!
  return apiErrorMessage(error)
}

export function fetchLeadVisits(leadId: number, signal?: AbortSignal): Promise<SiteVisit[]> {
  return philo.leads.visits(leadId, signal)
}

const TRACKING_ERRORS: Record<string, string> = {
  invalid_origins: 'Each site must be a full address starting with https:// or http://, up to 20 sites.',
  invalid_retention_days: 'Keep anonymous visits for 1 to 365 days.',
}

export function trackingErrorMessage(error: unknown): string {
  if (error instanceof ApiError && TRACKING_ERRORS[error.code] !== undefined) return TRACKING_ERRORS[error.code]!
  return apiErrorMessage(error)
}
