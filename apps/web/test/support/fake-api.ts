import { pkceChallenge, type Account, type AiSettings, type FormDefinition, type LeadBrief, type LeadChannel, type Person, type TelegramSettings, type GatewaySettings, type WebConfig, type LeadSequenceRun, type StageSequence, type SequenceStepInput, type Booking, type BookingLink, type BookingType, type TrackingSettings, type PortalSettings, type PortalLink, type ChatSettings, type BackupSettings, type SiteVisit, type Desk, type DeskEvent, type Chat, type ChatEvent, type ChatMessage, type SavedReply } from '@philo/sdk'
import { vi } from 'vitest'
import type {
  BulkAction,
  BulkPreview,
  HeldAttachment,
  ApiKeyRecord,
  ChangeEvent,
  ChecklistEntry,
  ChecklistItem,
  ChecklistResult,
  ChecklistStatus,
  ConversionConnection,
  ConversionSuppression,
  SavedView,
  ConversionOutcome,
  StageRule,
  EmailSettings,
  Language,
  EmailTemplate,
  LeadMessage,
  FieldDefinition,
  FieldOption,
  FieldType,
  FunnelRecord,
  FunnelReport,
  LeadDetail,
  LeadEventRecord,
  LiveNotification,
  StageRecord,
  WebhookDelivery,
  WebhookRecord,
} from '../../src/api.ts'
import { REFRESH_TOKEN_KEY, type User } from '../../src/auth.ts'
import { setAccessTokenSource } from '../../src/client.ts'

/**
 * An in-memory stand-in for the REST surface, close enough that a screen test
 * exercises the real request the browser would send and the real answer it
 * would get back. A mock per assertion would pass while the client sent the
 * wrong query string; this cannot.
 */
export interface FakeApi {
  /** What `GET /api/v1/auth/config` answers with; the issuer and client id stay the test ones. */
  signIn: { scope: string; resource: string[] }
  /** What `GET /api/v1/web/config` answers with: no host script unless a test sets one. */
  web: WebConfig
  user: User | undefined
  /** When set, `GET /api/v1/auth/session` refuses the token with this 403 code — ADR-0012. */
  sessionRefusal?: 'insufficient_scope' | 'account_disabled' | undefined
  /** The one access token the API accepts right now; undefined when signed out. */
  accessToken: string | undefined
  /** The refresh token the IdP would honour, rotated on every use as the real one is. */
  refreshToken: string | undefined
  /** Codes the authorize page handed out and not yet spent, with what the exchange must match. */
  authorizations: Map<string, { challenge: string; redirectUri: string; nonce: string }>
  /** Every token sent to the revocation endpoint. */
  revoked: string[]
  /**
   * Discovery's `end_session_endpoint`. The built-in IdP names none, so it is
   * unset unless a test stands in for an external provider that does.
   */
  endSessionEndpoint: string | undefined
  /** The last id_token the token endpoint handed out. */
  idToken: string | undefined
  /** Which funnel a stage is in is held beside it; the API's StageRecord does not carry it. */
  stages: FakeStage[]
  leads: LeadDetail[]
  /** `leadCount` and `spamCount` are derived on the way out, as the server derives it. */
  funnels: FunnelRecord[]
  /** Templates of every funnel but the default, whose are `emailTemplates`. */
  funnelTemplates: Record<number, EmailTemplate[]>
  /** Typed field definitions of every funnel — ADR-0014. */
  fields: FieldDefinition[]
  /** Screening checklist items of every funnel — ADR-0014. */
  checklistItems: ChecklistItem[]
  /** Stage-timer rules of every funnel — ADR-0014. */
  rules: StageRule[]
  /** Ad-platform connections of every funnel — ADR-0015. Credentials kept apart, as the server never lists them. */
  conversions: ConversionConnection[]
  /** The access token each connection holds, by connection id. */
  conversionSecrets: Record<number, string>
  googleAuthorizations: number
  /** What a Test reports. */
  conversionTestResult: ConversionOutcome
  /** Flip to make every authenticated call answer 401, as an expired session does. */
  expired: boolean
  /** Set to a pending promise to hold every answer until it resolves. */
  hold: Promise<unknown> | undefined
  /** Paths matching this answer as if the network dropped, for partial-failure tests. */
  offline: RegExp | undefined
  /**
   * Stored email settings, including the write-only password the server keeps
   * and never hands back — held here so a test can assert on what was actually
   * saved, which is the only place that distinction is visible.
   */
  emailSettings: StoredEmailSettings
  /** Set to make the test-send answer as a refusing SMTP server does. */
  testEmailFailure: string | undefined
  /** Every address a test-send was accepted for, in order. */
  testEmailsSent: string[]
  emailTemplates: EmailTemplate[]
  /** Every template test-send that went out, rendered as the server would have. */
  templateEmailsSent: { trigger: string; subject: string; body: string; text: string }[]
  /** Every stage email a move asked for — ADR-0019. */
  stageEmailsSent: { leadId: number; stageId: number; to: string }[]
  /** Rows in `lead_messages` — ADR-0019. Composed ones are stored as already sent. */
  messages: LeadMessage[]
  /** Rows in `held_attachments`: files kept with review-queue mail (5.5). */
  heldAttachments: (HeldAttachment & { messageId: number; data: Blob })[]
  /** Rows in `api_keys`, as the server would hold them — no secret among them. */
  apiKeys: ApiKeyRecord[]
  /**
   * Every secret this fake ever handed out, which the real server keeps of none
   * of — held here only so a test can assert the screen never shows one twice.
   */
  apiKeySecrets: string[]
  /** The VAPID public key this instance generated at its first boot. */
  vapidPublicKey: string
  /** Uploaded attachment bytes by id, as `lead_attachment_blobs` would hold them. */
  files: Map<number, Blob>
  /** Rows in `push_subscriptions`, as the server would hold them. */
  pushSubscriptions: { endpoint: string; p256dh: string; auth: string }[]
  /**
   * What `GET /api/v1/push/live` sends on connect. The stream then stays open
   * until the request is aborted, as the server's does between leads.
   */
  liveNotifications: LiveNotification[]
  /** Rows in `webhooks`, as the server lists them — no secret among them. */
  webhooks: WebhookRecord[]
  /** The ad-platform opt-out list — ADR-0023. Each added value is kept beside its stand-in hash, for asserting. */
  suppressions: Array<ConversionSuppression & { source: string }>
  /** Saved views — ADR-0024, as the signed-in user sees them. */
  views: SavedView[]
  /** Each form's page definition, by form id — ADR-0032. Absent means none. */
  formDefinitions: Record<number, FormDefinition | null>
  /** The model endpoint — ADR-0033. `aiApiKey` is what was stored; the API never returns it. */
  aiSettings: Omit<AiSettings, 'apiKeySet'>
  /** The deployment locked AI off: `PHILO_AI=off`. */
  aiLocked: boolean
  /** The chat channels `GET /leads/{id}/channels` answers — ADR-0034. */
  leadChannels: LeadChannel[]
  telegram: TelegramSettings
  gateway: GatewaySettings
  /** Stage sequences by stage id, and each lead's run — ADR-0035. */
  sequences: Record<number, StageSequence>
  leadRuns: Record<number, LeadSequenceRun>
  /** Meeting types, and each lead's bookings and own links — ADR-0036. */
  bookingTypes: BookingType[]
  leadBookings: Record<number, Booking[]>
  leadBookingLinks: Record<number, BookingLink[]>
  /** Website activity — ADR-0037. */
  tracking: TrackingSettings
  /** The lead portal and each lead's live link — ADR-0041. */
  portal: PortalSettings
  portalLinks: Record<number, PortalLink>
  chat: ChatSettings
  /** Scheduled backups — ADR-0039. `POST .../run` adds one to `held`. */
  backups: BackupSettings
  /** The desk — ADR-0038. */
  desk: Desk
  deskStreams: ((event: DeskEvent) => void)[]
  chats: Record<number, { chat: Chat; messages: ChatMessage[] }>
  chatStreams: Record<number, ((event: ChatEvent) => void)[]>
  /** Every reply sent to a chat, in order. */
  chatReplies: { chatId: number; text: string }[]
  closedChats: number[]
  savedReplies: SavedReply[]
  leadVisits: Record<number, SiteVisit[]>
  aiApiKey: string
  /** Stored briefs by lead id, and what the next `POST .../brief` writes. */
  aiBriefs: Record<number, LeadBrief>
  aiBriefAnswer: { status: number; body: unknown }
  /** Set to make `POST .../reply` refuse; unset drafts a reply. */
  aiReplyAnswer?: { status: number; body: unknown } | undefined
  /** What `POST .../fields` answers. */
  aiFieldsAnswer: { status: number; body: unknown }
  /** What `POST /ai/leads/{id}/next-step` answers. */
  aiNextStepAnswer: { status: number; body: unknown }
  /** What `POST /ai/search` answers. */
  aiSearchAnswer: { status: number; body: unknown }
  /** What `POST /settings/ai/test` answers. */
  aiTestAnswer: { status: number; body: unknown }
  /** Change a report the fake builds from its own leads, per request — ADR-0031. */
  reportPatch: ((report: FunnelReport, query: URLSearchParams) => FunnelReport) | undefined
  /** What a test delivery reports, for every webhook. */
  webhookTestResult: WebhookDelivery
  /** Open `GET /api/v1/events` streams, each with the funnel it asked for. */
  changeStreams: { funnelId: number | undefined; send: (event: ChangeEvent) => void; end: () => void }[]
  /** Rows in `users`, as `GET /api/v1/users` lists them — ADR-0012. The signed-in user is one of them. */
  people: Person[]
  /** False with an external IdP: no invites, no reset links, no password or email here. */
  builtInIdp: boolean
  /** True when an external IdP's scopes decide roles. */
  rolesManagedByIdp: boolean
  /** The signed-in user's password, which the account routes check. */
  password: string
  /** Two-step sign-in — ADR-0039. The fake accepts code `123456` and recovery code `aaaaa-bbbbb`. */
  secondFactor: { totp: boolean; recoveryCodesLeft: number; required: boolean; pending: boolean }
  passkeys: { id: number; name: string; createdAt: string; lastUsedAt: string | null }[]
  secondFactorIds: number[]
  /** Every invite or reset link the fake handed out — the server keeps only their hashes. */
  links: string[]
  /** The instance's time zone — ADR-0017. */
  timezone: string
  /** The local hour the daily digest goes out. */
  digestHour: number
  /** The signed-in user's own digest switch. */
  followUpDigest: boolean
  language: Language | null
  /** Every request the app made, in order. */
  calls: {
    method: string
    path: string
    query: URLSearchParams
    body: unknown
    contentType: string | undefined
    authorization: string | undefined
  }[]
}

export const TEST_USER: User = { id: 7, email: 'owner@example.com', name: 'Owner', role: 'admin' }

/** The signed-in admin and three colleagues, one in each other state. */
export const TEST_PEOPLE: Person[] = [
  { id: 7, name: 'Owner', email: 'owner@example.com', role: 'admin', status: 'active' },
  { id: 8, name: 'Sam Rivera', email: 'sam@example.com', role: 'user', status: 'active' },
  { id: 9, name: null, email: 'new@example.com', role: 'user', status: 'invited' },
  { id: 10, name: 'Former Colleague', email: 'former@example.com', role: 'admin', status: 'disabled' },
]

export const TEST_PASSWORD = 'correct horse battery'

/** What the server stores. `smtpPasswordSet` is derived on the way out, never held. */
export type StoredEmailSettings = Omit<EmailSettings, 'smtpPasswordSet' | 'receiving'> & { smtpPassword: string }

export const TEST_EMAIL_SETTINGS: StoredEmailSettings = {
  smtpHost: 'smtp.example.com',
  smtpPort: 587,
  smtpSecure: false,
  smtpUsername: 'apikey',
  smtpPassword: 'stored-secret',
  fromName: 'Example Co',
  fromAddress: 'no-reply@example.com',
  replyTo: 'hello@example.com',
  replyDomain: '',
  businessName: 'Example Co',
  leadLanguage: 'en',
}

export const TEST_EMAIL_TEMPLATES: EmailTemplate[] = [
  {
    trigger: 'new_lead_notify',
    subject: 'New lead: {{lead.name}}',
    body: '<p>A new lead just came in.</p>\n<p><a href="{{lead_url}}">Open the lead</a></p>',
    textBody: null,
    enabled: true,
    updatedAt: '2026-07-01T12:00:00.000Z',
  },
  {
    trigger: 'new_lead_ack',
    subject: 'Thanks for getting in touch',
    body: '<p>Hi {{lead.name}},</p>\n<p>&mdash; {{business.name}}</p>',
    textBody: null,
    enabled: true,
    updatedAt: '2026-07-01T12:00:00.000Z',
  },
]

/** Where the address of whoever is signed in ends up — the server picks it, not the screen. */
const TEMPLATE_TEST_RECIPIENT = TEST_USER.email

/** What the server's sample lead renders to. Matches SAMPLE_LEAD in email/templates.ts. */
const SAMPLE_CONTEXT: Record<string, string> = {
  'lead.name': 'Sample Applicant',
  'lead.email': 'applicant@example.com',
  'lead.phone': '555-0100',
  'lead.source': 'Careers page',
  'business.name': 'Example Co',
  lead_url: 'http://localhost:3000/leads/1',
}

/**
 * Enough of Handlebars to exercise the client contract: variables substitute,
 * and a block left open fails the way the real engine's parse error does.
 * Pulling the engine itself into the web bundle's tests would buy nothing —
 * what these tests check is which request the screen sends and what it does
 * with the answer.
 */
/** The fake's text made from HTML: tags dropped, link targets kept — the server's is email/text.ts. */
function fakeText(html: string): string {
  const linked = html.replace(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g, '$2 ($1)')
  // A scan, not a regex strip, so no bracket a nested tag leaves can survive.
  let text = ''
  let inTag = false
  for (const char of linked) {
    if (char === '<') inTag = true
    else if (char === '>') inTag = false
    else if (!inTag) text += char
  }
  return text.replace(/&mdash;/g, '\u2014').trim()
}

