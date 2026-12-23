import { ApiError, Transport, type TransportOptions } from './http.ts'
import type {
  BulkAction,
  BulkPreview,
  BulkResult,
  PortalRequests,
  Account,
  AccountPatch,
  ChecklistItem,
  NewStageRule,
  StageRule,
  StageRuleDraft,
  StageRulePatch,
  StageRulePreview,
  InviteResult,
  PeopleList,
  Person,
  ResetLink,
  Role,
  AgentEventPage,
  AgentEventQuery,
  AgentSubscriptionGrant,
  AgentSubscriptionRecord,
  AgentSubscriptionTarget,
  NewAgentSubscription,
  ApiKeyRecord,
  AuthConfig,
  ChangeEvent,
  EmailSettings,
  EmailSettingsPatch,
  AiSettings,
  AiSettingsPatch,
  AiStatus,
  LeadBrief,
  FieldSuggestion,
  NextStepSuggestion,
  LeadChannel,
  TelegramSettings,
  TrackingSettings,
  BackupSettings,
  BackupSettingsPatch,
  ServerStatus,
  AuditEntry,
  SecondFactorStatus,
  Passkey,
  PasskeyCreationOptions,
  PasskeyRegistration,
  TotpEnrollment,
  SecuritySettings,
  ChatSettings,
  ChatSettingsPatch,
  ChatSummary,
  Chat,
  ChatMessage,
  Desk,
  DeskEvent,
  ChatEvent,
  DeskClaim,
  SavedReply,
  SavedReplyInput,
  TrackingSettingsPatch,
  SiteVisit,
  GatewaySettings,
  ScheduleSettings,
  EmailTemplate,
  EmailTemplateDraft,
  EmailTemplatePatch,
  EmailTemplatePreview,
  CsvImportResult,
  FormDefinition,
  FormRecord,
  FunnelPatch,
  FunnelRecord,
  FunnelReport,
  FunnelReportQuery,
  LeadContactPatch,
  LeadDetail,
  LeadEventPage,
  LeadEventQuery,
  FieldDefinition,
  FieldFillResult,
  FieldPatch,
  NewField,
  NewNote,
  LeadPatch,
  LiveNotification,
  LeadPage,
  LeadQuery,
  ConversionConnection,
  GoogleAuthorization,
  ConversionConnectionInput,
  ConversionOutcome,
  ConversionSuppression,
  ConversionSuppressionInput,
  SavedView,
  SavedViewInput,
  NewConversionConnection,
  NewLead,
  NewWebhook,
  NewWebhookResult,
  Principal,
  StageRecord,
  User,
  VersionInfo,
  WebConfig,
  WebhookDelivery,
  WebhookPatch,
  WebhookRecord,
  LeadMessage,
  LeadMessagePage,
  UnmatchedMessagePage,
  EmailImportResult,
  StageEmailPreview,
  StageEmailSkip,
  StageMove,
  LeadSequenceRun,
  SequenceStepInput,
  SequenceStepPreview,
  StageSequence,
  StageSequencePatch,
  Booking,
  BookingLink,
  PortalLinkState,
  PortalSettings,
  PortalSettingsPatch,
  BookingType,
  BookingTypeInput,
} from './types.ts'

export type PhiloClientOptions = TransportOptions

const API = '/api/v1'

/** `?funnel=<id>`, or nothing for the default funnel — ADR-0009. */
function funnelParam(funnelId: number | undefined): string {
  return funnelId === undefined ? '' : `?funnel=${funnelId}`
}

function dateParam(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value
}