function renderFake(source: string): string | undefined {
  const opened = (source.match(/\{\{#[\w.]+/g) ?? []).length
  const closed = (source.match(/\{\{\/[\w.]+/g) ?? []).length
  if (opened !== closed) return undefined
  return source.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) => SAMPLE_CONTEXT[key] ?? '')
}

/** Matches the server's deliberately loose check — see email/settings.ts. */
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** A stage, and the funnel it belongs to — the default one when left out. */
export type FakeStage = StageRecord & { funnelId?: number }

export const TEST_FUNNELS: FunnelRecord[] = [
  {
    id: 1,
    name: 'Default',
    isDefault: true,
    fromName: '',
    fromAddress: '',
    replyTo: '',
    notifyRecipients: [],
    approval: 'off',
    leadCount: 0,
    spamCount: 0,
    forms: [{ id: 1, name: 'Default', formKey: 'form-one', intakeUrl: 'http://localhost:3000/api/intake/form-one', hasPage: false, pageUrl: null }],
    createdAt: '2026-07-01T12:00:00.000Z',
  },
]

export const TEST_STAGES: FakeStage[] = [
  { id: 1, name: 'New', position: 0, isTerminal: false, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 2 },
  { id: 2, name: 'Contacted', position: 1, isTerminal: false, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0 },
  { id: 3, name: 'Closed', position: 2, isTerminal: true, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0 },
]

let nextEventId = 1000

export function makeLead(overrides: Partial<LeadDetail> & { id: number }): LeadDetail {
  return {
    name: `Lead ${overrides.id}`,
    email: `lead${overrides.id}@example.com`,
    phone: null,
    source: 'Driver application',
    formId: 1,
    funnelId: 1,
    stageId: 1,
    stageName: 'New',
    isSpam: false,
    fields: {},
    details: {},
    fieldValues: {},
    fieldIssues: [],
    attribution: {},
    checklist: {},
    checklistStatus: 'none',
    attachments: [],
    stageEnteredAt: '2026-07-01T12:00:00.000Z',
    lastContactAt: null,
    lastReplyAt: null,
    nextStep: null,
    createdAt: '2026-07-01T12:00:00.000Z',
    updatedAt: '2026-07-01T12:00:00.000Z',
    events: [
      {
        id: overrides.id * 10,
        type: 'created',
        payload: { via: 'intake', form: 'Driver application' },
        actor: 'form:sekrit-form-key',
        createdAt: '2026-07-01T12:00:00.000Z',
      },
    ],
    ...overrides,
  }
}

/**
 * The body is snapshotted, never aliased. Handing back a live reference into
 * `api.leads` would make a screen appear to update on any re-render even if the
 * client threw the response away — which is exactly what the mutation tests are
 * here to catch.
 */
function jsonResponse(status: number, body: unknown): Response {
  const snapshot = structuredClone(body)
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => snapshot } as Response
}

function searchable(lead: LeadDetail): string {
  return [lead.name, lead.email, lead.phone, ...Object.values(lead.fields).map(String)]
    .filter((part) => part !== null)
    .join(' ')
    .toLowerCase()
}

function pushEvent(lead: LeadDetail, event: Omit<LeadEventRecord, 'id' | 'createdAt'>) {
  nextEventId += 1
  lead.events.push({ ...event, id: nextEventId, createdAt: new Date().toISOString() })
}

/** Exact and ignoring case, as the server matches attribution — ADR-0018. */
function matchesUtm(value: string | undefined, wanted: string | null): boolean {
  return wanted === null || value?.toLowerCase() === wanted.toLowerCase()
}

function listLeads(api: FakeApi, query: URLSearchParams) {
  const isSpam = query.get('spam') === 'true'
  const stage = query.get('stage')
  const funnel = query.get('funnel')
  const search = query.get('search')?.toLowerCase() ?? ''
  const limit = Number(query.get('limit') ?? '50')
  const offset = Number(query.get('offset') ?? '0')
  const nextStep = query.get('nextStep')
  const noContactOver = query.get('noContactOver')
  const cutoff = noContactOver === null ? undefined : Date.now() - Number(noContactOver) * 3_600_000
  const noReplyOver = query.get('noReplyOver')
  const replyCutoff = noReplyOver === null ? undefined : Date.now() - Number(noReplyOver) * 3_600_000

  const matched = api.leads.filter(
    (lead) =>
      lead.isSpam === isSpam &&
      (stage === null || lead.stageId === Number(stage)) &&
      (funnel === null || lead.funnelId === Number(funnel)) &&
      (search === '' || searchable(lead).includes(search)) &&
      (cutoff === undefined || lead.lastContactAt === null || Date.parse(lead.lastContactAt) <= cutoff) &&
      (replyCutoff === undefined || lead.lastReplyAt === null || Date.parse(lead.lastReplyAt) <= replyCutoff) &&
      (nextStep === null ||
        (nextStep === 'none' && lead.nextStep === null) ||
        (nextStep === 'set' && lead.nextStep !== null) ||
        (nextStep === 'due' && lead.nextStep?.due === true) ||
        (nextStep === 'overdue' && lead.nextStep?.overdue === true)) &&
      matchesUtm(lead.attribution.utmSource, query.get('utmSource')) &&
      matchesUtm(lead.attribution.utmMedium, query.get('utmMedium')) &&
      matchesUtm(lead.attribution.utmCampaign, query.get('utmCampaign')),
  )
  return {
    leads: matched.slice(offset, offset + limit),
    total: matched.length,
    limit,
    offset,
  }
}

/** A next step as the server reads it back, against UTC's clock — ADR-0017. */
export function fakeNextStep(at: string, note: string | null = null) {
  const now = new Date().toISOString()
  const today = now.slice(0, 10)
  const overdue = at.length === 10 ? at < today : at < now.slice(0, 16)
  return { at, note, overdue, due: overdue || at.slice(0, 10) === today }
}

/** Applies a `nextStep` write and records it, as the server's one transaction does. */
function applyNextStep(lead: LeadDetail, raw: unknown) {
  if (raw === undefined) return
  const write = raw as { at: string; note?: string | null } | null
  const next = write === null ? null : fakeNextStep(write.at, write.note ?? null)
  if (next?.at === lead.nextStep?.at && next?.note === lead.nextStep?.note) return
  pushEvent(lead, {
    type: 'next_step_changed',
    payload: { from: lead.nextStep?.at ?? null, to: next?.at ?? null },
    actor: `user:${TEST_USER.id}`,
  })
  lead.nextStep = next
}

function defaultFunnel(api: FakeApi): number {
  return api.funnels.reduce((lowest, funnel) => Math.min(lowest, funnel.id), Number.POSITIVE_INFINITY)
}

function funnelOfStage(stage: FakeStage): number {
  return stage.funnelId ?? 1
}

/** `?funnel=`, or the default; undefined when it names no funnel. */
function scopedFunnel(api: FakeApi, query: URLSearchParams): number | undefined {
  const raw = query.get('funnel')
  if (raw === null) return defaultFunnel(api)
  const id = Number(raw)
  return api.funnels.some((funnel) => funnel.id === id) ? id : undefined
}

/**
 * Counts derived from the leads on hand rather than stored, spam included —
 * that is what the server counts, and it is what makes `leadCount === 0` mean
 * "deletable" here too.
 */
function stagesWithCounts(api: FakeApi, funnelId: number): StageRecord[] {
  return api.stages
    .filter((stage) => funnelOfStage(stage) === funnelId)
    .map(({ funnelId: _funnel, ...stage }) => ({
      ...stage,
      leadCount: api.leads.filter((lead) => lead.stageId === stage.id).length,
    }))
    .toSorted((a, b) => a.position - b.position || a.id - b.id)
}

/** `undefined` when the path is not the funnel's, so `handle` can carry on. */
function handleStages(
  api: FakeApi,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
): Response | undefined {
  const payload = (body ?? {}) as Record<string, unknown>
  const name = typeof payload['name'] === 'string' ? payload['name'].trim() : undefined
  const collection = path === '/api/v1/stages' || path === '/api/v1/stages/reorder'
  const funnelId = scopedFunnel(api, query)
  if (collection && funnelId === undefined) return jsonResponse(404, { error: 'funnel_not_found' })

  if (method === 'GET' && path === '/api/v1/stages') {
    return jsonResponse(200, { stages: stagesWithCounts(api, funnelId!) })
  }
  if (method === 'POST' && path === '/api/v1/stages') {
    if (name === undefined || name === '') return jsonResponse(400, { error: 'invalid_name' })
    const id = api.stages.reduce((next, stage) => Math.max(next, stage.id + 1), 1)
    const position = api.stages.reduce((next, stage) => Math.max(next, stage.position + 1), 0)
    api.stages.push({ id, name, position, isTerminal: payload['isTerminal'] === true, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0, funnelId: funnelId! })
    return jsonResponse(201, { stage: stagesWithCounts(api, funnelId!).find((stage) => stage.id === id) })
  }
  if (method === 'POST' && path === '/api/v1/stages/reorder') {
    const stageIds = payload['stageIds']
    const own = api.stages.filter((stage) => funnelOfStage(stage) === funnelId)
    // The server refuses a partial order; so does this, or the client could get
    // away with sending one.
    if (!Array.isArray(stageIds) || stageIds.length !== own.length) {
      return jsonResponse(400, { error: 'invalid_order' })
    }
    for (const [position, id] of stageIds.entries()) {
      const stage = own.find((row) => row.id === id)
      if (stage === undefined) return jsonResponse(400, { error: 'invalid_order' })
      stage.position = position
    }
    return jsonResponse(200, { stages: stagesWithCounts(api, funnelId!) })
  }

  const match = /^\/api\/v1\/stages\/(\d+)$/.exec(path)
  if (match === null) return undefined
  const stage = api.stages.find((row) => row.id === Number(match[1]))
  if (stage === undefined) return jsonResponse(404, { error: 'not_found' })
  const own = funnelOfStage(stage)

  if (method === 'PATCH') {
    if (payload['name'] !== undefined) {
      if (name === undefined || name === '') return jsonResponse(400, { error: 'invalid_name' })
      stage.name = name
      // The denormalised name every lead carries moves with it, as it does in
      // the server's join.
      for (const lead of api.leads) if (lead.stageId === stage.id) lead.stageName = name
    }
    if (typeof payload['isTerminal'] === 'boolean') stage.isTerminal = payload['isTerminal']
    if (payload['askFieldId'] === null || typeof payload['askFieldId'] === 'number') stage.askFieldId = payload['askFieldId']
    if (typeof payload['portalRequests'] === 'object' && payload['portalRequests'] !== null) {
      stage.portalRequests = payload['portalRequests'] as typeof stage.portalRequests
    }
    return jsonResponse(200, { stage: stagesWithCounts(api, own).find((row) => row.id === stage.id) })
  }
  if (method === 'DELETE') {
    if (api.stages.filter((row) => funnelOfStage(row) === own).length <= 1) {
      return jsonResponse(409, { error: 'last_stage' })
    }
    if (api.leads.some((lead) => lead.stageId === stage.id)) {
      return jsonResponse(409, { error: 'stage_not_empty' })
    }
    api.stages = api.stages.filter((row) => row.id !== stage.id)
    return jsonResponse(200, { stages: stagesWithCounts(api, own) })
  }
  return undefined
}

function funnelsWithCounts(api: FakeApi): FunnelRecord[] {
  const defaultId = defaultFunnel(api)
  return api.funnels
    .map((funnel) => ({
      ...funnel,
      isDefault: funnel.id === defaultId,
      leadCount: api.leads.filter((lead) => lead.funnelId === funnel.id).length,
      spamCount: api.leads.filter((lead) => lead.funnelId === funnel.id && lead.isSpam).length,
    }))
    .toSorted((a, b) => a.id - b.id)
}

/** The overall result, derived from the funnel's current items as the server derives it. */
function checklistStatusOf(api: FakeApi, lead: { funnelId: number; checklist: Record<string, ChecklistEntry> }): ChecklistStatus {
  const items = api.checklistItems.filter((item) => item.funnelId === lead.funnelId)
  if (items.length === 0) return 'none'
  const results = items.map((item) => lead.checklist[item.key]?.result)
  if (results.includes('flag')) return 'flag'
  return results.every((result) => result === 'pass') ? 'pass' : 'pending'
}

const REPORT_TODAY = '2026-12-21'

function shiftReportDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/**
 * A funnel report — ADR-0031 — built from the leads on hand: every lead counts,
 * each stage "reached" by the leads in it now. Enough for the screen; the
 * server's own tests own the arithmetic.
 */
/** Forms and their pages — ADR-0032; the fake checks only that a lead could be filed. */
/** The AI settings — ADR-0033. Admin only, the key write-only. */
function handleAi(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  if (path === '/api/v1/ai' && method === 'GET') return jsonResponse(200, { enabled: !api.aiLocked && api.aiSettings.enabled, locked: api.aiLocked })
  if (path === '/api/v1/ai/search' && method === 'POST') return jsonResponse(api.aiSearchAnswer.status, api.aiSearchAnswer.body)
  if (/^\/api\/v1\/ai\/leads\/\d+\/next-step$/.test(path) && method === 'POST') {
    return jsonResponse(api.aiNextStepAnswer.status, api.aiNextStepAnswer.body)
  }
  if (/^\/api\/v1\/ai\/leads\/\d+\/fields$/.test(path) && method === 'POST') {
    return jsonResponse(api.aiFieldsAnswer.status, api.aiFieldsAnswer.body)
  }
  const reply = /^\/api\/v1\/ai\/leads\/(\d+)\/reply$/.exec(path)
  if (reply !== null && method === 'POST') {
    if (api.aiReplyAnswer !== undefined) return jsonResponse(api.aiReplyAnswer.status, api.aiReplyAnswer.body)
    const owner = api.leads.find((lead) => lead.id === Number(reply[1]))
    if (owner === undefined) return jsonResponse(404, { error: 'not_found' })
    const at = new Date().toISOString()
    const instruction = (body as { instruction?: string } | undefined)?.instruction
    const message: LeadMessage = {
      id: api.messages.length + 1,
      leadId: owner.id,
      direction: 'out',
      status: 'draft',
      kind: 'composed',
      channel: 'email',
      from: 'hiring@example.com',
      to: owner.email ?? '',
      subject: 'Next steps',
      bodyText: instruction === undefined ? 'Hi, thanks for applying.' : `Hi, ${instruction}`,
      bodyHtml: null,
      attempts: 0,
      lastError: null,
      auto: false,
      flags: [],
      actor: `ai:${TEST_USER.id}`,
      approvedBy: null,
      approvedAt: null,
      draftHash: 'h1',
      createdAt: at,
      sentAt: null,
    }
    api.messages.push(message)
    return jsonResponse(201, { message })
  }
  const brief = /^\/api\/v1\/ai\/leads\/(\d+)\/brief$/.exec(path)
  if (brief !== null) {
    const id = Number(brief[1])
    if (method === 'GET') return jsonResponse(200, { brief: api.aiBriefs[id] ?? null })
    if (method === 'POST') {
      if (api.aiBriefAnswer.status === 200) api.aiBriefs[id] = (api.aiBriefAnswer.body as { brief: LeadBrief }).brief
      return jsonResponse(api.aiBriefAnswer.status, api.aiBriefAnswer.body)
    }
  }
  if (!path.startsWith('/api/v1/settings/ai')) return undefined
  if (api.user?.role !== 'admin') return jsonResponse(403, { error: 'admin_required' })
  if (api.aiLocked) return jsonResponse(409, { error: 'ai_locked' })
  const view = () => ({ settings: { ...api.aiSettings, apiKeySet: api.aiApiKey !== '' } })
  if (path === '/api/v1/settings/ai' && method === 'GET') return jsonResponse(200, view())
  if (path === '/api/v1/settings/ai' && method === 'PATCH') {
    const patch = (body ?? {}) as Record<string, unknown>
    const next = { ...api.aiSettings }
    if (typeof patch['baseUrl'] === 'string') {
      const url = patch['baseUrl'].trim().replace(/\/+$/, '')
      if (url !== '' && !/^https?:\/\//.test(url)) return jsonResponse(400, { error: 'invalid_base_url' })
      if (url !== next.baseUrl) api.aiApiKey = ''
      next.baseUrl = url
    }
    if (typeof patch['model'] === 'string') next.model = patch['model'].trim()
    if (typeof patch['enabled'] === 'boolean') next.enabled = patch['enabled']
    if (typeof patch['dailyLimit'] === 'number') next.dailyLimit = patch['dailyLimit']
    if (next.enabled && (next.baseUrl === '' || next.model === '')) return jsonResponse(400, { error: 'not_configured' })
    if (typeof patch['apiKey'] === 'string') api.aiApiKey = patch['apiKey']
    api.aiSettings = next
    return jsonResponse(200, view())
  }
  if (path === '/api/v1/settings/ai/test' && method === 'POST') return jsonResponse(api.aiTestAnswer.status, api.aiTestAnswer.body)
  return undefined
}

function handleForms(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const match = /^\/api\/v1\/forms\/(\d+)$/.exec(path)
  if (match === null) return undefined
  const id = Number(match[1])
  const funnel = api.funnels.find((candidate) => candidate.forms.some((form) => form.id === id))
  const form = funnel?.forms.find((candidate) => candidate.id === id)
  if (funnel === undefined || form === undefined) return jsonResponse(404, { error: 'not_found' })
  const record = () => {
    const definition = api.formDefinitions[id] ?? null
    return {
      id,
      name: form.name,
      formKey: form.formKey,
      funnelId: funnel.id,
      intakeUrl: form.intakeUrl,
      pageUrl: definition === null ? null : `http://localhost:3000/f/${form.formKey}`,
      definition,
    }
  }
  if (method === 'GET') return jsonResponse(200, { form: record() })
  if (method !== 'PATCH') return undefined
  if (api.user?.role !== 'admin') return jsonResponse(403, { error: 'forbidden' })
  const definition = (body as { definition?: FormDefinition | null } | undefined)?.definition
  if (definition === undefined) return jsonResponse(400, { error: 'invalid_request' })
  if (definition !== null) {
    const reach = definition.questions.filter(
      (question) => question.kind === 'contact' && (question.contact === 'email' || question.contact === 'phone'),
    )
    if (reach.length === 0) return jsonResponse(422, { error: 'invalid_definition', key: 'questions' })
    if (definition.title.trim() === '') return jsonResponse(422, { error: 'invalid_definition', key: 'title' })
  }
  api.formDefinitions[id] = definition
  form.hasPage = definition !== null
  form.pageUrl = record().pageUrl
  return jsonResponse(200, { form: record() })
}

/** The server's phone key — leads/phone-key.ts. */
function phoneDigits(phone: string | null): string | null {
  const all = (phone ?? '').replace(/\D/g, '')
  return all.length < 7 ? null : all.slice(-10)
}

/**
 * CSV import and export — DESIGN.md. Export writes one row per listed lead;
 * import counts each non-empty line after the header as a row, and a row with
 * neither an `@` nor a digit is refused, so a test can make a file fail.
 */
async function handleCsv(
  api: FakeApi,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
): Promise<Response | undefined> {
  if (method === 'GET' && path === '/api/v1/leads/export') {
    const { leads } = listLeads(api, query)
    const lines = ['id,name,email', ...leads.map((lead) => `${lead.id},${lead.name ?? ''},${lead.email ?? ''}`)]
    return new Response(lines.join('\r\n') + '\r\n', { status: 200, headers: { 'content-type': 'text/csv' } })
  }
  const match = /^\/api\/v1\/funnels\/(\d+)\/import$/.exec(path)
  if (method !== 'POST' || match === null) return undefined
  if (api.user?.role !== 'admin') return jsonResponse(403, { error: 'forbidden' })
  const text = body instanceof Blob ? await body.text() : typeof body === 'string' ? body : ''
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length < 2) return jsonResponse(400, { error: 'empty_csv' })
  const rows = lines.slice(1)
  const errors = rows.flatMap((line, index) =>
    /[@\d]/.test(line) ? [] : [{ row: index + 2, error: 'email_or_phone_required' }],
  )
  const dryRun = query.get('dryRun') === 'true'
  const created = dryRun || errors.length > 0 ? 0 : rows.length
  const result = {
    dryRun,
    rows: rows.length,
    created,
    errors,
    mappedColumns: lines[0]!.split(','),
    ignoredColumns: lines[0]!.split(',').filter((column) => column === 'id'),
  }
  if (errors.length > 0) return jsonResponse(422, { error: 'invalid_rows', import: result })
  return jsonResponse(created > 0 ? 201 : 200, { import: result })
}

function handleReport(api: FakeApi, method: string, path: string, query: URLSearchParams): Response | undefined {
  const match = /^\/api\/v1\/funnels\/(\d+)\/report$/.exec(path)
  if (match === null || method !== 'GET') return undefined
  const funnelId = Number(match[1])
  if (!api.funnels.some((funnel) => funnel.id === funnelId)) return jsonResponse(404, { error: 'not_found' })
  const stages = stagesWithCounts(api, funnelId)
  const rawTarget = query.get('target')
  const target = rawTarget === null ? undefined : stages.find((stage) => stage.id === Number(rawTarget))
  if (rawTarget !== null && target === undefined) return jsonResponse(400, { error: 'invalid_target' })
  const to = query.get('to') ?? REPORT_TODAY
  const from = query.get('from') ?? shiftReportDay(to, -89)
  const leads = api.leads.filter((lead) => !lead.isSpam && stages.some((stage) => stage.id === lead.stageId))
  const by = (query.get('by') ?? 'form') as FunnelReport['breakdown']['by']
  const report: FunnelReport = {
    funnelId,
    from,
    to,
    timezone: api.timezone,
    generatedAt: `${REPORT_TODAY}T12:00:00.000Z`,
    leads: leads.length,
    weeks: [{ start: shiftReportDay(to, -6), leads: leads.length, partial: true }],
    stages: stages.map((stage) => ({
      id: stage.id,
      name: stage.name,
      isTerminal: stage.isTerminal,
      reached: stage.leadCount,
      reachedShare: leads.length === 0 ? 0 : stage.leadCount / leads.length,
      current: stage.leadCount,
      timeInStage: { finished: 0, medianSeconds: null, p90Seconds: null, open: 0, openMedianSeconds: null },
    })),
    moves: { person: 0, rule: 0, agent: 0, system: 0 },
    breakdown: {
      by,
      model: (query.get('model') ?? 'lead') as FunnelReport['breakdown']['model'],
      target: target === undefined ? null : { id: target.id, name: target.name },
      groups:
        leads.length === 0
          ? []
          : [
              {
                value: 'no form',
                leads: leads.length,
                reachedTarget: target === undefined ? null : target.leadCount,
                share: target === undefined ? null : target.leadCount / leads.length,
              },
            ],
    },
    closeReasons: [],
  }
  return jsonResponse(200, { report: api.reportPatch === undefined ? report : api.reportPatch(report, query) })
}

/** A funnel's screening checklist, with the server's key refusals — ADR-0014. */
function handleChecklist(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const match = /^\/api\/v1\/funnels\/(\d+)\/checklist(?:\/(reorder|\d+))?$/.exec(path)
  if (match === null) return undefined
  const funnelId = Number(match[1])
  if (!api.funnels.some((funnel) => funnel.id === funnelId)) return jsonResponse(404, { error: 'funnel_not_found' })
  const payload = (body ?? {}) as Record<string, unknown>
  const ofFunnel = () =>
    api.checklistItems.filter((item) => item.funnelId === funnelId).toSorted((a, b) => a.position - b.position)

  if (match[2] === undefined) {
    if (method === 'GET') return jsonResponse(200, { items: ofFunnel() })
    if (method !== 'POST') return undefined
    const key = payload['key']
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(key)) return jsonResponse(400, { error: 'invalid_key' })
    if (ofFunnel().some((item) => item.key === key)) return jsonResponse(409, { error: 'key_taken' })
    const question = typeof payload['question'] === 'string' ? payload['question'].trim() : ''
    if (question === '') return jsonResponse(400, { error: 'invalid_question' })
    const item: ChecklistItem = {
      id: api.checklistItems.reduce((next, row) => Math.max(next, row.id + 1), 1),
      funnelId,
      key,
      question,
      position: ofFunnel().length,
      createdAt: new Date().toISOString(),
    }
    api.checklistItems.push(item)
    return jsonResponse(201, { item })
  }
  if (match[2] === 'reorder' && method === 'POST') {
    for (const [position, id] of (payload['itemIds'] as number[]).entries()) {
      const item = api.checklistItems.find((row) => row.id === id)
      if (item !== undefined) item.position = position
    }
    return jsonResponse(200, { items: ofFunnel() })
  }
  const item = ofFunnel().find((row) => row.id === Number(match[2]))
  if (item === undefined) return jsonResponse(404, { error: 'item_not_found' })
  if (method === 'PATCH') {
    if (typeof payload['question'] === 'string') item.question = payload['question'].trim()
    return jsonResponse(200, { item })
  }
  if (method === 'DELETE') {
    api.checklistItems = api.checklistItems.filter((row) => row.id !== item.id)
    return jsonResponse(200, { items: ofFunnel() })
  }
  return undefined
}

/** Who a rule would move now, as the server's preview counts them. */
function ruleDue(api: FakeApi, rule: Pick<StageRule, 'fromStageId' | 'condition' | 'hours'>) {
  const cutoff = Date.now() - (rule.hours ?? 0) * 3_600_000
  return api.leads
    .filter(
      (lead) =>
        lead.stageId === rule.fromStageId &&
        !lead.isSpam &&
        Date.parse(lead.stageEnteredAt) <= cutoff &&
        (rule.condition === 'time_in_stage' || lead.lastContactAt === null || Date.parse(lead.lastContactAt) <= cutoff),
    )
    .toSorted((a, b) => Date.parse(a.stageEnteredAt) - Date.parse(b.stageEnteredAt))
}

/** A funnel's stage-timer rules: created off, enabled against a preview's count — ADR-0014. */
function handleRules(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const match = /^\/api\/v1\/funnels\/(\d+)\/rules(?:\/(\d+))?(\/preview|\/enable)?$/.exec(path)
  if (match === null) return undefined
  const funnelId = Number(match[1])
  if (!api.funnels.some((funnel) => funnel.id === funnelId)) return jsonResponse(404, { error: 'funnel_not_found' })
  const payload = (body ?? {}) as Record<string, unknown>
  const ofFunnel = () => api.rules.filter((rule) => rule.funnelId === funnelId).toSorted((a, b) => a.id - b.id)

  if (match[2] === undefined) {
    if (method === 'GET') return jsonResponse(200, { rules: ofFunnel() })
    if (method !== 'POST') return undefined
    if (payload['fromStageId'] === payload['toStageId']) return jsonResponse(400, { error: 'invalid_stage' })
    const rule: StageRule = {
      id: api.rules.reduce((next, row) => Math.max(next, row.id + 1), 1),
      funnelId,
      fromStageId: payload['fromStageId'] as number,
      toStageId: payload['toStageId'] as number,
      condition: (payload['condition'] ?? null) as StageRule['condition'],
      hours: (payload['hours'] ?? null) as number | null,
      answers: (payload['answers'] ?? []) as StageRule['answers'],
      visitPath: (payload['visitPath'] ?? null) as string | null,
      enabled: false,
      createdAt: new Date().toISOString(),
      actor: `user:${api.user?.id ?? 0}`,
    }
    api.rules.push(rule)
    return jsonResponse(201, { rule })
  }
  const rule = ofFunnel().find((row) => row.id === Number(match[2]))
  if (rule === undefined) return jsonResponse(404, { error: 'rule_not_found' })
  if (match[3] === '/preview' && method === 'POST') {
    const due = ruleDue(api, { ...rule, ...(payload as Partial<StageRule>) })
    return jsonResponse(200, {
      total: due.length,
      leads: due.slice(0, 200).map((lead) => ({ id: lead.id, name: lead.name, stageEnteredAt: lead.stageEnteredAt, lastContactAt: lead.lastContactAt })),
    })
  }
  if (match[3] === '/enable' && method === 'POST') {
    const count = ruleDue(api, rule).length
    if (typeof payload['expectedCount'] !== 'number') return jsonResponse(400, { error: 'expected_count_required' })
    if (count > payload['expectedCount']) return jsonResponse(409, { error: 'preview_changed', count })
    rule.enabled = true
    return jsonResponse(200, { rule })
  }
  if (match[3] !== undefined) return undefined
  if (method === 'PATCH') {
    if (payload['enabled'] === false) rule.enabled = false
    return jsonResponse(200, { rule })
  }
  if (method === 'DELETE') {
    api.rules = api.rules.filter((row) => row.id !== rule.id)
    return jsonResponse(200, { rules: ofFunnel() })
  }
  return undefined
}

/** A funnel's ad-platform connections — ADR-0015: created off, credentials never listed. */
function handleConversions(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const match = /^\/api\/v1\/funnels\/(\d+)\/conversions(?:\/(\d+))?(\/test|\/google\/authorize)?$/.exec(path)
  if (match === null) return undefined
  const funnelId = Number(match[1])
  if (!api.funnels.some((funnel) => funnel.id === funnelId)) return jsonResponse(404, { error: 'funnel_not_found' })
  const payload = (body ?? {}) as Record<string, unknown>
  const ofFunnel = () => api.conversions.filter((row) => row.funnelId === funnelId)
  const stageEvents = (raw: unknown) =>
    (raw as Array<{ stageId: number; eventName?: string }>).map((entry) => ({
      stageId: entry.stageId,
      eventName: entry.eventName || (api.stages.find((stage) => stage.id === entry.stageId)?.name ?? ''),
    }))

  if (match[2] === undefined) {
    if (method === 'GET') return jsonResponse(200, { connections: ofFunnel() })
    if (method !== 'POST') return undefined
    if (ofFunnel().some((row) => row.provider === payload['provider'])) return jsonResponse(409, { error: 'provider_exists' })
    const google = payload['provider'] === 'google'
    const config = (payload['config'] ?? {}) as Record<string, string | undefined>
    if (google ? !/^\d{10}$/.test((config['customerId'] ?? '').replace(/-/g, '')) : !/^\d+$/.test(config['datasetId'] ?? '')) {
      return jsonResponse(400, { error: 'invalid_config' })
    }
    const id = api.conversions.reduce((next, row) => Math.max(next, row.id + 1), 1)
    const secretInput = payload['secret'] as { accessToken?: string; serviceAccountKey?: string; clientSecret?: string } | undefined
    const token = google ? (secretInput?.serviceAccountKey ?? secretInput?.clientSecret) : secretInput?.accessToken
    let credentialLabel: string | null = null
    if (google && secretInput?.serviceAccountKey !== undefined) {
      try {
        credentialLabel = (JSON.parse(secretInput.serviceAccountKey) as { client_email: string }).client_email
      } catch {
        return jsonResponse(400, { error: 'invalid_secret' })
      }
    }
    if (token !== undefined) api.conversionSecrets[id] = token
    const connection: ConversionConnection = {
      id,
      funnelId,
      provider: google ? 'google' : 'meta',
      enabled: false,
      config: google
        ? {
            customerId: (config['customerId'] ?? '').replace(/-/g, ''),
            loginCustomerId: config['loginCustomerId'] ?? '',
            auth: config['auth'] ?? 'service_account',
            clientId: config['clientId'] ?? '',
          }
        : { datasetId: config['datasetId'], testEventCode: config['testEventCode'] ?? '' },
      hasSecret: token !== undefined,
      credentialLabel,
      stageEvents: payload['stageEvents'] === undefined ? [] : stageEvents(payload['stageEvents']),
      clickIdKeys: {},
      contactFields: ['email', 'phone'],
      requirePlatformId: true,
      consentKey: '',
      phoneCountryCode: '',
      actor: `user:${api.user?.id ?? 0}`,
      createdAt: new Date().toISOString(),
      lastOutcome: null,
      sentSinceBoot: 0,
      skippedSinceBoot: 0,
    }
    api.conversions.push(connection)
    return jsonResponse(201, { connection })
  }
  const connection = ofFunnel().find((row) => row.id === Number(match[2]))
  if (connection === undefined) return jsonResponse(404, { error: 'connection_not_found' })
  if (match[3] === '/google/authorize') {
    if (method !== 'POST') return undefined
    api.googleAuthorizations += 1
    return jsonResponse(200, {
      url: 'https://accounts.google.com/o/oauth2/v2/auth?state=fake',
      redirectUri: 'http://localhost:3000/conversions/google/callback',
    })
  }
  if (match[3] === '/test') {
    if (method !== 'POST') return undefined
    connection.lastOutcome = api.conversionTestResult
    return jsonResponse(200, { outcome: api.conversionTestResult })
  }
  if (method === 'DELETE') {
    api.conversions = api.conversions.filter((row) => row !== connection)
    delete api.conversionSecrets[connection.id]
    return jsonResponse(200, { connections: ofFunnel() })
  }
  if (method !== 'PATCH') return undefined
  const next = structuredClone(connection)
  if (payload['config'] !== undefined) {
    const config = { ...next.config, ...(payload['config'] as Record<string, unknown>) }
    const accountKey = next.provider === 'google' ? 'customerId' : 'datasetId'
    if (config[accountKey] !== next.config[accountKey]) next.hasSecret = false
    next.config = config
  }
  const secret = payload['secret'] as { accessToken?: string; serviceAccountKey?: string } | null | undefined
  if (secret === null) next.hasSecret = false
  else if (secret !== undefined) next.hasSecret = true
  if (payload['stageEvents'] !== undefined) next.stageEvents = stageEvents(payload['stageEvents'])
  for (const key of ['clickIdKeys', 'contactFields', 'requirePlatformId', 'consentKey', 'phoneCountryCode', 'enabled'] as const) {
    if (payload[key] !== undefined) (next as unknown as Record<string, unknown>)[key] = payload[key]
  }
  if (next.enabled && (!next.hasSecret || next.stageEvents.length === 0)) return jsonResponse(422, { error: 'incomplete' })
  const savedSecret = secret?.accessToken ?? secret?.serviceAccountKey
  if (savedSecret !== undefined) api.conversionSecrets[connection.id] = savedSecret
  if (!next.hasSecret) next.credentialLabel = null
  Object.assign(connection, next)
  return jsonResponse(200, { connection })
}

/** Options as the server takes them: a bare string is both value and label. */
function toOptions(raw: unknown): FieldOption[] {
  return Array.isArray(raw)
    ? raw.map((option: unknown) => (typeof option === 'string' ? { value: option, label: option } : (option as FieldOption)))
    : []
}

/** A funnel's typed fields, with the server's key and limit refusals — ADR-0014. */
function handleFields(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const match = /^\/api\/v1\/funnels\/(\d+)\/fields(?:\/(reorder|\d+))?(\/fill)?$/.exec(path)
  if (match === null) return undefined
  const funnelId = Number(match[1])
  if (!api.funnels.some((funnel) => funnel.id === funnelId)) return jsonResponse(404, { error: 'funnel_not_found' })
  const payload = (body ?? {}) as Record<string, unknown>
  const ofFunnel = () =>
    api.fields.filter((field) => field.funnelId === funnelId).toSorted((a, b) => a.position - b.position)

  if (match[2] === undefined) {
    if (method === 'GET') return jsonResponse(200, { fields: ofFunnel() })
    if (method !== 'POST') return undefined
    const key = payload['key']
    if (typeof key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(key)) return jsonResponse(400, { error: 'invalid_key' })
    if (ofFunnel().some((field) => field.key === key)) return jsonResponse(409, { error: 'key_taken' })
    const label = typeof payload['label'] === 'string' ? payload['label'].trim() : ''
    if (label === '') return jsonResponse(400, { error: 'invalid_label' })
    const id = api.fields.reduce((next, field) => Math.max(next, field.id + 1), 1)
    const field: FieldDefinition = {
      id,
      funnelId,
      key,
      label,
      type: payload['type'] as FieldType,
      options: toOptions(payload['options']),
      intakeKeys: (payload['intakeKeys'] as string[] | undefined) ?? [],
      aiExcluded: payload['aiExcluded'] === true,
      position: ofFunnel().length,
      createdAt: new Date().toISOString(),
    }
    api.fields.push(field)
    return jsonResponse(201, { field })
  }
  if (match[2] === 'reorder' && method === 'POST') {
    const ids = payload['fieldIds'] as number[]
    for (const [position, id] of ids.entries()) {
      const field = api.fields.find((row) => row.id === id)
      if (field !== undefined) field.position = position
    }
    return jsonResponse(200, { fields: ofFunnel() })
  }
  const field = ofFunnel().find((row) => row.id === Number(match[2]))
  if (field === undefined) return jsonResponse(404, { error: 'field_not_found' })
  if (match[3] === '/fill' && method === 'POST') {
    let filled = 0
    let issues = 0
    for (const lead of api.leads.filter((row) => row.funnelId === funnelId)) {
      if (lead.fieldValues[field.key] !== undefined) continue
      const answer = field.intakeKeys.map((key) => lead.fields[key]).find((value) => value !== undefined && value !== '')
      if (answer === undefined) continue
      if (field.type === 'number' && !Number.isFinite(Number(answer))) {
        issues += 1
        continue
      }
      lead.fieldValues = { ...lead.fieldValues, [field.key]: field.type === 'number' ? Number(answer) : answer }
      filled += 1
    }
    return jsonResponse(200, { filled, issues })
  }
  if (match[3] !== undefined) return undefined
  if (method === 'PATCH') {
    if (payload['key'] !== undefined && payload['key'] !== field.key) return jsonResponse(400, { error: 'field_fixed' })
    if (typeof payload['label'] === 'string') field.label = payload['label'].trim()
    if (payload['options'] !== undefined) field.options = toOptions(payload['options'])
    if (Array.isArray(payload['intakeKeys'])) field.intakeKeys = payload['intakeKeys'] as string[]
    if (typeof payload['aiExcluded'] === 'boolean') field.aiExcluded = payload['aiExcluded']
    return jsonResponse(200, { field })
  }
  if (method === 'DELETE') {
    api.fields = api.fields.filter((row) => row.id !== field.id)
    for (const lead of api.leads) {
      if (lead.funnelId === funnelId) lead.fieldIssues = lead.fieldIssues.filter((key) => key !== field.key)
    }
    return jsonResponse(200, { fields: ofFunnel() })
  }
  return undefined
}

/** Funnels with the server's refusals — ADR-0009. */
function handleFunnels(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const payload = (body ?? {}) as Record<string, unknown>
  const name = typeof payload['name'] === 'string' ? payload['name'].trim() : undefined
  if (path === '/api/v1/funnels' && method === 'GET') return jsonResponse(200, { funnels: funnelsWithCounts(api) })
  if (path === '/api/v1/funnels' && method === 'POST') {
    if (name === undefined || name === '') return jsonResponse(400, { error: 'invalid_name' })
    const id = api.funnels.reduce((next, funnel) => Math.max(next, funnel.id + 1), 1)
    const formKey = `form-${id}`
    api.funnels.push({
      ...structuredClone(TEST_FUNNELS[0]!),
      id,
      name,
      forms: [{ id, name, formKey, intakeUrl: `http://localhost:3000/api/intake/${formKey}`, hasPage: false, pageUrl: null }],
    })
    let stageId = api.stages.reduce((next, stage) => Math.max(next, stage.id + 1), 1)
    for (const [position, stage] of TEST_STAGES.entries()) {
      api.stages.push({ ...stage, id: stageId, position, funnelId: id })
      stageId += 1
    }
    api.funnelTemplates[id] = structuredClone(TEST_EMAIL_TEMPLATES)
    return jsonResponse(201, { funnel: funnelsWithCounts(api).find((funnel) => funnel.id === id) })
  }

  const match = /^\/api\/v1\/funnels\/(\d+)$/.exec(path)
  if (match === null) return undefined
  const funnel = api.funnels.find((row) => row.id === Number(match[1]))
  if (funnel === undefined) return jsonResponse(404, { error: 'not_found' })

  if (method === 'PATCH') {
    if (payload['name'] !== undefined) {
      if (name === undefined || name === '') return jsonResponse(400, { error: 'invalid_name' })
      funnel.name = name
    }
    if (typeof payload['fromName'] === 'string') funnel.fromName = payload['fromName'].trim()
    if (typeof payload['fromAddress'] === 'string') {
      const fromAddress = payload['fromAddress'].trim().toLowerCase()
      if (fromAddress !== '' && !ADDRESS.test(fromAddress)) return jsonResponse(400, { error: 'invalid_from_address' })
      funnel.fromAddress = fromAddress
    }
    if (typeof payload['replyTo'] === 'string') {
      const replyTo = payload['replyTo'].trim().toLowerCase()
      if (replyTo !== '' && !ADDRESS.test(replyTo)) return jsonResponse(400, { error: 'invalid_reply_to' })
      funnel.replyTo = replyTo
    }
    if (payload['notifyRecipients'] !== undefined) {
      const recipients = payload['notifyRecipients']
      if (!Array.isArray(recipients) || !recipients.every((r) => typeof r === 'string' && ADDRESS.test(r))) {
        return jsonResponse(400, { error: 'invalid_notify_recipients' })
      }
      funnel.notifyRecipients = recipients.map((r: string) => r.toLowerCase())
    }
    if (payload['approval'] !== undefined) {
      if (!['off', 'agents', 'everyone'].includes(payload['approval'] as string)) {
        return jsonResponse(400, { error: 'invalid_approval' })
      }
      funnel.approval = payload['approval'] as FunnelRecord['approval']
    }
    return jsonResponse(200, { funnel: funnelsWithCounts(api).find((row) => row.id === funnel.id) })
  }
  if (method === 'DELETE') {
    if (api.funnels.length <= 1) return jsonResponse(409, { error: 'last_funnel' })
    if (api.leads.some((lead) => lead.funnelId === funnel.id)) {
      return jsonResponse(409, { error: 'funnel_not_empty' })
    }
    api.funnels = api.funnels.filter((row) => row.id !== funnel.id)
    api.stages = api.stages.filter((stage) => funnelOfStage(stage) !== funnel.id)
    return jsonResponse(200, { funnels: funnelsWithCounts(api) })
  }
  return undefined
}

function toSettingsResponse(stored: StoredEmailSettings): EmailSettings {
  const { smtpPassword, ...rest } = stored
  return { ...rest, smtpPasswordSet: smtpPassword !== '', receiving: false }
}

/**
 * Patch semantics and per-field refusals, as the server has them — so a client
 * that stopped sending `smtpPassword` correctly, or sent a bad address, fails
 * here the way it would in production rather than passing on a lenient stub.
 */
function handleEmailSettings(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const payload = (body ?? {}) as Record<string, unknown>

  if (path === '/api/v1/settings/schedule' && method === 'GET') {
    return jsonResponse(200, { settings: { timezone: api.timezone, digestHour: api.digestHour } })
  }
  if (path === '/api/v1/settings/schedule' && method === 'PATCH') {
    const timezone = payload['timezone']
    const digestHour = payload['digestHour']
    if (timezone !== undefined && (typeof timezone !== 'string' || timezone === '')) {
      return jsonResponse(400, { error: 'invalid_timezone' })
    }
    if (digestHour !== undefined && (!Number.isInteger(digestHour) || (digestHour as number) < 0 || (digestHour as number) > 23)) {
      return jsonResponse(400, { error: 'invalid_digest_hour' })
    }
    if (typeof timezone === 'string') api.timezone = timezone
    if (typeof digestHour === 'number') api.digestHour = digestHour
    return jsonResponse(200, { settings: { timezone: api.timezone, digestHour: api.digestHour } })
  }

  if (path === '/api/v1/settings/email' && method === 'GET') {
    return jsonResponse(200, { settings: toSettingsResponse(api.emailSettings) })
  }

  if (path === '/api/v1/settings/email' && method === 'PATCH') {
    if ('smtpPort' in payload && !Number.isInteger(payload['smtpPort'])) {
      return jsonResponse(400, { error: 'invalid_smtp_port' })
    }
    for (const [key, code] of [
      ['fromAddress', 'invalid_from_address'],
      ['replyTo', 'invalid_reply_to'],
    ] as const) {
      const value = payload[key]
      if (typeof value === 'string' && value.trim() !== '' && !ADDRESS.test(value.trim())) {
        return jsonResponse(400, { error: code })
      }
    }

    const stored = api.emailSettings
    for (const key of Object.keys(stored) as (keyof StoredEmailSettings)[]) {
      if (!(key in payload)) continue
      const value = payload[key]
      if (key === 'fromAddress' || key === 'replyTo' || key === 'replyDomain') {
        stored[key] = String(value).trim().toLowerCase()
      } else if (key === 'smtpPort') {
        stored.smtpPort = value as number
      } else if (key === 'smtpSecure') {
        stored.smtpSecure = value as boolean
      } else if (key === 'leadLanguage') {
        stored.leadLanguage = value as Language
      } else {
        stored[key] = value as string
      }
    }
    return jsonResponse(200, { settings: toSettingsResponse(stored) })
  }

  if (path === '/api/v1/settings/email/test' && method === 'POST') {
    const to = typeof payload['to'] === 'string' ? payload['to'].trim().toLowerCase() : ''
    if (!ADDRESS.test(to)) return jsonResponse(400, { error: 'invalid_email' })
    if (api.emailSettings.smtpHost === '' || api.emailSettings.fromAddress === '') {
      return jsonResponse(409, { error: 'not_configured' })
    }
    if (api.testEmailFailure !== undefined) {
      return jsonResponse(502, { error: 'send_failed', detail: api.testEmailFailure })
    }
    api.testEmailsSent.push(to)
    return jsonResponse(200, { ok: true, to })
  }

  return undefined
}

/**
 * The template surface, with the same refusals the server has: source that does
 * not render is answered as a 400 carrying the engine's complaint, and neither
 * preview nor test-send writes anything.
 */
function handleEmailTemplates(
  api: FakeApi,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
): Response | undefined {
  const base = '/api/v1/settings/email/templates'
  if (!path.startsWith(base)) return undefined
  const funnelId = scopedFunnel(api, query)
  if (funnelId === undefined) return jsonResponse(404, { error: 'funnel_not_found' })
  const templates =
    funnelId === defaultFunnel(api)
      ? api.emailTemplates
      : (api.funnelTemplates[funnelId] ??= structuredClone(TEST_EMAIL_TEMPLATES))
  if (method === 'GET' && path === base) return jsonResponse(200, { templates })

  // The SDK encodes the trigger, so a stage email's colon arrives as %3A.
  const match = new RegExp(`^${base}/([a-z_]+(?::[0-9]+)?)(/preview|/test)?$`).exec(decodeURIComponent(path))
  if (match === null) return undefined
  const trigger = match[1]!
  const isStage = trigger.startsWith('stage_changed:')
  if (method === 'DELETE' && match[2] === undefined) {
    if (!isStage) return jsonResponse(409, { error: 'not_deletable' })
    const index = templates.findIndex((row) => row.trigger === trigger)
    if (index === -1) return jsonResponse(404, { error: 'not_found' })
    templates.splice(index, 1)
    return new Response(null, { status: 204 })
  }
  let template = templates.find((row) => row.trigger === trigger)
  const stageOfFunnel =
    isStage && api.stages.some((stage) => `stage_changed:${stage.id}` === trigger && funnelOfStage(stage) === funnelId)
  if (template === undefined && stageOfFunnel) {
    template = { trigger, subject: '', body: '', textBody: null, enabled: true, updatedAt: '' }
    if (method === 'PATCH' && match[2] === undefined) {
      const payload = (body ?? {}) as Record<string, unknown>
      if (typeof payload['subject'] === 'string' && typeof payload['body'] === 'string') templates.push(template)
    }
  }
  if (template === undefined) return jsonResponse(404, { error: 'not_found' })

  const payload = (body ?? {}) as Record<string, unknown>
  const subject = typeof payload['subject'] === 'string' ? payload['subject'] : template.subject
  const draftBody = typeof payload['body'] === 'string' ? payload['body'] : template.body
  if (subject.trim() === '') return jsonResponse(400, { error: 'invalid_subject' })
  if (draftBody.trim() === '') return jsonResponse(400, { error: 'invalid_body' })

  const renderedSubject = renderFake(subject)
  if (renderedSubject === undefined) {
    return jsonResponse(400, { error: 'invalid_subject_template', detail: 'Parse error.' })
  }
  const renderedBody = renderFake(draftBody)
  if (renderedBody === undefined) {
    return jsonResponse(400, { error: 'invalid_body_template', detail: 'Parse error.' })
  }
  const textBody =
    'textBody' in payload
      ? typeof payload['textBody'] === 'string' && payload['textBody'].trim() !== ''
        ? payload['textBody']
        : null
      : template.textBody
  const renderedText = textBody === null ? fakeText(renderedBody) : renderFake(textBody)
  if (renderedText === undefined) {
    return jsonResponse(400, { error: 'invalid_text_body_template', detail: 'Parse error.' })
  }

  if (method === 'PATCH' && match[2] === undefined) {
    template.subject = subject.trim()
    template.body = draftBody
    template.textBody = textBody
    if (typeof payload['enabled'] === 'boolean') template.enabled = payload['enabled']
    return jsonResponse(200, { template })
  }
  if (method === 'POST' && match[2] === '/preview') {
    const leadId = typeof payload['leadId'] === 'number' ? payload['leadId'] : null
    if (leadId !== null && !api.leads.some((lead) => lead.id === leadId)) {
      return jsonResponse(400, { error: 'invalid_lead' })
    }
    return jsonResponse(200, {
      preview: {
        subject: renderedSubject,
        body: renderedBody,
        text: renderedText,
        textGenerated: textBody === null,
        generatedTextSource: fakeText(draftBody),
        leadId,
      },
    })
  }
  if (method === 'POST' && match[2] === '/test') {
    if (api.emailSettings.smtpHost === '' || api.emailSettings.fromAddress === '') {
      return jsonResponse(409, { error: 'not_configured' })
    }
    if (api.testEmailFailure !== undefined) {
      return jsonResponse(502, { error: 'send_failed', detail: api.testEmailFailure })
    }
    api.templateEmailsSent.push({
      trigger: template.trigger,
      subject: renderedSubject,
      body: renderedBody,
      text: renderedText,
    })
    return jsonResponse(200, { ok: true, to: TEMPLATE_TEST_RECIPIENT })
  }
  return undefined
}

/** Bulk preview and apply — ADR-0042. The hash is the lead's stage, so a move in between shows as changed. */
function handleBulk(api: FakeApi, preview: boolean, body: Record<string, unknown>): Response {
  const action = body['action'] as BulkAction
  const target = action.type === 'move' ? api.stages.find((stage) => stage.id === action.stageId) : undefined
  if (action.type === 'move' && target === undefined) return jsonResponse(422, { error: 'invalid_stage' })
  const plan = (id: number): BulkPreview['items'][number] => {
    const lead = api.leads.find((row) => row.id === id)
    const blank = { leadId: id, name: lead?.name ?? null, hash: null, email: null, emailSkipped: null, replacesAnswer: false }
    if (lead === undefined) return { ...blank, stage: null, skipped: 'not_found' }
    const stage = { id: lead.stageId, name: lead.stageName, funnelId: lead.funnelId }
    const hash = `${id}:${lead.stageId}`
    if (action.type === 'move') {
      return lead.stageId === action.stageId
        ? { ...blank, stage, skipped: 'unchanged' }
        : { ...blank, stage, skipped: null, hash, emailSkipped: action.sendEmail === true ? 'no_template' : null }
    }
    if (lead.email === null) return { ...blank, stage, skipped: 'no_email' }
    const fill = (text: string) => text.replaceAll('{{lead.name}}', lead.name ?? '')
    const email = { to: lead.email, subject: fill(action.subject), text: fill(action.body), draft: action.draft === true }
    return { ...blank, stage, skipped: null, hash, email }
  }
  if (preview) {
    const items = (body['leadIds'] as number[]).map(plan)
    const ready = items.filter((item) => item.skipped === null).length
    const stage =
      target === undefined
        ? null
        : { id: target.id, name: target.name, funnelId: target.funnelId ?? 1, isTerminal: target.isTerminal, startsSequence: false }
    return jsonResponse(200, { preview: { items, ready, skipped: items.length - ready, stage } })
  }
  const results = (body['items'] as { leadId: number; hash: string }[]).map(({ leadId, hash }) => {
    const now = plan(leadId)
    if (now.hash !== hash) return { leadId, status: 'changed', skipped: null, email: null }
    const lead = api.leads.find((row) => row.id === leadId)!
    if (target !== undefined) {
      lead.stageId = target.id
      lead.stageName = target.name
    }
    return { leadId, status: 'done', skipped: null, email: now.email === null ? null : now.email.draft ? 'draft' : 'sending' }
  })
  return jsonResponse(200, { results, done: results.filter((one) => one.status === 'done').length })
}

/** The fake's half of GET /leads/:id/stage-email/:stageId — ADR-0019. */
function stageEmailOffer(
  api: FakeApi,
  lead: FakeApi['leads'][number],
  stageId: number,
): { email: { to: string; subject: string; body: string; hash: string }; reason: null } | { email: null; reason: 'no_template' | 'no_email' } {
  const templates =
    lead.funnelId === defaultFunnel(api) ? api.emailTemplates : (api.funnelTemplates[lead.funnelId] ?? [])
  const template = templates.find((row) => row.trigger === `stage_changed:${stageId}`)
  if (template === undefined || !template.enabled) return { email: null, reason: 'no_template' }
  if (lead.email === null) return { email: null, reason: 'no_email' }
  const subject = renderFake(template.subject) ?? ''
  const body = renderFake(template.body) ?? ''
  return { email: { to: lead.email, subject, body, hash: `${lead.email}|${subject}|${body}` }, reason: null }
}

/**
 * Prefixes are words rather than the random-looking slice a real key carries.
 * Same shape — `philo_` and six more characters — but low enough entropy that
 * the repo's secret scanner does not have to be told to ignore them, which is a
 * concession worth making in a fixture and nowhere else.
 */
export const TEST_API_KEYS: ApiKeyRecord[] = [
  {
    id: 1,
    name: 'Nightly export',
    keyPrefix: 'philo_export',
    createdAt: '2026-07-01T12:00:00.000Z',
    lastUsedAt: '2026-07-04T09:30:00.000Z',
  },
  {
    id: 2,
    name: 'Claude Code',
    keyPrefix: 'philo_second',
    createdAt: '2026-07-02T12:00:00.000Z',
    lastUsedAt: null,
  },
]

/** Mirrors MAX_API_KEY_NAME_LENGTH in server/src/auth/api-keys.ts. */
const MAX_KEY_NAME = 80

/**
 * Key management with the server's refusals: a nameless key is a 400, a second
 * revoke is a 404, and the secret appears in exactly one response and is then
 * unrecoverable — which is the property the screen has to be built around.
 */
function handleApiKeys(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const base = '/api/v1/api-keys'
  if (method === 'GET' && path === base) return jsonResponse(200, { keys: api.apiKeys })

  if (method === 'POST' && path === base) {
    const payload = (body ?? {}) as Record<string, unknown>
    const raw = payload['name']
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name === '' || name.length > MAX_KEY_NAME) return jsonResponse(400, { error: 'invalid_name' })

    const id = api.apiKeys.reduce((next, key) => Math.max(next, key.id + 1), 1)
    const secret = `philo_secret${id}-not-a-real-key`
    const key: ApiKeyRecord = {
      id,
      name,
      keyPrefix: secret.slice(0, 12),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    }
    api.apiKeys = [key, ...api.apiKeys]
    api.apiKeySecrets.push(secret)
    return jsonResponse(201, { key, secret })
  }

  const match = new RegExp(`^${base}/(\\d+)$`).exec(path)
  if (match === null || method !== 'DELETE') return undefined
  const id = Number(match[1])
  if (!api.apiKeys.some((key) => key.id === id)) return jsonResponse(404, { error: 'not_found' })
  api.apiKeys = api.apiKeys.filter((key) => key.id !== id)
  return jsonResponse(200, { ok: true })
}

/** Base64url, as the server generates and serves it. 65 bytes of P-256 point. */
export const TEST_VAPID_PUBLIC_KEY =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'

/** Matches the server's validation in push/subscriptions.ts, so the client cannot drift. */
const BASE64URL = /^[A-Za-z0-9_-]+$/

function handlePush(
  api: FakeApi,
  method: string,
  path: string,
  body: unknown,
  signal: AbortSignal | undefined,
): Response | undefined {
  if (method === 'GET' && path === '/api/v1/push/key') {
    return jsonResponse(200, { publicKey: api.vapidPublicKey })
  }
  if (method === 'GET' && path === '/api/v1/push/live') return liveResponse(api, signal)
  if (path !== '/api/v1/push/subscriptions') return undefined

  const payload = (body ?? {}) as Record<string, unknown>

  if (method === 'POST') {
    const endpoint = payload['endpoint']
    const rawKeys = payload['keys']
    const keys = (typeof rawKeys === 'object' && rawKeys !== null ? rawKeys : {}) as Record<string, unknown>
    const p256dh = keys['p256dh']
    const auth = keys['auth']
    // Every refusal the server has, so a client that sends the wrong shape
    // fails here rather than passing against something lenient.
    if (
      typeof endpoint !== 'string' ||
      !endpoint.startsWith('https://') ||
      typeof p256dh !== 'string' ||
      typeof auth !== 'string' ||
      !BASE64URL.test(p256dh) ||
      !BASE64URL.test(auth)
    ) {
      return jsonResponse(400, { error: 'invalid_subscription' })
    }
    // Upsert on the endpoint, as the unique index makes it.
    api.pushSubscriptions = api.pushSubscriptions.filter((row) => row.endpoint !== endpoint)
    api.pushSubscriptions.push({ endpoint, p256dh, auth })
    return jsonResponse(201, { ok: true })
  }

  if (method === 'DELETE') {
    const endpoint = payload['endpoint']
    if (typeof endpoint !== 'string' || endpoint === '') {
      return jsonResponse(400, { error: 'invalid_subscription' })
    }
    api.pushSubscriptions = api.pushSubscriptions.filter((row) => row.endpoint !== endpoint)
    return jsonResponse(200, { ok: true })
  }
  return undefined
}

/** An open stream that hands each event to the test through `register`; ends on abort. */
function eventStream<T extends { type: string }>(
  signal: AbortSignal | undefined,
  register: (send: (event: T) => void) => () => void,
): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const forget = register((event) =>
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)),
      )
      signal?.addEventListener(
        'abort',
        () => {
          forget()
          controller.error(new DOMException('Aborted', 'AbortError'))
        },
        { once: true },
      )
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function liveResponse(api: FakeApi, signal: AbortSignal | undefined): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const notification of api.liveNotifications) {
        controller.enqueue(encoder.encode(`event: lead\ndata: ${JSON.stringify(notification)}\n\n`))
      }
      // A real fetch errors the body on abort; this is that.
      signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), {
        once: true,
      })
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

let nextWebhookId = 1

function handleSuppressions(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const listed = () => api.suppressions.map(({ source: _source, ...entry }) => entry)
  if (path === '/api/v1/conversions/suppressions' && method === 'GET') return jsonResponse(200, { suppressions: listed() })
  if (path === '/api/v1/conversions/suppressions' && method === 'POST') {
    const input = (body ?? {}) as { email?: string; phone?: string; leadId?: number }
    const sources: Array<[ConversionSuppression['kind'], string]> = []
    if (input.leadId !== undefined) sources.push(['email', `lead:${input.leadId}`])
    if (input.email !== undefined) {
      if (!input.email.includes('@') || input.email.trim().includes(' ')) return jsonResponse(400, { error: 'invalid_email' })
      sources.push(['email', input.email.trim().toLowerCase()])
    }
    if (input.phone !== undefined) {
      if (!input.phone.trim().startsWith('+')) return jsonResponse(400, { error: 'phone_needs_country_code' })
      sources.push(['phone', input.phone.replace(/\D/g, '')])
    }
    const added = sources.map(([kind, source], index) => ({
      id: api.suppressions.length + index + 1,
      kind,
      hash: `${'ab'.repeat(30)}${String(api.suppressions.length + index).padStart(4, '0')}`,
      actor: 'user:1',
      createdAt: '2026-07-01T12:00:00.000Z',
      source,
    }))
    api.suppressions.unshift(...added)
    return jsonResponse(201, { suppressions: added.map(({ source: _source, ...entry }) => entry) })
  }
  const match = /^\/api\/v1\/conversions\/suppressions\/(\d+)$/.exec(path)
  if (match === null || method !== 'DELETE') return undefined
  const before = api.suppressions.length
  api.suppressions = api.suppressions.filter((entry) => entry.id !== Number(match[1]))
  if (api.suppressions.length === before) return jsonResponse(404, { error: 'suppression_not_found' })
  return jsonResponse(200, { suppressions: listed() })
}