function leadQueryString(query: LeadQuery): string {
  const params = new URLSearchParams()
  if (query.isSpam !== undefined) params.set('spam', String(query.isSpam))
  if (query.funnelId !== undefined) params.set('funnel', String(query.funnelId))
  if (query.stageId !== undefined) params.set('stage', String(query.stageId))
  if (query.formId !== undefined) params.set('form', String(query.formId))
  // An empty search is no search; leaving the key off says so in one place.
  const search = query.search?.trim() ?? ''
  if (search !== '') params.set('search', search)
  if (query.createdAfter !== undefined) params.set('createdAfter', dateParam(query.createdAfter))
  if (query.createdBefore !== undefined) params.set('createdBefore', dateParam(query.createdBefore))
  if (query.inStageOver !== undefined) params.set('inStageOver', String(query.inStageOver))
  if (query.noContactOver !== undefined) params.set('noContactOver', String(query.noContactOver))
  if (query.noReplyOver !== undefined) params.set('noReplyOver', String(query.noReplyOver))
  for (const filter of query.fields ?? []) {
    if ('equals' in filter) params.set(`f.${filter.key}`, String(filter.equals))
    else if ('gte' in filter) params.set(`f.${filter.key}.gte`, String(filter.gte))
    else if ('lte' in filter) params.set(`f.${filter.key}.lte`, String(filter.lte))
    else if ('in' in filter) params.set(`f.${filter.key}.in`, filter.in.join(','))
    else params.set(`f.${filter.key}.empty`, String(filter.empty))
  }
  if (query.fieldIssues !== undefined) params.set('fieldIssues', String(query.fieldIssues))
  if (query.checklist !== undefined) params.set('checklist', query.checklist)
  for (const key of ['utmSource', 'utmMedium', 'utmCampaign'] as const) {
    const value = query[key]?.trim() ?? ''
    if (value !== '') params.set(key, value)
  }
  for (const check of query.checks ?? []) params.set(`check.${check.key}`, check.result)
  if (query.nextStep !== undefined) params.set('nextStep', query.nextStep)
  if (query.sortField !== undefined) params.set('sort', `field:${query.sortField}`)
  else if (query.sort !== undefined) params.set('sort', query.sort)
  if (query.order !== undefined) params.set('order', query.order)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

function eventQueryString(query: LeadEventQuery): string {
  const params = new URLSearchParams()
  if (query.types !== undefined && query.types.length > 0) params.set('types', query.types.join(','))
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const encoded = params.toString()
  return encoded === '' ? '' : `?${encoded}`
}

/**
 * The one way a client reaches Philo's API. Every method is a single request;
 * failures throw `ApiError` with the server's code.
 *
 * Every credential — the PWA's token, an API key, a connector's grant — acts
 * with its user's authority, so every method is open to every client. See
 * ADR-0007.
 */
export class PhiloClient {
  readonly #http: Transport

  constructor(options: PhiloClientOptions = {}) {
    this.#http = new Transport(options)
  }

  get baseUrl(): string {
    return this.#http.baseUrl
  }

  version(signal?: AbortSignal): Promise<VersionInfo> {
    return this.#http.request('GET', '/version', undefined, signal)
  }

  readonly auth = {
    /** Public: where to sign in. Called before there is any token. */
    config: (signal?: AbortSignal): Promise<AuthConfig> =>
      this.#http.request('GET', `${API}/auth/config`, undefined, signal),

    /** What the current token is — any credential may ask. */
    principal: (signal?: AbortSignal): Promise<Principal> =>
      this.#http.request('GET', `${API}/auth/principal`, undefined, signal),

    /** The operator the current token belongs to. */
    session: async (signal?: AbortSignal): Promise<User> => {
      const body = await this.#http.request<{ user: User }>('GET', `${API}/auth/session`, undefined, signal)
      return body.user
    },
  }

  readonly web = {
    /** Public: the operator's host script, if any — ADR-0013. Called before there is any token. */
    config: (signal?: AbortSignal): Promise<WebConfig> =>
      this.#http.request('GET', `${API}/web/config`, undefined, signal),
  }

  readonly leads = {
    list: (query: LeadQuery = {}, signal?: AbortSignal): Promise<LeadPage> =>
      this.#http.request('GET', `${API}/leads${leadQueryString(query)}`, undefined, signal),

    get: (id: number, signal?: AbortSignal): Promise<LeadDetail> => this.#lead('GET', `/${id}`, undefined, signal),

    /** The leads `query` matches as one CSV file, without paging (at most 10,000). */
    exportCsv: async (query: Omit<LeadQuery, 'limit' | 'offset'> = {}, signal?: AbortSignal): Promise<string> => {
      const res = await this.#http.send('GET', `${API}/leads/export${leadQueryString(query)}`, undefined, signal, 'text/csv')
      return await res.text()
    },

    /** Files a lead by hand. Sends no email — there was no submission to acknowledge. */
    create: (lead: NewLead): Promise<LeadDetail> => this.#lead('POST', '', lead),

    updateContact: (id: number, patch: LeadContactPatch): Promise<LeadDetail> =>
      this.#lead('PATCH', `/${id}`, patch),

    /** Contact fields and `details` in one patch. Only the keys of `details` named change. */
    update: (id: number, patch: LeadPatch): Promise<LeadDetail> => this.#lead('PATCH', `/${id}`, patch),

    moveStage: (id: number, stageId: number): Promise<LeadDetail> =>
      this.#lead('POST', `/${id}/stage`, { stageId }),

    /**
     * A move that may send the stage's email — ADR-0019. Nothing is sent
     * unless `sendEmail` is true; the answer says whether it is going out.
     * With `emailHash` from `stageEmail`, the move is refused (409
     * `stage_email_changed`) unless that exact email would still be sent.
     */
    move: (id: number, stageId: number, options: { sendEmail?: boolean; emailHash?: string } = {}): Promise<StageMove> =>
      this.#http.request('POST', `${API}/leads/${id}/stage`, { stageId, ...options }),

    /**
     * What `action` would do to each of up to MAX_BULK_LEADS leads — ADR-0042.
     * Changes and sends nothing.
     */
    previewBulk: async (leadIds: readonly number[], action: BulkAction): Promise<BulkPreview> => {
      const body = await this.#http.request<{ preview: BulkPreview }>('POST', `${API}/leads/bulk/preview`, { leadIds, action })
      return body.preview
    },

    /**
     * Does what a preview of the same `action` showed, for the leads and
     * hashes passed. A lead that changed since is left alone and says so.
     */
    applyBulk: (items: readonly { leadId: number; hash: string }[], action: BulkAction): Promise<BulkResult> =>
      this.#http.request('POST', `${API}/leads/bulk`, { items, action }),

    /** The lead's thread, newest first — ADR-0019. */
    messages: (
      id: number,
      query: { limit?: number | undefined; before?: number | undefined } = {},
      signal?: AbortSignal,
    ): Promise<LeadMessagePage> => {
      const params = new URLSearchParams()
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.before !== undefined) params.set('before', String(query.before))
      const qs = params.size === 0 ? '' : `?${params.toString()}`
      return this.#http.request('GET', `${API}/leads/${id}/messages${qs}`, undefined, signal)
    },

    /**
     * Writes to the lead in plain text. Answers with the message: `queued` (sent
     * right after) or, with `draft: true` or where the funnel holds this
     * caller's email for approval, a `draft` a person approves — ADR-0019.
     */
    sendMessage: async (
      id: number,
      message:
        | { subject: string; body: string; draft?: boolean | undefined }
        /** ADR-0034: on a chat channel the lead is on; no subject. */
        | { channel: string; body: string; draft?: boolean | undefined },
    ): Promise<LeadMessage> => {
      const answer = await this.#http.request<{ message: LeadMessage }>('POST', `${API}/leads/${id}/messages`, message)
      return answer.message
    },

    /** The business's chat channels and where the lead stands on each — ADR-0034. Email is not listed. */
    channels: async (id: number, signal?: AbortSignal): Promise<LeadChannel[]> => {
      const body = await this.#http.request<{ channels: LeadChannel[] }>('GET', `${API}/leads/${id}/channels`, undefined, signal)
      return body.channels
    },

    /** Sets the lead's address on a channel the business may open (the gateway), as a person. */
    setChannelAddress: async (id: number, channel: string, address: string): Promise<LeadChannel> => {
      const body = await this.#http.request<{ channel: LeadChannel }>(
        'POST',
        `${API}/leads/${id}/channels/${encodeURIComponent(channel)}/address`,
        { address },
      )
      return body.channel
    },

    /** The lead's meetings, newest first — ADR-0036. */
    bookings: async (id: number, signal?: AbortSignal): Promise<Booking[]> => {
      const body = await this.#http.request<{ bookings: Booking[] }>('GET', `${API}/leads/${id}/bookings`, undefined, signal)
      return body.bookings
    },

    /** The lead's own link to each enabled meeting type. It books as them without asking again. */
    bookingLinks: async (id: number, signal?: AbortSignal): Promise<BookingLink[]> => {
      const body = await this.#http.request<{ links: BookingLink[] }>('GET', `${API}/leads/${id}/booking-links`, undefined, signal)
      return body.links
    },

    /** The lead's live portal link, if any, and whether the portal is on — ADR-0041. */
    portalLink: async (id: number, signal?: AbortSignal): Promise<PortalLinkState> => {
      const body = await this.#http.request<{ portal: PortalLinkState }>('GET', `${API}/leads/${id}/portal-link`, undefined, signal)
      return body.portal
    },

    /** A new portal link for the lead, voiding the old one. Refused with the portal off. */
    issuePortalLink: async (id: number): Promise<PortalLinkState> => {
      const body = await this.#http.request<{ portal: PortalLinkState }>('POST', `${API}/leads/${id}/portal-link`, {})
      return body.portal
    },

    /** Voids the lead's portal link. */
    revokePortalLink: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/leads/${id}/portal-link`)
    },

    /** The lead's website visits, newest first, with their pages — ADR-0037. */
    visits: async (id: number, signal?: AbortSignal): Promise<SiteVisit[]> => {
      const body = await this.#http.request<{ visits: SiteVisit[] }>('GET', `${API}/leads/${id}/visits`, undefined, signal)
      return body.visits
    },

    /** The lead's latest follow-up sequence run, or null — ADR-0035. */
    sequence: async (id: number, signal?: AbortSignal): Promise<LeadSequenceRun | null> => {
      const body = await this.#http.request<{ run: LeadSequenceRun | null }>('GET', `${API}/leads/${id}/sequence`, undefined, signal)
      return body.run
    },

    /** Stops the lead's sequence; stopping nothing is not an error. */
    stopSequence: async (id: number): Promise<LeadSequenceRun | null> => {
      const body = await this.#http.request<{ run: LeadSequenceRun | null }>('POST', `${API}/leads/${id}/sequence/stop`, {})
      return body.run
    },

    /** A link that starts a Telegram chat with the business's bot as this lead. Send it to them. */
    telegramStartLink: async (id: number): Promise<string> => {
      const body = await this.#http.request<{ link: string }>('POST', `${API}/leads/${id}/channels/telegram/start-link`, {})
      return body.link
    },

    /**
     * Files a .eml on the lead as imported mail — 5.5: its own date and
     * direction stand, and a forward from the business is split into its
     * messages. Uploading the same message twice stores it once.
     */
    importEmail: async (id: number, eml: Blob | Uint8Array<ArrayBuffer> | string): Promise<EmailImportResult> => {
      const data = typeof eml === 'string' ? new TextEncoder().encode(eml) : eml
      const res = await this.#http.send('POST', `${API}/leads/${id}/messages/import`, {
        data,
        contentType: 'message/rfc822',
      })
      return (await res.json()) as EmailImportResult
    },

    /** What moving into `stageId` would offer to send this lead, or null and why not. */
    stageEmail: (
      id: number,
      stageId: number,
      signal?: AbortSignal,
    ): Promise<{ email: StageEmailPreview; reason: null } | { email: null; reason: StageEmailSkip }> =>
      this.#http.request('GET', `${API}/leads/${id}/stage-email/${stageId}`, undefined, signal),

    /** The timeline alone, newest first and paged — for a lead whose whole record is long. */
    events: (id: number, query: LeadEventQuery = {}, signal?: AbortSignal): Promise<LeadEventPage> =>
      this.#http.request('GET', `${API}/leads/${id}/events${eventQueryString(query)}`, undefined, signal),

    /**
     * A plain string is a plain note. With `contact` it records reaching the
     * lead, and moves `lastContactAt` — backdated with `contactedAt`.
     */
    addNote: (id: number, note: string | NewNote): Promise<LeadDetail> => {
      const body = typeof note === 'string' ? { note } : note
      return this.#lead('POST', `/${id}/notes`, {
        note: body.note,
        ...(body.contact === undefined ? {} : { contact: body.contact }),
        ...(body.contactedAt === undefined
          ? {}
          : { contactedAt: body.contactedAt instanceof Date ? body.contactedAt.toISOString() : body.contactedAt }),
        ...(body.nextStep === undefined ? {} : { nextStep: body.nextStep }),
      })
    },

    /** The spam view's "not spam": clears the flag and fires the held-back pipeline. */
    markNotSpam: (id: number): Promise<LeadDetail> => this.#lead('POST', `/${id}/not-spam`),

    /** For good, with everything held about the lead. There is no undo. */
    delete: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/leads/${id}`)
    },

    attachments: {
      /** Answers with the whole lead, the new file in its `attachments`. */
      upload: async (
        id: number,
        file: { data: Blob | Uint8Array<ArrayBuffer>; filename: string; contentType?: string | undefined },
      ): Promise<LeadDetail> => {
        const contentType = file.contentType ?? (file.data instanceof Blob ? file.data.type : '')
        const res = await this.#http.send(
          'POST',
          `${API}/leads/${id}/attachments?filename=${encodeURIComponent(file.filename)}`,
          { data: file.data, contentType: contentType === '' ? 'application/octet-stream' : contentType },
        )
        return ((await res.json()) as { lead: LeadDetail }).lead
      },

      download: async (id: number, attachmentId: number, signal?: AbortSignal): Promise<Blob> => {
        const res = await this.#http.send('GET', `${API}/leads/${id}/attachments/${attachmentId}`, undefined, signal)
        return res.blob()
      },

      remove: async (id: number, attachmentId: number): Promise<LeadDetail> => {
        const res = await this.#http.send('DELETE', `${API}/leads/${id}/attachments/${attachmentId}`)
        return ((await res.json()) as { lead: LeadDetail }).lead
      },
    },
  }

  readonly funnels = {
    list: async (signal?: AbortSignal): Promise<FunnelRecord[]> => {
      const body = await this.#http.request<{ funnels: FunnelRecord[] }>('GET', `${API}/funnels`, undefined, signal)
      return body.funnels
    },

    get: async (id: number, signal?: AbortSignal): Promise<FunnelRecord> => {
      const body = await this.#http.request<{ funnel: FunnelRecord }>('GET', `${API}/funnels/${id}`, undefined, signal)
      return body.funnel
    },

    /** Born with the default stages, both templates, and an intake form. */
    create: async (name: string): Promise<FunnelRecord> => {
      const body = await this.#http.request<{ funnel: FunnelRecord }>('POST', `${API}/funnels`, { name })
      return body.funnel
    },

    update: async (id: number, patch: FunnelPatch): Promise<FunnelRecord> => {
      const body = await this.#http.request<{ funnel: FunnelRecord }>('PATCH', `${API}/funnels/${id}`, patch)
      return body.funnel
    },

    /** Only an empty funnel that is not the last one. Answers with the remaining funnels. */
    delete: async (id: number): Promise<FunnelRecord[]> => {
      const body = await this.#http.request<{ funnels: FunnelRecord[] }>('DELETE', `${API}/funnels/${id}`)
      return body.funnels
    },

    /**
     * Leads from a CSV file, admin-only. A file with any row in error files
     * nothing and answers with the errors rather than throwing; `dryRun` only checks.
     */
    importCsv: async (id: number, csv: string | Blob, options: { dryRun?: boolean } = {}): Promise<CsvImportResult> => {
      const qs = options.dryRun === true ? '?dryRun=true' : ''
      try {
        const res = await this.#http.send('POST', `${API}/funnels/${id}/import${qs}`, { data: csv, contentType: 'text/csv' })
        return ((await res.json()) as { import: CsvImportResult }).import
      } catch (error) {
        if (error instanceof ApiError && error.code === 'invalid_rows' && error.extra['import'] !== undefined) {
          return error.extra['import'] as CsvImportResult
        }
        throw error
      }
    },

    /** Stages reached, time in stage, who moved leads, breakdowns and close reasons — ADR-0031. */
    report: async (id: number, query: FunnelReportQuery = {}, signal?: AbortSignal): Promise<FunnelReport> => {
      const params = new URLSearchParams()
      if (query.from !== undefined) params.set('from', query.from)
      if (query.to !== undefined) params.set('to', query.to)
      if (query.target !== undefined) params.set('target', String(query.target))
      if (query.by !== undefined) params.set('by', query.by)
      if (query.model !== undefined) params.set('model', query.model)
      const qs = params.size > 0 ? `?${params.toString()}` : ''
      const body = await this.#http.request<{ report: FunnelReport }>(
        'GET',
        `${API}/funnels/${id}/report${qs}`,
        undefined,
        signal,
      )
      return body.report
    },

    /** A funnel's typed fields — ADR-0014. Reading is open to everyone; the rest needs an admin. */
    fields: {
      list: async (funnelId: number, signal?: AbortSignal): Promise<FieldDefinition[]> => {
        const body = await this.#http.request<{ fields: FieldDefinition[] }>(
          'GET',
          `${API}/funnels/${funnelId}/fields`,
          undefined,
          signal,
        )
        return body.fields
      },

      create: async (funnelId: number, field: NewField): Promise<FieldDefinition> => {
        const body = await this.#http.request<{ field: FieldDefinition }>('POST', `${API}/funnels/${funnelId}/fields`, field)
        return body.field
      },

      update: async (funnelId: number, fieldId: number, patch: FieldPatch): Promise<FieldDefinition> => {
        const body = await this.#http.request<{ field: FieldDefinition }>(
          'PATCH',
          `${API}/funnels/${funnelId}/fields/${fieldId}`,
          patch,
        )
        return body.field
      },

      /** The definition only: values already on leads stay. Answers with the remaining fields. */
      delete: async (funnelId: number, fieldId: number): Promise<FieldDefinition[]> => {
        const body = await this.#http.request<{ fields: FieldDefinition[] }>(
          'DELETE',
          `${API}/funnels/${funnelId}/fields/${fieldId}`,
        )
        return body.fields
      },

      /** Every field of the funnel, in the new order. */
      reorder: async (funnelId: number, fieldIds: number[]): Promise<FieldDefinition[]> => {
        const body = await this.#http.request<{ fields: FieldDefinition[] }>(
          'POST',
          `${API}/funnels/${funnelId}/fields/reorder`,
          { fieldIds },
        )
        return body.fields
      },

      /** Fills the field from intake answers on the funnel's leads that have no value for it. */
      fillFromIntake: (funnelId: number, fieldId: number): Promise<FieldFillResult> =>
        this.#http.request('POST', `${API}/funnels/${funnelId}/fields/${fieldId}/fill`),
    },

    /** A funnel's screening checklist — ADR-0014. Reading is open to everyone; the rest needs an admin. */
    checklist: {
      list: async (funnelId: number, signal?: AbortSignal): Promise<ChecklistItem[]> => {
        const body = await this.#http.request<{ items: ChecklistItem[] }>(
          'GET',
          `${API}/funnels/${funnelId}/checklist`,
          undefined,
          signal,
        )
        return body.items
      },

      create: async (funnelId: number, item: { key: string; question: string }): Promise<ChecklistItem> => {
        const body = await this.#http.request<{ item: ChecklistItem }>('POST', `${API}/funnels/${funnelId}/checklist`, item)
        return body.item
      },

      /** The question only; `key` cannot change. */
      update: async (funnelId: number, itemId: number, patch: { question: string }): Promise<ChecklistItem> => {
        const body = await this.#http.request<{ item: ChecklistItem }>(
          'PATCH',
          `${API}/funnels/${funnelId}/checklist/${itemId}`,
          patch,
        )
        return body.item
      },

      /** The item only: results already recorded on leads stay. Answers with the remaining items. */
      delete: async (funnelId: number, itemId: number): Promise<ChecklistItem[]> => {
        const body = await this.#http.request<{ items: ChecklistItem[] }>(
          'DELETE',
          `${API}/funnels/${funnelId}/checklist/${itemId}`,
        )
        return body.items
      },

      /** Every item of the funnel, in the new order. */
      reorder: async (funnelId: number, itemIds: number[]): Promise<ChecklistItem[]> => {
        const body = await this.#http.request<{ items: ChecklistItem[] }>(
          'POST',
          `${API}/funnels/${funnelId}/checklist/reorder`,
          { itemIds },
        )
        return body.items
      },
    },

    /**
     * A funnel's stage rules — ADR-0014 and ADR-0016. Reading is open to
     * everyone; the rest needs an admin. A rule is created disabled: preview
     * it, show the person who would move, then enable it with the total they
     * saw. `enable` fails with `preview_changed` (409, with the new `count`)
     * when more leads would move than that, and with `rule_cycle` (409, naming
     * the `rules`) when a rule with no time condition would close a loop of
     * such rules.
     */
    rules: {
      list: async (funnelId: number, signal?: AbortSignal): Promise<StageRule[]> => {
        const body = await this.#http.request<{ rules: StageRule[] }>('GET', `${API}/funnels/${funnelId}/rules`, undefined, signal)
        return body.rules
      },

      create: async (funnelId: number, rule: NewStageRule): Promise<StageRule> => {
        const body = await this.#http.request<{ rule: StageRule }>('POST', `${API}/funnels/${funnelId}/rules`, rule)
        return body.rule
      },

      update: async (funnelId: number, ruleId: number, patch: StageRulePatch): Promise<StageRule> => {
        const body = await this.#http.request<{ rule: StageRule }>('PATCH', `${API}/funnels/${funnelId}/rules/${ruleId}`, patch)
        return body.rule
      },

      /** The dry run; `draft` previews an unsaved edit of the rule. Changes nothing. */
      preview: (funnelId: number, ruleId: number, draft: StageRuleDraft = {}): Promise<StageRulePreview> =>
        this.#http.request('POST', `${API}/funnels/${funnelId}/rules/${ruleId}/preview`, draft),

      enable: async (funnelId: number, ruleId: number, expectedCount: number): Promise<StageRule> => {
        const body = await this.#http.request<{ rule: StageRule }>('POST', `${API}/funnels/${funnelId}/rules/${ruleId}/enable`, {
          expectedCount,
        })
        return body.rule
      },

      /** Answers with the remaining rules. */
      delete: async (funnelId: number, ruleId: number): Promise<StageRule[]> => {
        const body = await this.#http.request<{ rules: StageRule[] }>('DELETE', `${API}/funnels/${funnelId}/rules/${ruleId}`)
        return body.rules
      },
    },

    /**
     * A funnel's ad-platform conversion tracking — ADR-0015. Reading is open to
     * everyone, without credentials; the rest needs an admin.
     */
    conversions: {
      list: async (funnelId: number, signal?: AbortSignal): Promise<ConversionConnection[]> => {
        const body = await this.#http.request<{ connections: ConversionConnection[] }>(
          'GET',
          `${API}/funnels/${funnelId}/conversions`,
          undefined,
          signal,
        )
        return body.connections
      },

      /** Created off. */
      create: async (funnelId: number, connection: NewConversionConnection): Promise<ConversionConnection> => {
        const body = await this.#http.request<{ connection: ConversionConnection }>(
          'POST',
          `${API}/funnels/${funnelId}/conversions`,
          connection,
        )
        return body.connection
      },

      update: async (
        funnelId: number,
        connectionId: number,
        patch: ConversionConnectionInput,
      ): Promise<ConversionConnection> => {
        const body = await this.#http.request<{ connection: ConversionConnection }>(
          'PATCH',
          `${API}/funnels/${funnelId}/conversions/${connectionId}`,
          patch,
        )
        return body.connection
      },

      /** One call to the platform now. A refused one still answers, with `ok: false`. */
      test: async (funnelId: number, connectionId: number): Promise<ConversionOutcome> => {
        const body = await this.#http.request<{ outcome: ConversionOutcome }>(
          'POST',
          `${API}/funnels/${funnelId}/conversions/${connectionId}/test`,
        )
        return body.outcome
      },

      /**
       * Google's consent page for a connection that signs in with the
       * operator's own OAuth client — ADR-0021. Send the browser to `url`;
       * Google returns it to `redirectUri`, which the OAuth client must list.
       */
      googleAuthorize: async (funnelId: number, connectionId: number): Promise<GoogleAuthorization> =>
        this.#http.request<GoogleAuthorization>('POST', `${API}/funnels/${funnelId}/conversions/${connectionId}/google/authorize`),

      /** Drops whatever is waiting to send. Answers with the remaining connections. */
      delete: async (funnelId: number, connectionId: number): Promise<ConversionConnection[]> => {
        const body = await this.#http.request<{ connections: ConversionConnection[] }>(
          'DELETE',
          `${API}/funnels/${funnelId}/conversions/${connectionId}`,
        )
        return body.connections
      },
    },
  }

  /** `funnelId` left out means the default funnel, on every method that takes one. */
  readonly stages = {
    list: async (signal?: AbortSignal, funnelId?: number): Promise<StageRecord[]> => {
      const body = await this.#http.request<{ stages: StageRecord[] }>(
        'GET',
        `${API}/stages${funnelParam(funnelId)}`,
        undefined,
        signal,
      )
      return body.stages
    },

    /** Appended to the end of the funnel — the server decides the position. */
    create: async (name: string, isTerminal: boolean, funnelId?: number): Promise<StageRecord> => {
      const body = await this.#http.request<{ stage: StageRecord }>('POST', `${API}/stages${funnelParam(funnelId)}`, {
        name,
        isTerminal,
      })
      return body.stage
    },

    update: async (
      id: number,
      patch: {
        name?: string | undefined
        isTerminal?: boolean | undefined
        askFieldId?: number | null | undefined
        portalLabel?: string | null | undefined
        portalMessage?: string | null | undefined
        portalRequests?: PortalRequests | null | undefined
      },
    ): Promise<StageRecord> => {
      const body = await this.#http.request<{ stage: StageRecord }>('PATCH', `${API}/stages/${id}`, patch)
      return body.stage
    },

    /** The complete funnel in its new order; the server refuses a partial one. */
    reorder: async (stageIds: number[], funnelId?: number): Promise<StageRecord[]> => {
      const body = await this.#http.request<{ stages: StageRecord[] }>(
        'POST',
        `${API}/stages/reorder${funnelParam(funnelId)}`,
        { stageIds },
      )
      return body.stages
    },

    /** Answers with the remaining funnel. */
    delete: async (id: number): Promise<StageRecord[]> => {
      const body = await this.#http.request<{ stages: StageRecord[] }>('DELETE', `${API}/stages/${id}`)
      return body.stages
    },

    /** The stage's follow-up sequence — ADR-0035. Off with no steps until an admin sets one. */
    sequence: async (id: number, signal?: AbortSignal): Promise<StageSequence> => {
      const body = await this.#http.request<{ sequence: StageSequence }>('GET', `${API}/stages/${id}/sequence`, undefined, signal)
      return body.sequence
    },

    /** Admin only. `steps`, when given, replaces them all; it applies to leads that enter from now on. */
    setSequence: async (id: number, patch: StageSequencePatch): Promise<StageSequence> => {
      const body = await this.#http.request<{ sequence: StageSequence }>('PATCH', `${API}/stages/${id}/sequence`, patch)
      return body.sequence
    },

    /** Admin only. Each step rendered for a lead, or the sample lead without one. */
    previewSequence: async (
      id: number,
      input: { steps?: SequenceStepInput[] | undefined; leadId?: number | undefined } = {},
    ): Promise<SequenceStepPreview[]> => {
      const body = await this.#http.request<{ steps: SequenceStepPreview[] }>('POST', `${API}/stages/${id}/sequence/preview`, input)
      return body.steps
    },
  }

  /** Meeting types a lead can book — ADR-0036. Any user reads; an admin edits. */
  readonly bookingTypes = {
    list: async (signal?: AbortSignal): Promise<BookingType[]> => {
      const body = await this.#http.request<{ types: BookingType[] }>('GET', `${API}/booking-types`, undefined, signal)
      return body.types
    },
    create: async (input: BookingTypeInput & { funnelId: number; slug: string; name: string; durationMinutes: number }): Promise<BookingType> => {
      const body = await this.#http.request<{ type: BookingType }>('POST', `${API}/booking-types`, input)
      return body.type
    },
    update: async (id: number, patch: BookingTypeInput): Promise<BookingType> => {
      const body = await this.#http.request<{ type: BookingType }>('PATCH', `${API}/booking-types/${id}`, patch)
      return body.type
    },
    delete: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/booking-types/${id}`)
    },
  }

  /** Booked meetings — ADR-0036. */
  readonly bookings = {
    /** Cancels it; the lead and the host get a cancellation with the calendar update. */
    cancel: async (id: number): Promise<Booking> => {
      const body = await this.#http.request<{ booking: Booking }>('POST', `${API}/bookings/${id}/cancel`, {})
      return body.booking
    },
  }

  /** The business's clock — ADR-0017. Admin only. */
  readonly scheduleSettings = {
    get: async (signal?: AbortSignal): Promise<ScheduleSettings> => {
      const body = await this.#http.request<{ settings: ScheduleSettings }>(
        'GET',
        `${API}/settings/schedule`,
        undefined,
        signal,
      )
      return body.settings
    },

    /** An IANA zone name, such as `America/Chicago`; refused with `invalid_timezone` otherwise. */
    update: async (patch: Partial<ScheduleSettings>): Promise<ScheduleSettings> => {
      const body = await this.#http.request<{ settings: ScheduleSettings }>('PATCH', `${API}/settings/schedule`, patch)
      return body.settings
    },
  }

  readonly emailSettings = {
    get: async (signal?: AbortSignal): Promise<EmailSettings> => {
      const body = await this.#http.request<{ settings: EmailSettings }>(
        'GET',
        `${API}/settings/email`,
        undefined,
        signal,
      )
      return body.settings
    },

    update: async (patch: EmailSettingsPatch): Promise<EmailSettings> => {
      const body = await this.#http.request<{ settings: EmailSettings }>('PATCH', `${API}/settings/email`, patch)
      return body.settings
    },

    /** Sends with the settings as stored, so save first. */
    sendTest: async (to: string): Promise<void> => {
      await this.#http.request('POST', `${API}/settings/email/test`, { to })
    },
  }

  /** The AI features — ADR-0033. Each proposes; none writes to a lead. */
  readonly ai = {
    /** Whether AI is on, and whether the deployment locked it off. */
    status: (signal?: AbortSignal): Promise<AiStatus> =>
      this.#http.request<AiStatus>('GET', `${API}/ai`, undefined, signal),

    /** Whether an admin has turned AI on. */
    enabled: async (signal?: AbortSignal): Promise<boolean> => (await this.ai.status(signal)).enabled,

    /** The stored brief of a lead, or null. */
    brief: async (leadId: number, signal?: AbortSignal): Promise<LeadBrief | null> => {
      const body = await this.#http.request<{ brief: LeadBrief | null }>(
        'GET',
        `${API}/ai/leads/${leadId}/brief`,
        undefined,
        signal,
      )
      return body.brief
    },

    /**
     * A reply drafted by the model into the approval queue (ADR-0019). Always a
     * draft: a person reads, edits and approves it to send.
     */
    draftReply: async (leadId: number, instruction?: string): Promise<LeadMessage> => {
      const body = await this.#http.request<{ message: LeadMessage }>(
        'POST',
        `${API}/ai/leads/${leadId}/reply`,
        instruction === undefined || instruction.trim() === '' ? {} : { instruction },
      )
      return body.message
    },

    /**
     * A plain-language request turned into the lead list's search syntax
     * (ADR-0022). Check it with the same parser as typed text before running it.
     */
    compileSearch: async (text: string, funnelId?: number): Promise<string> => {
      const body = await this.#http.request<{ query: string }>(
        'POST',
        `${API}/ai/search`,
        funnelId === undefined ? { text } : { text, funnelId },
      )
      return body.query
    },

    /** A proposed next step, or null when the model sees nothing owed. Nothing is written. */
    suggestNextStep: async (leadId: number): Promise<NextStepSuggestion | null> => {
      const body = await this.#http.request<{ suggestion: NextStepSuggestion | null }>(
        'POST',
        `${API}/ai/leads/${leadId}/next-step`,
        {},
      )
      return body.suggestion
    },

    /** Values for the lead's empty fields, each with the words it came from. Nothing is written. */
    suggestFields: async (leadId: number): Promise<FieldSuggestion[]> => {
      const body = await this.#http.request<{ suggestions: FieldSuggestion[] }>('POST', `${API}/ai/leads/${leadId}/fields`, {})
      return body.suggestions
    },

    /** Ask the model for a fresh brief. */
    writeBrief: async (leadId: number): Promise<LeadBrief> => {
      const body = await this.#http.request<{ brief: LeadBrief }>('POST', `${API}/ai/leads/${leadId}/brief`, {})
      return body.brief
    },
  }

  /** The model endpoint — ADR-0033. Admin only. */
  readonly aiSettings = {
    get: async (signal?: AbortSignal): Promise<AiSettings> => {
      const body = await this.#http.request<{ settings: AiSettings }>('GET', `${API}/settings/ai`, undefined, signal)
      return body.settings
    },

    update: async (patch: AiSettingsPatch): Promise<AiSettings> => {
      const body = await this.#http.request<{ settings: AiSettings }>('PATCH', `${API}/settings/ai`, patch)
      return body.settings
    },

    /** One short prompt to the endpoint as stored. Answers the model's reply. */
    test: async (): Promise<string> => {
      const body = await this.#http.request<{ ok: true; answer: string }>('POST', `${API}/settings/ai/test`, {})
      return body.answer
    },
  }

  /** The Telegram bot — ADR-0034. Admin only; the token is write-only. */
  readonly telegramSettings = {
    get: async (signal?: AbortSignal): Promise<TelegramSettings> => {
      const body = await this.#http.request<{ telegram: TelegramSettings }>('GET', `${API}/settings/telegram`, undefined, signal)
      return body.telegram
    },

    /** A token from @BotFather connects the bot (checked with Telegram first); null disconnects it. */
    update: async (botToken: string | null): Promise<TelegramSettings> => {
      const body = await this.#http.request<{ telegram: TelegramSettings }>('PATCH', `${API}/settings/telegram`, { botToken })
      return body.telegram
    },
  }

  /** Website activity — ADR-0037. Admin only. */
  readonly trackingSettings = {
    get: async (signal?: AbortSignal): Promise<TrackingSettings> => {
      const body = await this.#http.request<{ tracking: TrackingSettings }>('GET', `${API}/settings/tracking`, undefined, signal)
      return body.tracking
    },

    update: async (patch: TrackingSettingsPatch): Promise<TrackingSettings> => {
      const body = await this.#http.request<{ tracking: TrackingSettings }>('PATCH', `${API}/settings/tracking`, patch)
      return body.tracking
    },
  }

  /** The lead portal — ADR-0041. Admins. */
  readonly portalSettings = {
    get: async (signal?: AbortSignal): Promise<PortalSettings> => {
      const body = await this.#http.request<{ portal: PortalSettings }>('GET', `${API}/settings/portal`, undefined, signal)
      return body.portal
    },

    update: async (patch: PortalSettingsPatch): Promise<PortalSettings> => {
      const body = await this.#http.request<{ portal: PortalSettings }>('PATCH', `${API}/settings/portal`, patch)
      return body.portal
    },
  }

  /** How the server is doing — ADR-0039. Admins. */
  readonly server = {
    status: async (signal?: AbortSignal): Promise<ServerStatus> => {
      const body = await this.#http.request<{ status: ServerStatus }>('GET', `${API}/settings/status`, undefined, signal)
      return body.status
    },
  }

  /** Who changed the setup, newest first, 100 at a time — ADR-0039. Admins. */
  readonly audit = {
    list: async (options: { before?: number; userId?: number } = {}, signal?: AbortSignal): Promise<AuditEntry[]> => {
      const query = new URLSearchParams()
      if (options.before !== undefined) query.set('before', String(options.before))
      if (options.userId !== undefined) query.set('userId', String(options.userId))
      const suffix = query.size === 0 ? '' : `?${query}`
      const body = await this.#http.request<{ entries: AuditEntry[] }>('GET', `${API}/audit${suffix}`, undefined, signal)
      return body.entries
    },
  }

  /** Whether everyone must use two-step sign-in — ADR-0039. Admins. */
  readonly securitySettings = {
    get: async (signal?: AbortSignal): Promise<SecuritySettings> => {
      const body = await this.#http.request<{ security: SecuritySettings }>(
        'GET',
        `${API}/settings/security`,
        undefined,
        signal,
      )
      return body.security
    },

    /** Turning it on needs your own second factor first (`enroll_first`). */
    update: async (patch: SecuritySettings): Promise<SecuritySettings> => {
      const body = await this.#http.request<{ security: SecuritySettings }>('PATCH', `${API}/settings/security`, patch)
      return body.security
    },
  }

  /** Scheduled backups — ADR-0039. Admins. */
  readonly backupSettings = {
    get: async (signal?: AbortSignal): Promise<BackupSettings> => {
      const body = await this.#http.request<{ backups: BackupSettings }>('GET', `${API}/settings/backups`, undefined, signal)
      return body.backups
    },

    update: async (patch: BackupSettingsPatch): Promise<BackupSettings> => {
      const body = await this.#http.request<{ backups: BackupSettings }>('PATCH', `${API}/settings/backups`, patch)
      return body.backups
    },

    /** Starts a backup; follow it with `get` (`running`, then `last`). */
    run: async (): Promise<BackupSettings> => {
      const body = await this.#http.request<{ backups: BackupSettings }>('POST', `${API}/settings/backups/run`)
      return body.backups
    },
  }

  /** The web chat widget — ADR-0038. Admin only. */
  readonly chatSettings = {
    get: async (signal?: AbortSignal): Promise<ChatSettings> => {
      const body = await this.#http.request<{ chat: ChatSettings }>('GET', `${API}/settings/chat`, undefined, signal)
      return body.chat
    },

    update: async (patch: ChatSettingsPatch): Promise<ChatSettings> => {
      const body = await this.#http.request<{ chat: ChatSettings }>('PATCH', `${API}/settings/chat`, patch)
      return body.chat
    },
  }

  /** Web chats — ADR-0038. Any user. */
  readonly chats = {
    list: async (status: 'open' | 'closed' | 'all' = 'open', signal?: AbortSignal): Promise<ChatSummary[]> => {
      const body = await this.#http.request<{ chats: ChatSummary[] }>(
        'GET',
        `${API}/chats?status=${encodeURIComponent(status)}`,
        undefined,
        signal,
      )
      return body.chats
    },

    get: async (id: number, signal?: AbortSignal): Promise<{ chat: Chat; messages: ChatMessage[] }> =>
      this.#http.request<{ chat: Chat; messages: ChatMessage[] }>('GET', `${API}/chats/${id}`, undefined, signal),

    /**
     * Answers the visitor. On a chat joined to a lead this is the lead's message,
     * held for approval when the funnel asks for it.
     */
    reply: async (id: number, text: string): Promise<{ id: string; status: string }> => {
      const body = await this.#http.request<{ message: { id: string; status: string } }>(
        'POST',
        `${API}/chats/${id}/messages`,
        { text },
      )
      return body.message
    },

    /** One chat's messages and the visitor's typing while open. Settles when the server ends the stream. */
    stream: async (id: number, onEvent: (event: ChatEvent) => void, signal?: AbortSignal): Promise<void> => {
      const body = await this.#http.stream(`${API}/chats/${id}/events`, signal)
      for await (const event of serverSentEvents(body)) onEvent(JSON.parse(event.data) as ChatEvent)
    },

    typing: async (id: number): Promise<void> => {
      await this.#http.request('POST', `${API}/chats/${id}/typing`)
    },

    /** A reply the AI proposes, for a person to edit and send. Sends nothing. */
    suggest: async (id: number): Promise<string> => {
      const body = await this.#http.request<{ text: string }>('POST', `${API}/chats/${id}/suggest`)
      return body.text
    },

    close: async (id: number): Promise<void> => {
      await this.#http.request('POST', `${API}/chats/${id}/close`)
    },
  }

  /** The desk — ADR-0038. Any user. */
  readonly desk = {
    get: async (signal?: AbortSignal): Promise<Desk> => this.#http.request<Desk>('GET', `${API}/desk`, undefined, signal),

    claim: async (kind: 'lead' | 'chat', id: number): Promise<DeskClaim> => {
      const body = await this.#http.request<{ claim: DeskClaim }>('POST', `${API}/desk/${kind}/${id}/claim`)
      return body.claim
    },

    release: async (kind: 'lead' | 'chat', id: number): Promise<void> => {
      await this.#http.request('POST', `${API}/desk/${kind}/${id}/release`)
    },

    /** Presence, typing, claims and changes while open. Settles when the server ends the stream. */
    stream: async (onEvent: (event: DeskEvent) => void, signal?: AbortSignal): Promise<void> => {
      const body = await this.#http.stream(`${API}/desk/events`, signal)
      for await (const event of serverSentEvents(body)) onEvent(JSON.parse(event.data) as DeskEvent)
    },

    /** Tells the others at the desk you are writing here. */
    typing: async (kind: 'lead' | 'chat', id: number): Promise<void> => {
      await this.#http.request('POST', `${API}/desk/${kind}/${id}/typing`)
    },
  }

  /** Saved replies — ADR-0038. Reading and filling in: any user. Writing: admins. */
  readonly savedReplies = {
    list: async (signal?: AbortSignal): Promise<SavedReply[]> => {
      const body = await this.#http.request<{ replies: SavedReply[] }>('GET', `${API}/saved-replies`, undefined, signal)
      return body.replies
    },

    create: async (input: SavedReplyInput): Promise<SavedReply> => {
      const body = await this.#http.request<{ reply: SavedReply }>('POST', `${API}/saved-replies`, input)
      return body.reply
    },

    update: async (id: number, patch: Partial<SavedReplyInput>): Promise<SavedReply> => {
      const body = await this.#http.request<{ reply: SavedReply }>('PATCH', `${API}/saved-replies/${id}`, patch)
      return body.reply
    },

    delete: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/saved-replies/${id}`)
    },

    /** The reply filled in with this lead's details; without one (an anonymous chat) they come out empty. */
    render: async (id: number, leadId?: number | null): Promise<string> => {
      const body = await this.#http.request<{ text: string }>(
        'POST',
        `${API}/saved-replies/${id}/render`,
        leadId === undefined || leadId === null ? {} : { leadId },
      )
      return body.text
    },
  }

  /** The message gateway — ADR-0034, 13.3. Admin only. */
  readonly gatewaySettings = {
    get: async (signal?: AbortSignal): Promise<GatewaySettings> => {
      const body = await this.#http.request<{ gateway: GatewaySettings }>('GET', `${API}/settings/gateway`, undefined, signal)
      return body.gateway
    },

    /**
     * Connects or moves the gateway; null disconnects. The signing secret comes
     * back only when it is made (first connect, or `rotateSecret`): keep it then.
     */
    update: async (
      url: string | null,
      options: { rotateSecret?: boolean } = {},
    ): Promise<{ gateway: GatewaySettings; secret?: string }> =>
      this.#http.request('PATCH', `${API}/settings/gateway`, { url, ...options }),
  }

  /** One funnel's templates; `funnelId` left out means the default funnel. */
  readonly emailTemplates = {
    list: async (signal?: AbortSignal, funnelId?: number): Promise<EmailTemplate[]> => {
      const body = await this.#http.request<{ templates: EmailTemplate[] }>(
        'GET',
        `${API}/settings/email/templates${funnelParam(funnelId)}`,
        undefined,
        signal,
      )
      return body.templates
    },

    get: async (trigger: string, signal?: AbortSignal, funnelId?: number): Promise<EmailTemplate> => {
      const body = await this.#http.request<{ template: EmailTemplate }>(
        'GET',
        `${API}/settings/email/templates/${encodeURIComponent(trigger)}${funnelParam(funnelId)}`,
        undefined,
        signal,
      )
      return body.template
    },

    /** Refused outright if the source does not render, so nothing saves silently. */
    update: async (trigger: string, patch: EmailTemplatePatch, funnelId?: number): Promise<EmailTemplate> => {
      const body = await this.#http.request<{ template: EmailTemplate }>(
        'PATCH',
        `${API}/settings/email/templates/${encodeURIComponent(trigger)}${funnelParam(funnelId)}`,
        patch,
      )
      return body.template
    },

    /** A stage's email only — ADR-0019. Saving one with `update` creates it. */
    delete: async (trigger: string, funnelId?: number): Promise<void> => {
      await this.#http.request(
        'DELETE',
        `${API}/settings/email/templates/${encodeURIComponent(trigger)}${funnelParam(funnelId)}`,
      )
    },

    /** Renders and saves nothing. */
    preview: async (
      trigger: string,
      draft: EmailTemplateDraft = {},
      funnelId?: number,
    ): Promise<EmailTemplatePreview> => {
      const body = await this.#http.request<{ preview: EmailTemplatePreview }>(
        'POST',
        `${API}/settings/email/templates/${encodeURIComponent(trigger)}/preview${funnelParam(funnelId)}`,
        draft,
      )
      return body.preview
    },

    /**
     * The page a client frames to show a preview's `body`: it renders the HTML
     * it is sent by `postMessage` with the inline styles and images an email
     * uses, which a `srcdoc` frame under the PWA's CSP would strip. Public and
     * holding no data, so it is a URL, not a request. The protocol: the page
     * posts `{ type: 'philo:email-preview-ready' }` to its parent, which
     * answers `{ type: 'philo:email-preview', html }`.
     */
    previewFrameUrl: (): string => `${this.#http.baseUrl}/api/email-preview`,

    /** Goes to the signed-in operator's own address; answers with it. */
    sendTest: async (trigger: string, draft: EmailTemplateDraft = {}, funnelId?: number): Promise<string> => {
      const body = await this.#http.request<{ ok: true; to: string }>(
        'POST',
        `${API}/settings/email/templates/${encodeURIComponent(trigger)}/test${funnelParam(funnelId)}`,
        draft,
      )
      return body.to
    },
  }

  /** The review queue: inbound mail that named no lead — ADR-0019. Any user. */
  readonly messages = {
    unmatched: (
      query: { limit?: number | undefined; before?: number | undefined } = {},
      signal?: AbortSignal,
    ): Promise<UnmatchedMessagePage> => {
      const params = new URLSearchParams()
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.before !== undefined) params.set('before', String(query.before))
      const qs = params.size === 0 ? '' : `?${params.toString()}`
      return this.#http.request('GET', `${API}/messages/unmatched${qs}`, undefined, signal)
    },

    /** Files a queued message on a lead; its timers move as if it had come in with the token. */
    assign: async (id: number, leadId: number): Promise<LeadMessage> => {
      const answer = await this.#http.request<{ message: LeadMessage }>('POST', `${API}/messages/${id}/assign`, { leadId })
      return answer.message
    },

    /** A file held with a review-queue message. */
    downloadAttachment: async (id: number, attachmentId: number, signal?: AbortSignal): Promise<Blob> => {
      const res = await this.#http.send('GET', `${API}/messages/${id}/attachments/${attachmentId}`, undefined, signal)
      return res.blob()
    },

    /** Deletes a message waiting in the review queue, or a draft, for good. */
    discard: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/messages/${id}`)
    },

    /** Drafts waiting for a person's approval, across funnels, oldest first — ADR-0019. */
    drafts: (signal?: AbortSignal): Promise<LeadMessagePage> =>
      this.#http.request('GET', `${API}/messages/drafts`, undefined, signal),

    /** Edits a draft. */
    updateDraft: async (id: number, patch: { subject?: string | undefined; body?: string | undefined }): Promise<LeadMessage> => {
      const answer = await this.#http.request<{ message: LeadMessage }>('PATCH', `${API}/messages/${id}`, patch)
      return answer.message
    },

    /**
     * Approves and sends a draft. A person's own credential only: an API key
     * or connector gets 403. `draftHash` is the draft's as it was read; the
     * approval is refused (409 `draft_changed`) if its text changed since.
     */
    approve: async (id: number, draftHash: string): Promise<LeadMessage> => {
      const answer = await this.#http.request<{ message: LeadMessage }>('POST', `${API}/messages/${id}/approve`, {
        emailHash: draftHash,
      })
      return answer.message
    },
  }

  /** People — ADR-0012. Any user may list them; every change needs an admin. */
  readonly users = {
    list: (signal?: AbortSignal): Promise<PeopleList> => this.#http.request('GET', `${API}/users`, undefined, signal),

    /** Built-in IdP only. The invite link is in this response alone. */
    invite: (person: { email: string; role: Role; name?: string | null }): Promise<InviteResult> =>
      this.#http.request('POST', `${API}/users`, person),

    /** Change a role, or deactivate (`disabled: true`) and reactivate. */
    update: async (id: number, patch: { role?: Role; disabled?: boolean }): Promise<Person> => {
      const body = await this.#http.request<{ user: Person }>('PATCH', `${API}/users/${id}`, patch)
      return body.user
    },

    /** A fresh invite link for someone still invited; the old one stops working. */
    reinvite: (id: number): Promise<InviteResult> => this.#http.request('POST', `${API}/users/${id}/invite`, {}),

    /** Built-in IdP only. Using the link sets a new password and signs the account out everywhere. */
    resetLink: (id: number): Promise<ResetLink> => this.#http.request('POST', `${API}/users/${id}/reset-link`, {}),

    /** Turns off someone's two-step sign-in, when their phone and recovery codes are lost. Admins. */
    resetSecondFactor: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/users/${id}/second-factor`)
    },
  }

  /** Your own account. */
  readonly account = {
    get: async (signal?: AbortSignal): Promise<Account> => {
      const body = await this.#http.request<{ account: Account }>('GET', `${API}/account`, undefined, signal)
      return body.account
    },

    update: async (patch: AccountPatch): Promise<Account> => {
      const body = await this.#http.request<{ account: Account }>('PATCH', `${API}/account`, patch)
      return body.account
    },

    /** Built-in IdP only. Signs out your other sessions and voids any pending reset link. */
    changePassword: async (currentPassword: string, newPassword: string): Promise<void> => {
      await this.#http.request('POST', `${API}/account/password`, { currentPassword, newPassword })
    },

    /** Two-step sign-in — ADR-0039. Built-in IdP only. */
    secondFactor: {
      get: async (signal?: AbortSignal): Promise<SecondFactorStatus> => {
        const body = await this.#http.request<{ secondFactor: SecondFactorStatus }>(
          'GET',
          `${API}/account/second-factor`,
          undefined,
          signal,
        )
        return body.secondFactor
      },

      /** Starts setting up an authenticator app; it counts once `confirmTotp` sees a code. */
      startTotp: async (currentPassword: string): Promise<TotpEnrollment> => {
        const body = await this.#http.request<{ totp: TotpEnrollment }>('POST', `${API}/account/second-factor/totp`, {
          currentPassword,
        })
        return body.totp
      },

      /** Returns the recovery codes, shown this once. */
      confirmTotp: async (code: string): Promise<string[]> => {
        const body = await this.#http.request<{ recoveryCodes: string[] }>(
          'POST',
          `${API}/account/second-factor/totp/confirm`,
          { code },
        )
        return body.recoveryCodes
      },

      /** New recovery codes for a code from the app; the old ones stop working. */
      regenerateRecoveryCodes: async (code: string): Promise<string[]> => {
        const body = await this.#http.request<{ recoveryCodes: string[] }>(
          'POST',
          `${API}/account/second-factor/recovery-codes`,
          { code },
        )
        return body.recoveryCodes
      },

      remove: async (code: string): Promise<void> => {
        await this.#http.request('POST', `${API}/account/second-factor/remove`, { code })
      },
    },

    /** Passkeys — ADR-0039. Built-in IdP only. */
    passkeys: {
      list: async (signal?: AbortSignal): Promise<Passkey[]> => {
        const body = await this.#http.request<{ passkeys: Passkey[] }>(
          'GET',
          `${API}/account/passkeys`,
          undefined,
          signal,
        )
        return body.passkeys
      },

      /** Options for `navigator.credentials.create`; good for five minutes. */
      options: async (currentPassword: string): Promise<PasskeyCreationOptions> => {
        const body = await this.#http.request<{ options: PasskeyCreationOptions }>(
          'POST',
          `${API}/account/passkeys/options`,
          { currentPassword },
        )
        return body.options
      },

      /** Recovery codes come back with your first second factor, shown this once. */
      add: (
        response: PasskeyRegistration,
        name: string,
      ): Promise<{ passkey: Passkey; recoveryCodes: string[] | null }> =>
        this.#http.request('POST', `${API}/account/passkeys`, { response, name }),

      remove: async (id: number): Promise<void> => {
        await this.#http.request('DELETE', `${API}/account/passkeys/${id}`)
      },
    },
  }

  readonly apiKeys = {
    list: async (signal?: AbortSignal): Promise<ApiKeyRecord[]> => {
      const body = await this.#http.request<{ keys: ApiKeyRecord[] }>('GET', `${API}/api-keys`, undefined, signal)
      return body.keys
    },

    /** The one call that ever sees a secret. Nothing stores it. */
    create: (name: string): Promise<{ key: ApiKeyRecord; secret: string }> =>
      this.#http.request('POST', `${API}/api-keys`, { name }),

    revoke: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/api-keys/${id}`)
    },
  }

  readonly push = {
    /** The VAPID public key a browser subscribes with (`applicationServerKey`). */
    publicKey: async (signal?: AbortSignal): Promise<string> => {
      const body = await this.#http.request<{ publicKey: string }>('GET', `${API}/push/key`, undefined, signal)
      return body.publicKey
    },

    /** Takes the serialized `PushSubscription` as the browser hands it over. */
    subscribe: async (subscription: unknown): Promise<void> => {
      await this.#http.request('POST', `${API}/push/subscriptions`, subscription)
    },

    unsubscribe: async (endpoint: string): Promise<void> => {
      await this.#http.request('DELETE', `${API}/push/subscriptions`, { endpoint })
    },

    /**
     * New leads while the stream is open, for a browser that cannot subscribe to
     * push. Settles when the server ends the stream — it does, every few minutes,
     * so the caller reconnects with a fresh token — and rejects on abort or a
     * dropped connection.
     */
    live: async (onNotification: (notification: LiveNotification) => void, signal?: AbortSignal): Promise<void> => {
      const body = await this.#http.stream(`${API}/push/live`, signal)
      for await (const event of serverSentEvents(body)) {
        if (event.name === 'lead') onNotification(JSON.parse(event.data) as LiveNotification)
      }
    },
  }

  /**
   * The opt-out list for ad-platform conversions — ADR-0023. Anyone signed in
   * can add; listing and removing need an admin. Hashes only.
   */
  readonly conversionSuppressions = {
    list: async (signal?: AbortSignal): Promise<ConversionSuppression[]> => {
      const body = await this.#http.request<{ suppressions: ConversionSuppression[] }>(
        'GET',
        `${API}/conversions/suppressions`,
        undefined,
        signal,
      )
      return body.suppressions
    },

    /** Answers the entries that now cover what was given. Adding twice is fine. */
    add: async (input: ConversionSuppressionInput): Promise<ConversionSuppression[]> => {
      const body = await this.#http.request<{ suppressions: ConversionSuppression[] }>(
        'POST',
        `${API}/conversions/suppressions`,
        input,
      )
      return body.suppressions
    },

    /** Answers with the entries that remain. */
    delete: async (id: number): Promise<ConversionSuppression[]> => {
      const body = await this.#http.request<{ suppressions: ConversionSuppression[] }>(
        'DELETE',
        `${API}/conversions/suppressions/${id}`,
      )
      return body.suppressions
    },
  }

  /** Intake forms and the pages Philo serves for them — ADR-0032. */
  readonly forms = {
    get: async (id: number, signal?: AbortSignal): Promise<FormRecord> => {
      const body = await this.#http.request<{ form: FormRecord }>('GET', `${API}/forms/${id}`, undefined, signal)
      return body.form
    },

    /** Sets the page's questions, or with `null` stops serving the page. Admin-only. */
    setDefinition: async (id: number, definition: FormDefinition | null): Promise<FormRecord> => {
      const body = await this.#http.request<{ form: FormRecord }>('PATCH', `${API}/forms/${id}`, { definition })
      return body.form
    },
  }

  /**
   * Saved views on the lead list — ADR-0024: the caller's own and the shared
   * ones, shared first. Any user may save either.
   */
  readonly views = {
    list: async (signal?: AbortSignal): Promise<SavedView[]> => {
      const body = await this.#http.request<{ views: SavedView[] }>('GET', `${API}/views`, undefined, signal)
      return body.views
    },

    create: async (input: SavedViewInput): Promise<SavedView> => {
      const body = await this.#http.request<{ view: SavedView }>('POST', `${API}/views`, input)
      return body.view
    },

    /** Changes what is given. Only the user who saved a view moves it between personal and shared. */
    update: async (id: number, input: Omit<SavedViewInput, 'name'> & { name?: string | undefined }): Promise<SavedView> => {
      const body = await this.#http.request<{ view: SavedView }>('PATCH', `${API}/views/${id}`, input)
      return body.view
    },

    delete: async (id: number): Promise<void> => {
      await this.#http.request<void>('DELETE', `${API}/views/${id}`)
    },
  }

  /** Outbound change notifications — ADR-0010. `funnelId` null or left out: every funnel. */
  readonly webhooks = {
    list: async (signal?: AbortSignal): Promise<WebhookRecord[]> => {
      const body = await this.#http.request<{ webhooks: WebhookRecord[] }>('GET', `${API}/webhooks`, undefined, signal)
      return body.webhooks
    },

    /** The one call that ever sees the signing secret. */
    create: (webhook: NewWebhook): Promise<NewWebhookResult> => this.#http.request('POST', `${API}/webhooks`, webhook),

    /** Sets or removes the auth header; nothing else about a webhook changes. */
    update: async (id: number, patch: WebhookPatch): Promise<WebhookRecord> => {
      const body = await this.#http.request<{ webhook: WebhookRecord }>('PATCH', `${API}/webhooks/${id}`, patch)
      return body.webhook
    },

    delete: async (id: number): Promise<void> => {
      await this.#http.request('DELETE', `${API}/webhooks/${id}`)
    },

    /** Sends a `ping` now; a receiver that refused it is a result, not an error. */
    test: async (id: number): Promise<WebhookDelivery> => {
      const body = await this.#http.request<{ delivery: WebhookDelivery }>('POST', `${API}/webhooks/${id}/test`)
      return body.delivery
    },
  }

  /** What an agent subscribes to over MCP — ADR-0043. */
  readonly agentEvents = {
    /** Events after a cursor, oldest first. */
    read: (query: AgentEventQuery, signal?: AbortSignal): Promise<AgentEventPage> => {
      const params = new URLSearchParams({ name: query.name })
      if (query.arguments !== undefined) params.set('arguments', JSON.stringify(query.arguments))
      if (query.after !== undefined) params.set('after', String(query.after))
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      return this.#http.request('GET', `${API}/agent-events?${params.toString()}`, undefined, signal)
    },

    /** Has events posted to a URL, or renews that. A new URL is sent a challenge first. */
    subscribe: (subscription: NewAgentSubscription): Promise<AgentSubscriptionGrant> =>
      this.#http.request('POST', `${API}/agent-events/subscriptions`, subscription),

    /** Safe to repeat: one that is not there has ended already. */
    unsubscribe: async (target: AgentSubscriptionTarget): Promise<void> => {
      await this.#http.request('POST', `${API}/agent-events/subscriptions/end`, target)
    },

    /** An admin's answer covers everyone, a user's only their own. */
    subscriptions: async (signal?: AbortSignal): Promise<AgentSubscriptionRecord[]> => {
      const path = `${API}/agent-events/subscriptions`
      return (await this.#http.request<{ subscriptions: AgentSubscriptionRecord[] }>('GET', path, undefined, signal)).subscriptions
    },

    endSubscription: async (id: string): Promise<void> => {
      await this.#http.request('DELETE', `${API}/agent-events/subscriptions/${encodeURIComponent(id)}`)
    },
  }

  readonly events = {
    /**
     * Every change while the stream is open, optionally narrowed to one funnel.
     * Settles when the server ends the stream — every few minutes, so the
     * caller reconnects with a fresh token — and rejects on abort or a dropped
     * connection.
     */
    stream: async (onEvent: (event: ChangeEvent) => void, signal?: AbortSignal, funnelId?: number): Promise<void> => {
      const body = await this.#http.stream(`${API}/events${funnelParam(funnelId)}`, signal)
      for await (const event of serverSentEvents(body)) onEvent(JSON.parse(event.data) as ChangeEvent)
    },
  }

  /** Every lead mutation answers with the whole lead, so a caller never has to refetch. */
  async #lead(method: 'GET' | 'POST' | 'PATCH', suffix: string, body?: unknown, signal?: AbortSignal) {
    const answer = await this.#http.request<{ lead: LeadDetail }>(method, `${API}/leads${suffix}`, body, signal)
    return answer.lead
  }
}

interface ServerSentEvent {
  name: string
  data: string
}

/** The subset of the SSE format the server writes: `event`, `data`, and comments. */
async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll('\r\n', '\n')
      let end = buffer.indexOf('\n\n')
      while (end !== -1) {
        const event = parseEvent(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (event !== undefined) yield event
        end = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function parseEvent(block: string): ServerSentEvent | undefined {
  let name = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  return data.length === 0 ? undefined : { name, data: data.join('\n') }
}

export function createPhiloClient(options: PhiloClientOptions = {}): PhiloClient {
  return new PhiloClient(options)
}