/** Saved views — ADR-0024. Every view here is one the test user may edit. */
function handleViews(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  if (path === '/api/v1/views' && method === 'GET') return jsonResponse(200, { views: api.views })
  if (path === '/api/v1/views' && method === 'POST') {
    const input = body as { name?: string; query?: string; sort?: SavedView['sort']; order?: SavedView['order']; shared?: boolean }
    const name = input.name?.trim() ?? ''
    if (name === '') return jsonResponse(400, { error: 'invalid_name' })
    const at = '2026-07-01T12:00:00.000Z'
    const view: SavedView = {
      id: Math.max(0, ...api.views.map((v) => v.id)) + 1,
      name,
      query: input.query ?? '',
      sort: input.sort ?? null,
      order: input.order ?? null,
      shared: input.shared === true,
      createdBy: 1,
      canEdit: true,
      mine: true,
      createdAt: at,
      updatedAt: at,
    }
    api.views = [...api.views, view].toSorted((a, b) => Number(b.shared) - Number(a.shared) || a.id - b.id)
    return jsonResponse(201, { view })
  }
  const match = /^\/api\/v1\/views\/(\d+)$/.exec(path)
  if (match === null) return undefined
  const id = Number(match[1])
  const existing = api.views.find((view) => view.id === id)
  if (existing === undefined) return jsonResponse(404, { error: 'view_not_found' })
  if (method === 'PATCH') {
    const patch = body as Partial<SavedView>
    const updated = { ...existing, ...patch }
    if ('sort' in patch && !('order' in patch)) updated.order = null
    api.views = api.views.map((view) => (view.id === id ? updated : view))
    return jsonResponse(200, { view: updated })
  }
  if (method === 'DELETE') {
    api.views = api.views.filter((view) => view.id !== id)
    return new Response(null, { status: 204 })
  }
  return undefined
}

function handleWebhooks(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  if (path === '/api/v1/webhooks' && method === 'GET') return jsonResponse(200, { webhooks: api.webhooks })
  if (path === '/api/v1/webhooks' && method === 'POST') {
    const input = (body ?? {}) as {
      url?: unknown
      funnelId?: number | null
      events?: WebhookRecord['events']
      authHeader?: { name: string } | null
    }
    if (typeof input.url !== 'string' || !/^https?:\/\//.test(input.url)) {
      return jsonResponse(400, { error: 'invalid_url' })
    }
    nextWebhookId += 1
    const webhook: WebhookRecord = {
      id: nextWebhookId,
      url: input.url,
      funnelId: input.funnelId ?? null,
      events: input.events ?? [],
      authHeaderName: input.authHeader?.name ?? null,
      actor: `user:${TEST_USER.id}`,
      createdAt: new Date().toISOString(),
      lastDelivery: null,
    }
    api.webhooks.push(webhook)
    return jsonResponse(201, { webhook, secret: `whsec_secret-${nextWebhookId}` })
  }
  const match = /^\/api\/v1\/webhooks\/(\d+)(\/test)?$/.exec(path)
  if (match === null) return undefined
  const webhook = api.webhooks.find((row) => row.id === Number(match[1]))
  if (webhook === undefined) return jsonResponse(404, { error: 'not_found' })
  if (method === 'DELETE' && match[2] === undefined) {
    api.webhooks = api.webhooks.filter((row) => row !== webhook)
    return new Response(null, { status: 204 })
  }
  if (method === 'POST' && match[2] === '/test') {
    webhook.lastDelivery = api.webhookTestResult
    return jsonResponse(200, { delivery: api.webhookTestResult })
  }
  return undefined
}

let nextLeadId = 1_000

/** `POST /api/v1/leads`, as the server files one: the named stage, or the funnel's first. */
function createLead(api: FakeApi, body: unknown): Response {
  const input = (body ?? {}) as Record<string, unknown>
  const email = typeof input['email'] === 'string' ? input['email'].toLowerCase() : null
  const phone = typeof input['phone'] === 'string' ? input['phone'] : null
  if (email === null && phone === null) return jsonResponse(422, { error: 'email_or_phone_required' })
  const funnelId = typeof input['funnelId'] === 'number' ? input['funnelId'] : 1
  const inFunnel = api.stages.filter((stage) => funnelOfStage(stage) === funnelId).toSorted((a, b) => a.position - b.position)
  const stage = typeof input['stageId'] === 'number' ? inFunnel.find((row) => row.id === input['stageId']) : inFunnel[0]
  if (stage === undefined) return jsonResponse(422, { error: 'invalid_stage' })
  nextLeadId += 1
  const lead = makeLead({
    id: nextLeadId,
    name: typeof input['name'] === 'string' ? input['name'] : null,
    email,
    phone,
    source: typeof input['source'] === 'string' ? input['source'] : null,
    formId: null,
    funnelId,
    stageId: stage.id,
    stageName: stage.name,
    events: [],
  })
  pushEvent(lead, { type: 'created', payload: { via: 'api' }, actor: `user:${TEST_USER.id}` })
  api.leads.push(lead)
  return jsonResponse(201, { lead })
}

function changeResponse(api: FakeApi, query: URLSearchParams, signal: AbortSignal | undefined): Response {
  const encoder = new TextEncoder()
  const funnel = query.get('funnel')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const stream = {
        funnelId: funnel === null ? undefined : Number(funnel),
        send: (event: ChangeEvent) =>
          controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)),
        /** What the server does every few minutes, or a dropped connection does at any time. */
        end: () => {
          api.changeStreams = api.changeStreams.filter((open) => open !== stream)
          controller.close()
        },
      }
      api.changeStreams.push(stream)
      signal?.addEventListener(
        'abort',
        () => {
          if (!api.changeStreams.includes(stream)) return
          api.changeStreams = api.changeStreams.filter((open) => open !== stream)
          controller.error(new DOMException('Aborted', 'AbortError'))
        },
        { once: true },
      )
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

let nextChangeId = 1

/**
 * Tells every open change stream that something happened, as the server does
 * after a commit made by someone else — an agent, a form, another tab.
 */
export function emitChange(
  api: FakeApi,
  type: ChangeEvent['type'],
  funnelId: number,
  data: ChangeEvent['data'] = {},
): void {
  nextChangeId += 1
  const event: ChangeEvent = {
    id: `change-${nextChangeId}`,
    type,
    occurredAt: new Date().toISOString(),
    actor: 'api_key:1',
    funnelId,
    data,
  }
  for (const stream of api.changeStreams) {
    if (stream.funnelId === undefined || stream.funnelId === funnelId || data.from?.funnelId === stream.funnelId) {
      stream.send(event)
    }
  }
}

export const TEST_ISSUER = 'http://localhost:3000'
export const TEST_CLIENT_ID = 'philo-web'

let nextToken = 1

function issueTokens(api: FakeApi): { accessToken: string; refreshToken: string } {
  nextToken += 1
  api.accessToken = `access-${nextToken}`
  api.refreshToken = `refresh-${nextToken}`
  return { accessToken: api.accessToken, refreshToken: api.refreshToken }
}

function jwtPart(value: unknown): string {
  return btoa(JSON.stringify(value)).replaceAll('=', '')
}

/** An unsigned id_token — the client reads its nonce and verifies nothing else (sdk/src/oidc.ts). */
function idToken(nonce: string): string {
  return `${jwtPart({ alg: 'none' })}.${jwtPart({ nonce, sub: String(TEST_USER.id) })}.`
}

function tokenAnswer(api: FakeApi, nonce?: string): Response {
  const { accessToken, refreshToken } = issueTokens(api)
  return jsonResponse(200, {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer',
    expires_in: 3600,
    scope: 'openid operator',
    ...(nonce === undefined ? {} : { id_token: (api.idToken = idToken(nonce)) }),
  })
}

/**
 * The token endpoint, holding the client to what the server does: the code is
 * single-use, PKCE is checked, and a refresh token is spent by using it.
 */
async function handleToken(api: FakeApi, params: URLSearchParams): Promise<Response> {
  if (params.get('client_id') !== TEST_CLIENT_ID) return jsonResponse(401, { error: 'invalid_client' })
  const grant = params.get('grant_type')

  if (grant === 'refresh_token') {
    if (api.refreshToken === undefined || params.get('refresh_token') !== api.refreshToken) {
      return jsonResponse(400, { error: 'invalid_grant' })
    }
    return tokenAnswer(api)
  }
  if (grant !== 'authorization_code') return jsonResponse(400, { error: 'unsupported_grant_type' })

  const code = params.get('code') ?? ''
  const issued = api.authorizations.get(code)
  api.authorizations.delete(code)
  if (issued === undefined || params.get('redirect_uri') !== issued.redirectUri) {
    return jsonResponse(400, { error: 'invalid_grant' })
  }
  if ((await pkceChallenge(params.get('code_verifier') ?? '')) !== issued.challenge) {
    return jsonResponse(400, { error: 'invalid_grant', error_description: 'PKCE verification failed.' })
  }
  return tokenAnswer(api, issued.nonce)
}

/** The public surface: auth and web config, discovery, and the IdP's token and revocation endpoints. */
function handleIdp(api: FakeApi, method: string, path: string, body: unknown): Response | Promise<Response> | undefined {
  if (method === 'GET' && path === '/api/v1/auth/config') {
    return jsonResponse(200, { issuer: TEST_ISSUER, clientId: TEST_CLIENT_ID, ...api.signIn })
  }
  if (method === 'GET' && path === '/api/v1/web/config') return jsonResponse(200, api.web)
  if (method === 'GET' && path === '/.well-known/openid-configuration') {
    return jsonResponse(200, {
      issuer: TEST_ISSUER,
      authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
      token_endpoint: `${TEST_ISSUER}/oauth/token`,
      revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
      ...(api.endSessionEndpoint === undefined ? {} : { end_session_endpoint: api.endSessionEndpoint }),
    })
  }
  const params = body instanceof URLSearchParams ? body : new URLSearchParams()
  if (method === 'POST' && path === '/oauth/token') return handleToken(api, params)
  if (method === 'POST' && path === '/oauth/revoke') {
    const token = params.get('token') ?? ''
    api.revoked.push(token)
    if (token === api.refreshToken) {
      api.refreshToken = undefined
      api.accessToken = undefined
    }
    return jsonResponse(200, {})
  }
  return undefined
}

/**
 * What the IdP's authorize page does once the person signs in: checks the
 * request, remembers the PKCE challenge against a fresh code, and answers with
 * the URL it would redirect the browser back to.
 */
export function authorize(api: FakeApi, authorizeUrl: string): string {
  const request = new URL(authorizeUrl)
  const params = request.searchParams
  if (request.pathname !== '/oauth/authorize') throw new Error(`not the authorize endpoint: ${authorizeUrl}`)
  if (params.get('client_id') !== TEST_CLIENT_ID || params.get('response_type') !== 'code') {
    throw new Error(`unexpected authorization request: ${authorizeUrl}`)
  }
  if (params.get('code_challenge_method') !== 'S256') throw new Error('PKCE S256 is required')
  const redirectUri = params.get('redirect_uri') ?? ''
  const code = `code-${api.authorizations.size + 1}-${Date.now()}`
  api.authorizations.set(code, {
    challenge: params.get('code_challenge') ?? '',
    redirectUri,
    nonce: params.get('nonce') ?? '',
  })
  const callback = new URL(redirectUri)
  callback.searchParams.set('code', code)
  callback.searchParams.set('state', params.get('state') ?? '')
  return callback.toString()
}

const LINK_LIFETIME_MS = { invite: 7 * 24 * 3600_000, reset: 24 * 3600_000 }

function issueLink(api: FakeApi, purpose: 'invite' | 'reset') {
  const url = `${TEST_ISSUER}/oauth/link/${purpose}-${api.links.length + 1}-not-a-real-token`
  api.links.push(url)
  return { url, expiresAt: new Date(Date.now() + LINK_LIFETIME_MS[purpose]).toISOString() }
}

function hasAccessAsAdmin(person: Person): boolean {
  return person.role === 'admin' && person.status === 'active'
}

/** People and your own account, with the server's refusals — packages/server/src/users/routes.ts. */
function handlePeople(api: FakeApi, method: string, path: string, body: unknown): Response | undefined {
  const payload = (body ?? {}) as Record<string, unknown>
  const me = api.user!
  const isAdmin = me.role === 'admin'

  if (path === '/api/v1/users' && method === 'GET') {
    return jsonResponse(200, {
      users: api.people,
      invites: api.builtInIdp,
      rolesManagedByIdp: api.rolesManagedByIdp,
      secondFactorIds: api.secondFactorIds,
    })
  }
  if (path.startsWith('/api/v1/users') && !isAdmin) return jsonResponse(403, { error: 'admin_required' })
  if (path === '/api/v1/users' && method === 'POST') {
    if (!api.builtInIdp) return jsonResponse(409, { error: 'managed_by_idp' })
    const email = typeof payload['email'] === 'string' ? payload['email'].trim().toLowerCase() : ''
    if (!ADDRESS.test(email)) return jsonResponse(400, { error: 'invalid_email' })
    const role = payload['role']
    if (role !== 'user' && role !== 'admin') return jsonResponse(400, { error: 'invalid_role' })
    if (api.people.some((person) => person.email === email)) return jsonResponse(409, { error: 'email_taken' })
    const name = typeof payload['name'] === 'string' && payload['name'].trim() !== '' ? payload['name'].trim() : null
    const id = api.people.reduce((next, person) => Math.max(next, person.id + 1), 1)
    const user: Person = { id, name, email, role, status: 'invited' }
    api.people.push(user)
    const link = issueLink(api, 'invite')
    return jsonResponse(201, { user, inviteUrl: link.url, expiresAt: link.expiresAt })
  }

  const match = /^\/api\/v1\/users\/(\d+)(\/invite|\/reset-link)?$/.exec(path)
  if (match !== null) {
    const person = api.people.find((row) => row.id === Number(match[1]))
    if (person === undefined) return jsonResponse(404, { error: 'not_found' })
    if (method === 'PATCH' && match[2] === undefined) {
      if (person.id === me.id) return jsonResponse(409, { error: 'cannot_change_self' })
      const role = payload['role']
      if (role !== undefined && api.rolesManagedByIdp) return jsonResponse(409, { error: 'role_managed_by_idp' })
      const disabled = payload['disabled']
      const losesAdmin = person.role === 'admin' && ((role !== undefined && role !== 'admin') || disabled === true)
      if (losesAdmin && hasAccessAsAdmin(person) && api.people.filter(hasAccessAsAdmin).length <= 1) {
        return jsonResponse(409, { error: 'last_admin' })
      }
      if (role === 'user' || role === 'admin') person.role = role
      if (disabled === true) person.status = 'disabled'
      if (disabled === false && person.status === 'disabled') person.status = 'active'
      return jsonResponse(200, { user: person })
    }
    if (method === 'POST' && match[2] === '/invite') {
      if (!api.builtInIdp) return jsonResponse(409, { error: 'managed_by_idp' })
      if (person.status !== 'invited') return jsonResponse(409, { error: 'not_invited' })
      const link = issueLink(api, 'invite')
      return jsonResponse(200, { user: person, inviteUrl: link.url, expiresAt: link.expiresAt })
    }
    if (method === 'POST' && match[2] === '/reset-link') {
      if (!api.builtInIdp) return jsonResponse(409, { error: 'managed_by_idp' })
      if (person.id === me.id) return jsonResponse(409, { error: 'cannot_change_self' })
      if (person.status === 'disabled') return jsonResponse(409, { error: 'account_disabled' })
      const link = issueLink(api, 'reset')
      return jsonResponse(200, { resetUrl: link.url, expiresAt: link.expiresAt })
    }
    return undefined
  }

  const account = (): { account: Account } => {
    const user = api.user!
    return {
      account: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        managedByIdp: !api.builtInIdp,
        followUpDigest: api.followUpDigest,
        language: api.language,
      },
    }
  }
  if (path === '/api/v1/account' && method === 'GET') return jsonResponse(200, account())
  if (path === '/api/v1/account' && method === 'PATCH') {
    const rawName = payload['name']
    if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') {
      return jsonResponse(400, { error: 'invalid_name' })
    }
    let email: string | undefined
    if (payload['email'] !== undefined) {
      if (!api.builtInIdp) return jsonResponse(409, { error: 'managed_by_idp' })
      email = typeof payload['email'] === 'string' ? payload['email'].trim().toLowerCase() : ''
      if (!ADDRESS.test(email)) return jsonResponse(400, { error: 'invalid_email' })
      if (payload['currentPassword'] !== api.password) return jsonResponse(400, { error: 'wrong_password' })
      if (api.people.some((person) => person.email === email && person.id !== me.id)) {
        return jsonResponse(409, { error: 'email_taken' })
      }
    }
    const digest = payload['followUpDigest']
    if (digest !== undefined && typeof digest !== 'boolean') return jsonResponse(400, { error: 'invalid_follow_up_digest' })
    if (typeof digest === 'boolean') api.followUpDigest = digest
    if (payload['language'] === null || payload['language'] === 'en' || payload['language'] === 'es') {
      api.language = payload['language']
    }
    const name = rawName === undefined ? me.name : typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : null
    api.user = { ...me, name, email: email ?? me.email }
    const row = api.people.find((person) => person.id === me.id)
    if (row !== undefined) Object.assign(row, { name, email: email ?? me.email })
    return jsonResponse(200, account())
  }
  const secondFactorMatch = /^\/api\/v1\/users\/(\d+)\/second-factor$/.exec(path)
  if (secondFactorMatch !== null && method === 'DELETE') {
    api.secondFactorIds = api.secondFactorIds.filter((id) => id !== Number(secondFactorMatch[1]))
    return new Response(null, { status: 204 })
  }
  if (path.startsWith('/api/v1/account/second-factor') && !api.builtInIdp) {
    return jsonResponse(409, { error: 'managed_by_idp' })
  }
  const factor = api.secondFactor
  const recovery = Array.from({ length: 10 }, (_, index) => `code${index}-xxxxx`)
  if (path === '/api/v1/account/second-factor' && method === 'GET') {
    const { pending: _pending, ...shown } = factor
    return jsonResponse(200, { secondFactor: { ...shown, passkeys: api.passkeys.length } })
  }
  if (path === '/api/v1/account/passkeys' && method === 'GET') return jsonResponse(200, { passkeys: api.passkeys })
  if (path === '/api/v1/account/passkeys/options' && method === 'POST') {
    if (payload['currentPassword'] !== api.password) return jsonResponse(400, { error: 'wrong_password' })
    return jsonResponse(200, {
      options: {
        challenge: 'Y2hhbGxlbmdl',
        rp: { id: 'localhost', name: 'Philo' },
        user: { id: 'dXNlcg', name: 'you@example.com', displayName: 'You' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        timeout: 60000,
        attestation: 'none',
        excludeCredentials: [],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
      },
    })
  }
  if (path === '/api/v1/account/passkeys' && method === 'POST') {
    const first = !factor.totp && api.passkeys.length === 0
    const passkey = {
      id: api.passkeys.length + 1,
      name: String(payload['name']),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    }
    api.passkeys.push(passkey)
    if (first) factor.recoveryCodesLeft = 10
    return jsonResponse(201, { passkey, recoveryCodes: first ? recovery : null })
  }
  const passkeyMatch = /^\/api\/v1\/account\/passkeys\/(\d+)$/.exec(path)
  if (passkeyMatch !== null && method === 'DELETE') {
    api.passkeys = api.passkeys.filter((key) => key.id !== Number(passkeyMatch[1]))
    return new Response(null, { status: 204 })
  }
  if (path === '/api/v1/account/second-factor/totp' && method === 'POST') {
    if (payload['currentPassword'] !== api.password) return jsonResponse(400, { error: 'wrong_password' })
    factor.pending = true
    return jsonResponse(201, {
      totp: { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Philo:you', qrSvg: '<svg aria-label="QR code"></svg>' },
    })
  }
  if (path === '/api/v1/account/second-factor/totp/confirm' && method === 'POST') {
    if (!factor.pending) return jsonResponse(409, { error: 'not_started' })
    if (!fakeCodeOk(payload['code'])) return jsonResponse(400, { error: 'wrong_code' })
    Object.assign(factor, { totp: true, pending: false, recoveryCodesLeft: 10 })
    return jsonResponse(200, { recoveryCodes: recovery })
  }
  if (path === '/api/v1/account/second-factor/recovery-codes' && method === 'POST') {
    if (!fakeCodeOk(payload['code'])) return jsonResponse(400, { error: 'wrong_code' })
    factor.recoveryCodesLeft = 10
    return jsonResponse(200, { recoveryCodes: recovery })
  }
  if (path === '/api/v1/account/second-factor/remove' && method === 'POST') {
    if (factor.required) return jsonResponse(409, { error: 'required' })
    if (!fakeCodeOk(payload['code'])) return jsonResponse(400, { error: 'wrong_code' })
    Object.assign(factor, { totp: false, recoveryCodesLeft: 0 })
    return new Response(null, { status: 204 })
  }
  if (path === '/api/v1/settings/security' && method === 'GET') {
    return jsonResponse(200, { security: { requireSecondFactor: factor.required } })
  }
  if (path === '/api/v1/settings/security' && method === 'PATCH') {
    const required = payload['requireSecondFactor'] === true
    if (required && !factor.totp) return jsonResponse(409, { error: 'enroll_first' })
    factor.required = required
    return jsonResponse(200, { security: { requireSecondFactor: required } })
  }
  if (path === '/api/v1/account/password' && method === 'POST') {
    if (!api.builtInIdp) return jsonResponse(409, { error: 'managed_by_idp' })
    if (payload['currentPassword'] !== api.password) return jsonResponse(400, { error: 'wrong_password' })
    const next = payload['newPassword']
    if (typeof next !== 'string' || next.length < 12) return jsonResponse(400, { error: 'invalid_password' })
    api.password = next
    return new Response(null, { status: 204 })
  }
  return undefined
}

async function handle(
  api: FakeApi,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
  authorization: string | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const idpAnswer = handleIdp(api, method, path, body)
  if (idpAnswer !== undefined) return idpAnswer

  // Bearer-only, as the server is: no token, a stale one, or an expired
  // session all answer the same 401.
  const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1]
  if (api.expired || bearer === undefined || bearer !== api.accessToken) {
    return jsonResponse(401, { error: 'unauthorized' })
  }
  if (method === 'GET' && path === '/api/v1/auth/session') {
    if (api.sessionRefusal !== undefined) return jsonResponse(403, { error: api.sessionRefusal })
    if (api.user === undefined) return jsonResponse(401, { error: 'unauthorized' })
    return jsonResponse(200, { user: api.user })
  }

  const aiAnswer = handleAi(api, method, path, body)
  if (aiAnswer !== undefined) return aiAnswer
  const formAnswer = handleForms(api, method, path, body)
  if (formAnswer !== undefined) return formAnswer
  const csvAnswer = await handleCsv(api, method, path, query, body)
  if (csvAnswer !== undefined) return csvAnswer
  if (method === 'GET' && path === '/api/v1/leads') return jsonResponse(200, listLeads(api, query))
  if (method === 'POST' && path === '/api/v1/leads') return createLead(api, body)
  if (method === 'GET' && path === '/api/v1/events') return changeResponse(api, query, signal)
  const peopleAnswer = handlePeople(api, method, path, body)
  if (peopleAnswer !== undefined) return peopleAnswer
  const webhookAnswer = handleWebhooks(api, method, path, body)
  if (webhookAnswer !== undefined) return webhookAnswer
  const viewAnswer = handleViews(api, method, path, body)
  if (viewAnswer !== undefined) return viewAnswer
  const suppressionAnswer = handleSuppressions(api, method, path, body)
  if (suppressionAnswer !== undefined) return suppressionAnswer
  const pushAnswer = handlePush(api, method, path, body, signal)
  if (pushAnswer !== undefined) return pushAnswer
  const keyAnswer = handleApiKeys(api, method, path, body)
  if (keyAnswer !== undefined) return keyAnswer
  const reportAnswer = handleReport(api, method, path, query)
  if (reportAnswer !== undefined) return reportAnswer
  const checklistAnswer = handleChecklist(api, method, path, body)
  if (checklistAnswer !== undefined) return checklistAnswer
  const conversionAnswer = handleConversions(api, method, path, body)
  if (conversionAnswer !== undefined) return conversionAnswer
  const ruleAnswer = handleRules(api, method, path, body)
  if (ruleAnswer !== undefined) return ruleAnswer
  const fieldAnswer = handleFields(api, method, path, body)
  if (fieldAnswer !== undefined) return fieldAnswer
  const funnelAnswer = handleFunnels(api, method, path, body)
  if (funnelAnswer !== undefined) return funnelAnswer
  const stageAnswer = handleStages(api, method, path, query, body)
  if (stageAnswer !== undefined) return stageAnswer
  const templateAnswer = handleEmailTemplates(api, method, path, query, body)
  if (templateAnswer !== undefined) return templateAnswer
  const settingsAnswer = handleEmailSettings(api, method, path, body)
  if (settingsAnswer !== undefined) return settingsAnswer

  const attachmentAnswer = handleAttachments(api, method, path, query, body)
  if (attachmentAnswer !== undefined) return attachmentAnswer

  const heldFile = /^\/api\/v1\/messages\/(\d+)\/attachments\/(\d+)$/.exec(path)
  if (heldFile !== null && method === 'GET') {
    const file = api.heldAttachments.find((row) => row.messageId === Number(heldFile[1]) && row.id === Number(heldFile[2]))
    return file === undefined ? jsonResponse(404, { error: 'attachment_not_found' }) : new Response(file.data, { status: 200 })
  }
  const imported = /^\/api\/v1\/leads\/(\d+)\/messages\/import$/.exec(path)
  if (imported !== null && method === 'POST') {
    const owner = api.leads.find((row) => row.id === Number(imported[1]))
    if (owner === undefined) return jsonResponse(404, { error: 'not_found' })
    return (body as Blob).text().then((raw) => {
      const emlHeader = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(raw)?.[1]?.trim() ?? ''
      const from = emlHeader('From').replace(/^.*<([^>]+)>.*$/, '$1').toLowerCase()
      if (from === '') return jsonResponse(400, { error: 'invalid_email' })
      const at = new Date().toISOString()
      const message: LeadMessage = {
        id: api.messages.length + 1,
        leadId: owner.id,
        direction: from === owner.email ? 'in' : 'out',
        status: from === owner.email ? 'received' : 'sent',
        kind: 'imported',
        channel: 'email',
        from,
        to: '',
        subject: emlHeader('Subject'),
        bodyText: raw.split(/\r?\n\r?\n/).slice(1).join('\n\n').trim(),
        bodyHtml: null,
        attempts: 0,
        lastError: null,
        auto: false,
        flags: [],
        actor: `user:${TEST_USER.id}`,
        approvedBy: null,
        approvedAt: null,
        draftHash: null,
        createdAt: at,
        sentAt: at,
      }
      api.messages.push(message)
      return jsonResponse(201, { messages: [message], duplicates: 0, dropped: [] })
    })
  }
  if (path === '/api/v1/messages/unmatched' && method === 'GET') {
    const messages = api.messages
      .filter((message) => message.status === 'unmatched')
      .toReversed()
      .map((message) => ({
        ...message,
        suggestedLeadIds: api.leads.filter((lead) => lead.email === message.from).map((lead) => lead.id),
        attachments: api.heldAttachments
          .filter((file) => file.messageId === message.id)
          .map((file) => ({ id: file.id, filename: file.filename, contentType: file.contentType, size: file.size })),
      }))
    return jsonResponse(200, { messages, nextBefore: null })
  }
  if (path === '/api/v1/messages/drafts' && method === 'GET') {
    return jsonResponse(200, { messages: api.messages.filter((message) => message.status === 'draft'), nextBefore: null })
  }
  const draftPath = /^\/api\/v1\/messages\/(\d+)(\/approve)?$/.exec(path)
  const draft = draftPath === null ? undefined : api.messages.find((row) => row.id === Number(draftPath[1]) && row.status === 'draft')
  if (draftPath !== null && draft !== undefined) {
    if (draftPath[2] !== undefined && method === 'POST') {
      const emailHash = (body as { emailHash?: unknown } | undefined)?.emailHash
      if (typeof emailHash !== 'string') return jsonResponse(400, { error: 'invalid_request' })
      if (emailHash !== draft.draftHash) return jsonResponse(409, { error: 'draft_changed' })
      draft.status = 'sent'
      draft.draftHash = null
      draft.approvedBy = `user:${TEST_USER.id}`
      return jsonResponse(200, { message: draft })
    }
    if (draftPath[2] === undefined && method === 'PATCH') {
      const patch = (body ?? {}) as { subject?: string; body?: string }
      if (patch.subject !== undefined) draft.subject = patch.subject
      if (patch.body !== undefined) draft.bodyText = patch.body
      draft.bodyHtml = null
      draft.draftHash = `${draft.subject}\n${draft.bodyText}`
      return jsonResponse(200, { message: draft })
    }
    if (draftPath[2] === undefined && method === 'DELETE') {
      api.messages = api.messages.filter((row) => row !== draft)
      return new Response(null, { status: 204 })
    }
  }
  const queued = /^\/api\/v1\/messages\/(\d+)(\/assign)?$/.exec(path)
  if (queued !== null) {
    const message = api.messages.find((row) => row.id === Number(queued[1]) && row.status === 'unmatched')
    if (message === undefined) return jsonResponse(404, { error: 'message_not_found' })
    if (queued[2] !== undefined && method === 'POST') {
      const leadId = (body as { leadId?: unknown } | undefined)?.leadId
      if (!api.leads.some((lead) => lead.id === leadId)) return jsonResponse(404, { error: 'lead_not_found' })
      message.leadId = leadId as number
      message.status = 'received'
      return jsonResponse(200, { message })
    }
    if (queued[2] === undefined && method === 'DELETE') {
      api.messages = api.messages.filter((row) => row !== message)
      return new Response(null, { status: 204 })
    }
  }

  const sequencePath = /^\/api\/v1\/stages\/(\d+)\/sequence(\/preview)?$/.exec(path)
  if (sequencePath !== null) {
    const stageId = Number(sequencePath[1])
    const current = api.sequences[stageId] ?? { stageId, enabled: false, businessHours: true, steps: [] }
    const input = (body ?? {}) as { enabled?: boolean; businessHours?: boolean; steps?: SequenceStepInput[] }
    const steps = (input.steps ?? current.steps).map((step) => ({
      delayMinutes: step.delayMinutes,
      channel: step.channel ?? 'email',
      subject: step.subject ?? '',
      body: step.body,
      sendMode: step.sendMode ?? 'draft',
      waitForVisit: step.waitForVisit ?? false,
    }))
    if (sequencePath[2] !== undefined && method === 'POST') {
      return jsonResponse(200, {
        steps: steps.map((step) => ({
          subject: step.subject.replaceAll('{{lead.name}}', 'Sample Applicant'),
          body: step.body.replaceAll('{{lead.name}}', 'Sample Applicant'),
          error: null,
        })),
      })
    }
    if (method === 'GET') return jsonResponse(200, { sequence: current })
    if (method === 'PATCH') {
      const bad = steps.findIndex((step) => step.channel === 'email' && step.subject.trim() === '')
      if (bad !== -1) return jsonResponse(400, { error: 'invalid_step', step: bad })
      api.sequences[stageId] = {
        stageId,
        enabled: input.enabled ?? current.enabled,
        businessHours: input.businessHours ?? current.businessHours,
        steps,
      }
      return jsonResponse(200, { sequence: api.sequences[stageId] })
    }
  }
  if (path === '/api/v1/booking-types' && method === 'GET') return jsonResponse(200, { types: api.bookingTypes })
  const typePath = /^\/api\/v1\/booking-types(?:\/(\d+))?$/.exec(path)
  if (typePath !== null) {
    const { caldavUrl, ...input } = (body ?? {}) as Partial<BookingType> & { slug?: string; caldavUrl?: string | null }
    if (input.slug !== undefined && api.bookingTypes.some((type) => type.slug === input.slug && type.id !== Number(typePath[1]))) {
      return jsonResponse(409, { error: 'slug_taken' })
    }
    if (typePath[1] === undefined && method === 'POST') {
      const id = api.bookingTypes.reduce((next, type) => Math.max(next, type.id + 1), 1)
      const type: BookingType = {
        id,
        funnelId: input.funnelId ?? 1,
        slug: input.slug ?? '',
        name: input.name ?? '',
        durationMinutes: input.durationMinutes ?? 30,
        bufferMinutes: input.bufferMinutes ?? 0,
        minNoticeMinutes: input.minNoticeMinutes ?? 240,
        horizonDays: input.horizonDays ?? 30,
        availability: input.availability ?? {},
        location: input.location ?? '',
        hostUserId: input.hostUserId ?? null,
        stageId: input.stageId ?? null,
        caldavSet: typeof caldavUrl === 'string' && caldavUrl !== '',
        enabled: input.enabled ?? true,
        url: `http://localhost:3000/b/${input.slug ?? ''}`,
      }
      api.bookingTypes.push(type)
      return jsonResponse(201, { type })
    }
    const index = api.bookingTypes.findIndex((type) => type.id === Number(typePath[1]))
    if (index === -1) return jsonResponse(404, { error: 'not_found' })
    if (method === 'PATCH') {
      const updated = { ...api.bookingTypes[index]!, ...input } as BookingType
      if (caldavUrl !== undefined) updated.caldavSet = caldavUrl !== null && caldavUrl !== ''
      updated.url = `http://localhost:3000/b/${updated.slug}`
      api.bookingTypes[index] = updated
      return jsonResponse(200, { type: updated })
    }
    if (method === 'DELETE') {
      api.bookingTypes.splice(index, 1)
      return new Response(null, { status: 204 })
    }
  }
  const leadBookingsPath = /^\/api\/v1\/leads\/(\d+)\/(bookings|booking-links)$/.exec(path)
  if (leadBookingsPath !== null && method === 'GET') {
    const leadId = Number(leadBookingsPath[1])
    return leadBookingsPath[2] === 'bookings'
      ? jsonResponse(200, { bookings: api.leadBookings[leadId] ?? [] })
      : jsonResponse(200, { links: api.leadBookingLinks[leadId] ?? [] })
  }
  const cancelPath = /^\/api\/v1\/bookings\/(\d+)\/cancel$/.exec(path)
  if (cancelPath !== null && method === 'POST') {
    for (const list of Object.values(api.leadBookings)) {
      const booking = list.find((row) => row.id === Number(cancelPath[1]))
      if (booking === undefined) continue
      if (booking.status === 'cancelled') return jsonResponse(409, { error: 'already_cancelled' })
      booking.status = 'cancelled'
      booking.cancelledAt = '2026-12-22T12:00:00.000Z'
      return jsonResponse(200, { booking: { ...booking } })
    }
    return jsonResponse(404, { error: 'not_found' })
  }
  const leadSequencePath = /^\/api\/v1\/leads\/(\d+)\/sequence(\/stop)?$/.exec(path)
  if (leadSequencePath !== null) {
    const leadId = Number(leadSequencePath[1])
    const run = api.leadRuns[leadId]
    if (leadSequencePath[2] !== undefined && method === 'POST' && run !== undefined && run.status === 'active') {
      api.leadRuns[leadId] = { ...run, status: 'stopped', stopReason: 'stopped_by_person', nextAt: null }
    }
    return jsonResponse(200, { run: api.leadRuns[leadId] ?? null })
  }
  if (/^\/api\/v1\/leads\/\d+\/channels$/.test(path) && method === 'GET') {
    return jsonResponse(200, { channels: api.leadChannels })
  }
  if (/^\/api\/v1\/leads\/\d+\/channels\/telegram\/start-link$/.test(path) && method === 'POST') {
    return jsonResponse(200, { link: 'https://t.me/example_jobs_bot?start=abcdefghjk' })
  }
  if (/^\/api\/v1\/leads\/\d+\/channels\/[\w-]+\/address$/.test(path) && method === 'POST') {
    const channel = path.split('/')[6]!
    const address = String((body as { address?: unknown } | undefined)?.address ?? '')
    api.leadChannels = api.leadChannels.map((entry) => (entry.channel === channel ? { ...entry, address } : entry))
    return jsonResponse(200, { channel: api.leadChannels.find((entry) => entry.channel === channel) })
  }
  if (path === '/api/v1/settings/gateway' && method === 'GET') return jsonResponse(200, { gateway: api.gateway })
  if (path === '/api/v1/settings/gateway' && method === 'PATCH') {
    const url = (body as { url?: unknown } | undefined)?.url
    if (url === null) {
      api.gateway = { connected: false, url: null, inboundUrl: null }
      return jsonResponse(200, { gateway: api.gateway })
    }
    const fresh = !api.gateway.connected
    api.gateway = { connected: true, url: String(url), inboundUrl: 'https://crm.example.com/api/channels/webhook/k3y' }
    return jsonResponse(200, { gateway: api.gateway, ...(fresh ? { secret: 'shown-once-secret' } : {}) })
  }
  if (path === '/api/v1/settings/portal' && method === 'GET') return jsonResponse(200, { portal: api.portal })
  if (path === '/api/v1/settings/portal' && method === 'PATCH') {
    const input = (body ?? {}) as Partial<PortalSettings>
    if (input.linkDays !== undefined && (input.linkDays < 1 || input.linkDays > 365)) {
      return jsonResponse(400, { error: 'invalid_link_days' })
    }
    api.portal = { ...api.portal, ...input }
    return jsonResponse(200, { portal: api.portal })
  }
  const portalPath = /^\/api\/v1\/leads\/(\d+)\/portal-link$/.exec(path)
  if (portalPath !== null) {
    const leadId = Number(portalPath[1])
    if (method === 'GET') return jsonResponse(200, { portal: { enabled: api.portal.enabled, link: api.portalLinks[leadId] ?? null } })
    if (method === 'POST') {
      if (!api.portal.enabled) return jsonResponse(409, { error: 'portal_off' })
      const link = { url: `http://localhost:3000/p/link-${leadId}-${Object.keys(api.portalLinks).length + 1}`, expiresAt: '2027-01-31T12:00:00.000Z', lastUsedAt: null }
      api.portalLinks[leadId] = link
      return jsonResponse(201, { portal: { enabled: true, link } })
    }
    if (method === 'DELETE') {
      delete api.portalLinks[leadId]
      return new Response(null, { status: 204 })
    }
  }
  if (path === '/api/v1/settings/tracking' && method === 'GET') return jsonResponse(200, { tracking: api.tracking })
  if (path === '/api/v1/settings/tracking' && method === 'PATCH') {
    const input = (body ?? {}) as Partial<TrackingSettings>
    const origins = (input.origins ?? api.tracking.origins).map((origin) => {
      try {
        return new URL(origin).origin
      } catch {
        return undefined
      }
    })
    if (origins.some((origin) => origin === undefined || origin === 'null')) return jsonResponse(400, { error: 'invalid_origins' })
    api.tracking = { ...api.tracking, ...input, origins: origins as string[] }
    return jsonResponse(200, { tracking: api.tracking })
  }
  if (path === '/api/v1/desk' && method === 'GET') return jsonResponse(200, api.desk)
  if (path === '/api/v1/desk/events' && method === 'GET') {
    return eventStream(signal, (send) => {
      api.deskStreams.push(send)
      return () => {
        api.deskStreams = api.deskStreams.filter((open) => open !== send)
      }
    })
  }
  const deskAction = /^\/api\/v1\/desk\/(lead|chat)\/(\d+)\/(claim|release|typing)$/.exec(path)
  if (deskAction !== null && method === 'POST') {
    const key = `${deskAction[1]}:${deskAction[2]}`
    const item = api.desk.items.find((one) => one.key === key)
    if (deskAction[3] === 'typing') return new Response(null, { status: 204 })
    if (item === undefined) return jsonResponse(404, { error: 'not_found' })
    if (deskAction[3] === 'release') {
      item.claim = null
      return new Response(null, { status: 204 })
    }
    item.claim = { userId: api.user?.id ?? 0, name: api.user?.name ?? 'You', at: new Date().toISOString() }
    return jsonResponse(200, { claim: item.claim })
  }
  const chatPath = /^\/api\/v1\/chats\/(\d+)(\/events|\/messages|\/typing|\/close|\/suggest)?$/.exec(path)
  if (chatPath !== null) {
    const chatId = Number(chatPath[1])
    const held = api.chats[chatId]
    if (held === undefined) return jsonResponse(404, { error: 'not_found' })
    if (chatPath[2] === undefined && method === 'GET') return jsonResponse(200, held)
    if (chatPath[2] === '/events' && method === 'GET') {
      return eventStream(signal, (send) => {
        const list = (api.chatStreams[chatId] ??= [])
        list.push(send)
        return () => {
          api.chatStreams[chatId] = (api.chatStreams[chatId] ?? []).filter((open) => open !== send)
        }
      })
    }
    if (chatPath[2] === '/messages' && method === 'POST') {
      const text = String((body as { text?: unknown } | undefined)?.text ?? '')
      api.chatReplies.push({ chatId, text })
      return jsonResponse(201, { message: { id: `w${api.chatReplies.length + 100}`, status: 'sent' } })
    }
    if (chatPath[2] === '/typing' && method === 'POST') return new Response(null, { status: 204 })
    if (chatPath[2] === '/suggest' && method === 'POST') return jsonResponse(200, { text: 'Our hours are 9 to 5.' })
    if (chatPath[2] === '/close' && method === 'POST') {
      api.closedChats.push(chatId)
      api.desk.items = api.desk.items.filter((one) => one.key !== `chat:${chatId}`)
      return new Response(null, { status: 204 })
    }
  }
  if (path === '/api/v1/saved-replies' && method === 'GET') return jsonResponse(200, { replies: api.savedReplies })
  if (path === '/api/v1/saved-replies' && method === 'POST') {
    const input = (body ?? {}) as { title?: string; body?: string }
    if ((input.title ?? '').trim() === '') return jsonResponse(400, { error: 'invalid_title' })
    const reply = { id: api.savedReplies.length + 1, title: input.title!, body: input.body ?? '', updatedAt: new Date().toISOString() }
    api.savedReplies.push(reply)
    return jsonResponse(201, { reply })
  }
  const replyPath = /^\/api\/v1\/saved-replies\/(\d+)(\/render)?$/.exec(path)
  if (replyPath !== null) {
    const reply = api.savedReplies.find((one) => one.id === Number(replyPath[1]))
    if (reply === undefined) return jsonResponse(404, { error: 'not_found' })
    if (replyPath[2] === '/render' && method === 'POST') {
      const leadId = (body as { leadId?: number } | undefined)?.leadId
      const name = leadId === undefined ? '' : (api.leads.find((lead) => lead.id === leadId)?.name ?? '')
      return jsonResponse(200, { text: reply.body.replaceAll('{{lead.name}}', name) })
    }
    if (method === 'PATCH') {
      Object.assign(reply, body as object)
      return jsonResponse(200, { reply })
    }
    if (method === 'DELETE') {
      api.savedReplies = api.savedReplies.filter((one) => one !== reply)
      return new Response(null, { status: 204 })
    }
  }
  if (path === '/api/v1/audit' && method === 'GET') {
    return jsonResponse(200, {
      entries: [
        {
          id: 2,
          at: '2026-03-01T03:00:00.000Z',
          userId: TEST_USER.id,
          userName: 'Admin',
          actor: 'api_key:3',
          action: 'PATCH /settings/backups',
          target: null,
          fields: ['hour', 'keep'],
        },
        {
          id: 1,
          at: '2026-02-28T03:00:00.000Z',
          userId: TEST_USER.id,
          userName: 'Admin',
          actor: `user:${TEST_USER.id}`,
          action: 'DELETE /stages/:id',
          target: 'stages 4',
          fields: [],
        },
      ],
    })
  }
  if (path === '/api/v1/settings/status' && method === 'GET') {
    return jsonResponse(200, {
      status: {
        version: '0.12.0',
        database: 'sqlite',
        files: 'disk',
        migrations: { applied: 46, known: 46 },
        backups: { target: api.backups.target, last: api.backups.last },
        jobs: [{ label: 'stage rules: sweep', at: '2026-03-01T03:00:00.000Z', failed: 0 }],
        update: { checked: true, latest: '0.13.0', available: true, checkedAt: '2026-03-01T03:00:00.000Z' },
      },
    })
  }
  if (path === '/api/v1/settings/backups' && method === 'GET') return jsonResponse(200, { backups: api.backups })
  if (path === '/api/v1/settings/backups' && method === 'PATCH') {
    const input = (body ?? {}) as Partial<BackupSettings>
    if (typeof input.hour === 'number' && (input.hour < 0 || input.hour > 23)) return jsonResponse(400, { error: 'invalid_hour' })
    if (typeof input.keep === 'number' && (input.keep < 1 || input.keep > 90)) return jsonResponse(400, { error: 'invalid_keep' })
    api.backups = { ...api.backups, ...input }
    return jsonResponse(200, { backups: api.backups })
  }
  if (path === '/api/v1/settings/backups/run' && method === 'POST') {
    if (api.backups.target === null) return jsonResponse(409, { error: 'no_target' })
    const name = 'philo-20260301-030000Z.philo.gz'
    api.backups = {
      ...api.backups,
      last: { at: '2026-03-01T03:00:00.000Z', ok: true, name, size: 2048, rows: 10, files: 0, scheduled: false },
      held: [{ name, size: 2048, at: '2026-03-01T03:00:00.000Z' }, ...api.backups.held],
    }
    return jsonResponse(202, { backups: api.backups })
  }
  if (path === '/api/v1/settings/chat' && method === 'GET') return jsonResponse(200, { chat: api.chat })
  if (path === '/api/v1/settings/chat' && method === 'PATCH') {
    const input = (body ?? {}) as Partial<ChatSettings>
    if (typeof input.greeting === 'string' && input.greeting.length > 300) return jsonResponse(400, { error: 'invalid_greeting' })
    api.chat = { ...api.chat, ...input }
    return jsonResponse(200, { chat: api.chat })
  }
  const visitsPath = /^\/api\/v1\/leads\/(\d+)\/visits$/.exec(path)
  if (visitsPath !== null && method === 'GET') return jsonResponse(200, { visits: api.leadVisits[Number(visitsPath[1])] ?? [] })
  if (path === '/api/v1/settings/telegram' && method === 'GET') return jsonResponse(200, { telegram: api.telegram })
  if (path === '/api/v1/settings/telegram' && method === 'PATCH') {
    const token = (body as { botToken?: unknown } | undefined)?.botToken
    if (token === null) api.telegram = { connected: false, botUsername: null }
    else if (token === 'bad') return jsonResponse(422, { error: 'token_refused' })
    else api.telegram = { connected: true, botUsername: 'example_jobs_bot' }
    return jsonResponse(200, { telegram: api.telegram })
  }
  const thread = /^\/api\/v1\/leads\/(\d+)\/messages$/.exec(path)
  if (thread !== null) {
    const owner = api.leads.find((row) => row.id === Number(thread[1]))
    if (owner === undefined) return jsonResponse(404, { error: 'not_found' })
    if (method === 'GET') {
      const messages = api.messages.filter((message) => message.leadId === owner.id).toReversed()
      return jsonResponse(200, { messages, nextBefore: null })
    }
    if (method === 'POST') {
      const payload = (body ?? {}) as Record<string, unknown>
      const subject = typeof payload['subject'] === 'string' ? payload['subject'].trim() : ''
      const text = typeof payload['body'] === 'string' ? payload['body'] : ''
      // ADR-0034: a chat goes to the lead's identity on the channel.
      const channel = typeof payload['channel'] === 'string' ? payload['channel'] : 'email'
      if (channel !== 'email') {
        const on = api.leadChannels.find((entry) => entry.channel === channel)
        if (on === undefined || on.address === null) return jsonResponse(409, { error: 'not_on_channel' })
        if (on.optedOut) return jsonResponse(409, { error: 'opted_out' })
        if (text.trim() === '') return jsonResponse(400, { error: 'invalid_body' })
        const now = new Date().toISOString()
        const chat: LeadMessage = {
          id: api.messages.length + 1,
          leadId: owner.id,
          direction: 'out',
          status: 'sent',
          kind: 'composed',
          channel,
          from: channel,
          to: on.address,
          subject: '',
          bodyText: text,
          bodyHtml: null,
          attempts: 1,
          lastError: null,
          auto: false,
          flags: [],
          actor: `user:${TEST_USER.id}`,
          approvedBy: null,
          approvedAt: null,
          draftHash: null,
          createdAt: now,
          sentAt: now,
        }
        api.messages.push(chat)
        return jsonResponse(201, { message: chat })
      }
      if (subject === '') return jsonResponse(400, { error: 'invalid_subject' })
      if (text.trim() === '') return jsonResponse(400, { error: 'invalid_body' })
      if (owner.email === null) return jsonResponse(422, { error: 'no_email' })
      const now = new Date().toISOString()
      const message: LeadMessage = {
        id: api.messages.length + 1,
        leadId: owner.id,
        direction: 'out',
        status: 'sent',
        kind: 'composed',
        channel: 'email',
        from: 'no-reply@example.com',
        to: owner.email,
        subject,
        bodyText: text,
        bodyHtml: null,
        attempts: 1,
        lastError: null,
        auto: false,
        flags: [],
        actor: `user:${TEST_USER.id}`,
        approvedBy: null,
        approvedAt: null,
        draftHash: null,
        createdAt: now,
        sentAt: now,
      }
      // Approve before send — ADR-0019: the PWA is a person, so only `everyone` holds its mail.
      const held = payload['draft'] === true || api.funnels.find((funnel) => funnel.id === owner.funnelId)?.approval === 'everyone'
      if (held) {
        const saved: LeadMessage = { ...message, status: 'draft', attempts: 0, sentAt: null, draftHash: `${subject}\n${text}` }
        api.messages.push(saved)
        pushEvent(owner, { type: 'message_drafted', payload: { messageId: saved.id, direction: 'out', kind: 'composed' }, actor: saved.actor })
        return jsonResponse(201, { message: saved })
      }
      api.messages.push(message)
      pushEvent(owner, { type: 'message_sent', payload: { messageId: message.id, direction: 'out', kind: 'composed' }, actor: message.actor })
      return jsonResponse(201, { message: { ...message, status: 'queued', sentAt: null } })
    }
  }

  if (method === 'POST' && (path === '/api/v1/leads/bulk/preview' || path === '/api/v1/leads/bulk')) {
    return handleBulk(api, path.endsWith('/preview'), (body ?? {}) as Record<string, unknown>)
  }

  const offer = /^\/api\/v1\/leads\/(\d+)\/stage-email\/(\d+)$/.exec(path)
  if (method === 'GET' && offer !== null) {
    const offered = api.leads.find((row) => row.id === Number(offer[1]))
    if (offered === undefined) return jsonResponse(404, { error: 'not_found' })
    return jsonResponse(200, stageEmailOffer(api, offered, Number(offer[2])))
  }

  const match = /^\/api\/v1\/leads\/(\d+)(\/[a-z-]+)?$/.exec(path)
  const lead = match?.[1] === undefined ? undefined : api.leads.find((row) => row.id === Number(match[1]))
  if (match === null) return jsonResponse(404, { error: 'not_found' })
  if (lead === undefined) return jsonResponse(404, { error: 'not_found' })

  const action = match[2]
  lead.checklistStatus = checklistStatusOf(api, lead)
  if (method === 'GET' && action === undefined) {
    // The repeat-applicant hint — DESIGN.md: same email, or the same last ten digits.
    const related = api.leads
      .filter((other) => other !== lead && !other.isSpam)
      .map((other) => ({
        other,
        matchedOn: [
          ...(lead.email !== null && other.email === lead.email ? (['email'] as const) : []),
          ...(phoneDigits(lead.phone) !== null && phoneDigits(other.phone) === phoneDigits(lead.phone) ? (['phone'] as const) : []),
        ],
      }))
      .filter((entry) => entry.matchedOn.length > 0)
      .map(({ other, matchedOn }) => ({
        id: other.id,
        name: other.name,
        funnelId: other.funnelId,
        funnelName: api.funnels.find((funnel) => funnel.id === other.funnelId)?.name ?? 'Funnel',
        stageId: other.stageId,
        stageName: other.stageName,
        createdAt: other.createdAt,
        matchedOn: [...matchedOn],
      }))
    return jsonResponse(200, { lead: { ...lead, related } })
  }
  if (method === 'DELETE' && action === undefined) {
    api.leads = api.leads.filter((row) => row !== lead)
    return new Response(null, { status: 204 })
  }

  const payload = (body ?? {}) as Record<string, unknown>
  if (method === 'PATCH' && action === undefined) {
    // Refused before anything is written, as the server's one transaction is.
    const checklistPatch = (payload['checklist'] ?? {}) as Record<string, { result: ChecklistResult; answer?: string | null } | null>
    const items = api.checklistItems.filter((item) => item.funnelId === lead.funnelId)
    for (const [key, entry] of Object.entries(checklistPatch)) {
      if (entry !== null && !items.some((item) => item.key === key)) {
        return jsonResponse(422, { error: 'invalid_checklist_item', key })
      }
    }
    const patch = (payload['details'] ?? {}) as Record<string, unknown>
    const details = new Map(Object.entries(lead.details))
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) details.delete(key)
      else details.set(key, value)
    }
    lead.details = Object.fromEntries(details)
    const keys = Object.keys(patch).toSorted()
    if (keys.length > 0) pushEvent(lead, { type: 'details_changed', payload: { keys }, actor: `user:${TEST_USER.id}` })
    const valuePatch = (payload['fieldValues'] ?? {}) as Record<string, unknown>
    const defined = api.fields.filter((field) => field.funnelId === lead.funnelId)
    for (const [key, value] of Object.entries(valuePatch)) {
      if (value !== null && !defined.some((field) => field.key === key)) {
        return jsonResponse(422, { error: 'invalid_field_value', key })
      }
    }
    const values = new Map(Object.entries(lead.fieldValues))
    for (const [key, value] of Object.entries(valuePatch)) {
      if (value === null) values.delete(key)
      else values.set(key, value)
    }
    lead.fieldValues = Object.fromEntries(values)
    const valueKeys = Object.keys(valuePatch).toSorted()
    lead.fieldIssues = lead.fieldIssues.filter((key) => !valueKeys.includes(key))
    if (valueKeys.length > 0) {
      pushEvent(lead, { type: 'fields_changed', payload: { keys: valueKeys }, actor: `user:${TEST_USER.id}` })
    }
    const results = new Map(Object.entries(lead.checklist))
    for (const [key, entry] of Object.entries(checklistPatch).toSorted(([a], [b]) => a.localeCompare(b))) {
      const before = results.get(key)
      if (entry === null) {
        if (before === undefined) continue
        results.delete(key)
        pushEvent(lead, { type: 'checklist_updated', payload: { key, from: before.result, to: null }, actor: `user:${TEST_USER.id}` })
        continue
      }
      const answer = entry.answer === undefined ? (before?.answer ?? null) : entry.answer?.trim() || null
      if (before?.result === entry.result && before.answer === answer) continue
      results.set(key, { result: entry.result, answer, at: new Date().toISOString(), by: `user:${TEST_USER.id}` })
      pushEvent(lead, {
        type: 'checklist_updated',
        payload: { key, from: before?.result ?? null, to: entry.result },
        actor: `user:${TEST_USER.id}`,
      })
    }
    lead.checklist = Object.fromEntries(results)
    lead.checklistStatus = checklistStatusOf(api, lead)
    applyNextStep(lead, payload['nextStep'])
    return jsonResponse(200, { lead })
  }
  if (method === 'POST' && action === '/notes') {
    const note = payload['note']
    if (typeof note !== 'string' || note.trim() === '') return jsonResponse(400, { error: 'invalid_note' })
    const contact = payload['contact']
    if (contact === undefined) {
      pushEvent(lead, { type: 'note_added', payload: { note }, actor: `user:${TEST_USER.id}` })
      return jsonResponse(200, { lead })
    }
    const requested = payload['contactedAt']
    const contactedAt = typeof requested === 'string' ? new Date(requested).toISOString() : new Date().toISOString()
    if (Date.parse(contactedAt) > Date.now() + 60_000) return jsonResponse(400, { error: 'invalid_contacted_at' })
    pushEvent(lead, { type: 'note_added', payload: { note, contact, contactedAt }, actor: `user:${TEST_USER.id}` })
    if (lead.lastContactAt === null || contactedAt > lead.lastContactAt) lead.lastContactAt = contactedAt
    applyNextStep(lead, payload['nextStep'])
    return jsonResponse(200, { lead })
  }
  if (method === 'POST' && action === '/stage') {
    const stage = api.stages.find((row) => row.id === payload['stageId'])
    if (stage === undefined) return jsonResponse(422, { error: 'invalid_stage' })
    if (payload['sendEmail'] === true && typeof payload['emailHash'] === 'string') {
      const offered = stageEmailOffer(api, lead, stage.id)
      if (offered.email?.hash !== payload['emailHash']) return jsonResponse(409, { error: 'stage_email_changed' })
    }
    const moved = lead.stageId !== stage.id
    pushEvent(lead, {
      type: 'stage_changed',
      payload: { from: { id: lead.stageId, name: lead.stageName }, to: { id: stage.id, name: stage.name } },
      actor: `user:${TEST_USER.id}`,
    })
    lead.stageId = stage.id
    lead.stageName = stage.name
    lead.funnelId = funnelOfStage(stage)
    if (payload['sendEmail'] !== true) {
      return jsonResponse(200, { lead, stageEmail: { status: 'not_sent', reason: 'not_requested' } })
    }
    if (!moved) return jsonResponse(200, { lead, stageEmail: { status: 'not_sent', reason: 'unchanged' } })
    const offered = stageEmailOffer(api, lead, stage.id)
    if (offered.email === null) {
      return jsonResponse(200, { lead, stageEmail: { status: 'not_sent', reason: offered.reason } })
    }
    api.stageEmailsSent.push({ leadId: lead.id, stageId: stage.id, to: offered.email.to })
    return jsonResponse(200, { lead, stageEmail: { status: 'sending', to: offered.email.to } })
  }
  if (method === 'POST' && action === '/not-spam') {
    if (lead.isSpam) {
      lead.isSpam = false
      pushEvent(lead, {
        type: 'note_added',
        payload: { note: 'Marked as not spam.', system: true },
        actor: `user:${TEST_USER.id}`,
      })
    }
    return jsonResponse(200, { lead })
  }

  return jsonResponse(404, { error: 'not_found' })
}

let nextAttachmentId = 500

/**
 * The file routes. Bytes are kept as the Blob the client sent, so a download
 * test gets back exactly what was uploaded.
 */
function handleAttachments(
  api: FakeApi,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
): Response | Promise<Response> | undefined {
  const match = /^\/api\/v1\/leads\/(\d+)\/attachments(?:\/(\d+))?$/.exec(path)
  if (match === null) return undefined
  const lead = api.leads.find((row) => row.id === Number(match[1]))
  if (lead === undefined) return jsonResponse(404, { error: 'not_found' })
  const actor = `user:${TEST_USER.id}`

  if (method === 'POST' && match[2] === undefined) {
    const file = body as Blob
    nextAttachmentId += 1
    const filename = query.get('filename') ?? ''
    api.files.set(nextAttachmentId, file)
    lead.attachments.push({
      id: nextAttachmentId,
      filename,
      contentType: file.type,
      size: file.size,
      sha256: 'f'.repeat(64),
      actor,
      createdAt: new Date().toISOString(),
    })
    pushEvent(lead, { type: 'attachment_added', payload: { attachmentId: nextAttachmentId, filename, size: file.size }, actor })
    return jsonResponse(201, { lead })
  }

  const attachment = lead.attachments.find((row) => row.id === Number(match[2]))
  if (attachment === undefined) return jsonResponse(404, { error: 'attachment_not_found' })
  // Read out first: jsdom's Blob is not one the runtime's Response can consume.
  if (method === 'GET') return api.files.get(attachment.id)!.arrayBuffer().then((bytes) => new Response(bytes))
  if (method === 'DELETE') {
    lead.attachments = lead.attachments.filter((row) => row.id !== attachment.id)
    api.files.delete(attachment.id)
    pushEvent(lead, {
      type: 'attachment_removed',
      payload: { attachmentId: attachment.id, filename: attachment.filename, size: attachment.size },
      actor,
    })
    return jsonResponse(200, { lead })
  }
  return undefined
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  const headers = init?.headers
  if (headers === undefined) return undefined
  const entries = headers instanceof Headers ? [...headers] : Object.entries(headers as Record<string, string>)
  return entries.find(([key]) => key.toLowerCase() === name)?.[1]
}

/**
 * Signed in by default, as most screens are tested: the client already holds a
 * valid token, and a refresh token waits in storage for an `<App />` that boots
 * from scratch. `signedIn: false` starts from a browser that has never signed in.
 */
/** The IdP's endpoints take a form, the API takes JSON — except a file upload. */
function parseBody(body: unknown, contentType: string | undefined): unknown {
  if (body instanceof Blob) return body
  if (typeof body !== 'string') return undefined
  return contentType === 'application/x-www-form-urlencoded' ? new URLSearchParams(body) : JSON.parse(body)
}

export function installFakeApi(overrides: Partial<FakeApi> & { signedIn?: boolean } = {}): FakeApi {
  const { signedIn = true, ...rest } = overrides
  const api: FakeApi = {
    signIn: { scope: 'openid operator', resource: [] },
    web: { hostScriptUrl: null, hostConfig: {}, hostTokenResources: [] },
    user: TEST_USER,
    accessToken: undefined,
    refreshToken: undefined,
    authorizations: new Map(),
    revoked: [],
    endSessionEndpoint: undefined,
    idToken: undefined,
    stages: TEST_STAGES,
    leads: [],
    funnels: TEST_FUNNELS,
    funnelTemplates: {},
    fields: [],
    checklistItems: [],
    rules: [],
    conversions: [],
    conversionSecrets: {},
    googleAuthorizations: 0,
    conversionTestResult: { at: '2026-07-01T12:00:00.000Z', status: 200, ok: true, error: null },
    expired: false,
    hold: undefined,
    offline: undefined,
    emailSettings: TEST_EMAIL_SETTINGS,
    testEmailFailure: undefined,
    testEmailsSent: [],
    emailTemplates: TEST_EMAIL_TEMPLATES,
    templateEmailsSent: [],
    stageEmailsSent: [],
    messages: [],
    heldAttachments: [],
    apiKeys: TEST_API_KEYS,
    apiKeySecrets: [],
    vapidPublicKey: TEST_VAPID_PUBLIC_KEY,
    pushSubscriptions: [],
    files: new Map(),
    liveNotifications: [],
    changeStreams: [],
    webhooks: [],
    suppressions: [],
    views: [],
    reportPatch: undefined,
    formDefinitions: {},
    aiLocked: false,
    aiSettings: { enabled: false, baseUrl: '', model: '', dailyLimit: 500, usedToday: 0 },
    leadChannels: [],
    telegram: { connected: false, botUsername: null },
    gateway: { connected: false, url: null, inboundUrl: null },
    sequences: {},
    leadRuns: {},
    bookingTypes: [],
    leadBookings: {},
    leadBookingLinks: {},
    tracking: { enabled: false, origins: [], retentionDays: 30, scriptTag: '<script src="http://localhost:3000/t.js" async></script>' },
    portal: { enabled: false, linkDays: 30 },
    portalLinks: {},
    backups: {
      enabled: false,
      hour: 3,
      keep: 7,
      target: '/data/backups',
      running: false,
      last: null,
      held: [],
      listError: null,
    },
    chat: {
      enabled: false,
      origins: [],
      greeting: '',
      askContact: 'after_first',
      retentionDays: 7,
      answerPolicy: 'people',
      aiNotes: '',
      scriptTag: '<script src="http://localhost:3000/chat.js" async></script>',
    },
    desk: { items: [], people: [] },
    deskStreams: [],
    chats: {},
    chatStreams: {},
    chatReplies: [],
    closedChats: [],
    savedReplies: [],
    leadVisits: {},
    aiApiKey: '',
    aiBriefs: {},
    aiFieldsAnswer: { status: 200, body: { suggestions: [] } },
    aiNextStepAnswer: { status: 200, body: { suggestion: null } },
    aiSearchAnswer: { status: 200, body: { query: '' } },
    aiBriefAnswer: {
      status: 200,
      body: { brief: { text: '- Applied this week.\n- No call yet.', model: 'm', createdAt: '2026-07-02T12:00:00.000Z', stale: false } },
    },
    aiTestAnswer: { status: 200, body: { ok: true, answer: 'Hello!' } },
    webhookTestResult: { at: '2026-07-01T12:00:00.000Z', status: 200, ok: true, error: null },
    people: TEST_PEOPLE,
    builtInIdp: true,
    rolesManagedByIdp: false,
    password: TEST_PASSWORD,
    secondFactor: { totp: false, recoveryCodesLeft: 0, required: false, pending: false },
    passkeys: [],
    secondFactorIds: [],
    links: [],
    timezone: 'UTC',
    digestHour: 8,
    followUpDigest: true,
    language: null,
    calls: [],
    ...rest,
  }
  // Owned outright: the funnel, settings and template handlers mutate in place,
  // and each default is one object shared by every test in the run.
  api.stages = structuredClone(api.stages)
  api.funnels = structuredClone(api.funnels)
  api.funnelTemplates = structuredClone(api.funnelTemplates)
  api.fields = structuredClone(api.fields)
  api.checklistItems = structuredClone(api.checklistItems)
  api.emailSettings = structuredClone(api.emailSettings)
  api.emailTemplates = structuredClone(api.emailTemplates)
  api.apiKeys = structuredClone(api.apiKeys)
  api.people = structuredClone(api.people)

  const tokens = signedIn ? issueTokens(api) : undefined
  setAccessTokenSource(tokens === undefined ? undefined : () => api.accessToken)
  try {
    if (tokens === undefined) window.localStorage.removeItem(REFRESH_TOKEN_KEY)
    else window.localStorage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken)
    window.sessionStorage.clear()
    window.localStorage.removeItem('philo.funnel')
  } catch {
    // A test that made storage throw gets a browser that remembers nothing.
  }

  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), TEST_ISSUER)
    const method = init?.method ?? 'GET'
    const contentType = headerOf(init, 'content-type')
    api.calls.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body: parseBody(init?.body, contentType),
      contentType,
      authorization: headerOf(init, 'authorization'),
    })
    if (api.offline?.test(url.pathname) === true) throw new TypeError('Failed to fetch')
    if (api.hold !== undefined) await api.hold
    const call = api.calls.at(-1)
    return handle(api, method, url.pathname, url.searchParams, call?.body, call?.authorization, init?.signal ?? undefined)
  })

  return api
}

/** The fake's authenticator code and recovery code. */
function fakeCodeOk(code: unknown): boolean {
  return code === '123456' || code === 'aaaaa-bbbbb'
}
