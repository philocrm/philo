import { enterStageInTx } from '../sequences/runs.ts'
import { joinVisitor, VISITOR_FIELD } from '../tracking/service.ts'
import { phoneKey } from '../leads/phone-key.ts'
import { asc, eq } from 'drizzle-orm'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { clientKey } from '../client-key.ts'
import type { Executor } from '../db/transaction.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { intakeForms, leadEvents, leads, stages } from '../db/schema.ts'
import { defaultFunnelId } from '../funnels/service.ts'
import { fieldsOf, intakeFieldValues } from '../fields/service.ts'
import { notifyLeadCreated, type CreatedLead, type LeadCreatedHook } from '../notify.ts'
import { urlUnder } from '../trim-slashes.ts'
import { extractAttribution } from './attribution.ts'
import { MAX_FORM_FILES, type FormDefinition } from '../forms/definition.ts'
import { answerWithPage, answerWithThanks, carriedFrom } from '../forms/public.ts'
import { readDefinition } from '../forms/service.ts'
import { readSubmission, type UploadedFile } from '../forms/submission.ts'
import { readEmailSettings } from '../email/settings.ts'
import { translator } from '../i18n/catalog.ts'
import { checkFormToken, tokenSecret } from '../forms/token.ts'
import { addAttachment, MAX_ATTACHMENT_BYTES, type AttachmentQuota } from '../leads/attachments.ts'
import { DedupeWindow } from './dedupe.ts'
import { CREATED_VIA_INTAKE } from '../leads/service.ts'
import { TokenBucket, type TokenBucketOptions } from './rate-limit.ts'
import {
  isContactable,
  isWithinDepthLimit,
  mapSubmission,
  parseFormEncoded,
  submissionHash,
  type Submission,
} from './payload.ts'

/**
 * Ceiling on an intake body. Unauthenticated and cross-origin by design, so
 * something has to bound what a stranger can make the server buffer; a form with
 * a hundred fields is still orders of magnitude under this.
 */
export const MAX_INTAKE_BODY_BYTES = 32 * 1024

/**
 * Ceiling on a post to a form Philo serves, which may carry files — ADR-0032:
 * its most files at their largest, and room for the answers.
 */
export const MAX_PAGE_BODY_BYTES = MAX_FORM_FILES * MAX_ATTACHMENT_BYTES + 256 * 1024

/** Submissions a single source can burst before the refill rate governs. */
export const INTAKE_BURST = 20
/**
 * Sustained submissions per second once that burst is spent — ten a minute. A
 * form on one business's website that is taking more than that, minute after
 * minute, is not taking applications.
 */
export const INTAKE_REFILL_PER_SECOND = 1 / 6

/** DESIGN.md (Intake endpoint): "an identical submission within ~10 minutes". */
export const DEDUPE_WINDOW_MS = 10 * 60 * 1000

/** How long a browser may cache the preflight answer. */
const PREFLIGHT_MAX_AGE_SECONDS = 600

export interface IntakeDeps {
  /** The tenant leads are filed in — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  /**
   * Fired once the lead is committed, and nothing it does can change the answer
   * the form gets — DESIGN.md (Intake endpoint): a failing notification must not
   * turn an accepted lead into an error. Email (#11) and push (#13) hang here.
   * Spam submissions are not announced.
   */
  onLeadCreated?: LeadCreatedHook | undefined
  /**
   * Reverse proxies in front of this process, from the config of the same name.
   * Without it every submission behind a proxy shares one bucket, and one
   * attacker can spend the whole deployment's budget — see `clientKey`.
   */
  trustProxy: boolean
  /** Files sent with a form Philo serves count against this — ADR-0032. */
  attachmentQuota: AttachmentQuota
}

export interface IntakeTuning {
  rateLimit?: Partial<TokenBucketOptions>
  /**
   * A budget per caller shared by every tenant's app in a process — ADR-0030 —
   * so one caller cannot multiply its allowance by the number of tenants.
   * Spent before this app's own.
   */
  sharedRateLimit?: TokenBucket | undefined
  dedupeWindowMs?: number
}

interface IntakeForm {
  id: number
  formKey: string
  name: string
  allowedOrigins: string
  /** Null for a form written before funnels: the default one — ADR-0009. */
  pipelineId: number | null
  /** The page Philo serves for it, if any — ADR-0032. */
  definition: FormDefinition | null
}

/**
 * Resolved by the middleware below before any handler runs, which is what makes
 * `form` safe to type as always present. See GUARDED_PATHS for what keeps that
 * true of a route added later.
 */
interface IntakeEnv {
  Variables: {
    form: IntakeForm
    corsAllowed: boolean
  }
}

/**
 * What the middleware covers. Both entries, not just the first: with only
 * `/:formKey`, a route added later at `/:formKey/anything` would reach its
 * handler with no form resolved, no CORS headers, and no body limit — while
 * `IntakeEnv` went on promising it a form. Widening the guard is cheaper than
 * remembering that rule.
 */
const GUARDED_PATHS = ['/:formKey', '/:formKey/*'] as const

/**
 * Outermost of the three, so every answer below carries it — including the ones
 * the layers below short-circuit with, like the 413. A rotated key's 404 is as
 * uncacheable as a submission: a CDN that pinned it would outlive the rotation.
 */
const noStore: MiddlewareHandler<IntakeEnv> = async (c, next) => {
  await next()
  c.res.headers.set('Cache-Control', 'no-store')
}

/**
 * Origins the form's own site posts from. Stored as a JSON array; a bad value is
 * treated as an empty list rather than crashing the endpoint, since this is
 * browser etiquette (DESIGN.md) and not the thing keeping anyone out.
 */
function allowedOrigins(form: IntakeForm): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(form.allowedOrigins)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter((origin): origin is string => typeof origin === 'string')
}

function isOriginAllowed(form: IntakeForm, origin: string): boolean {
  const origins = allowedOrigins(form)
  return origins.includes('*') || origins.includes(origin)
}

/**
 * CORS is per-form, so the headers can only be decided after the form is known.
 * A disallowed origin gets a normal response with no CORS headers on it — the
 * browser is what refuses, which is the whole shape of this mechanism.
 */
function applyCors(c: Context, form: IntakeForm): boolean {
  // Answers differ by origin, so a shared cache must not reuse one for another.
  c.header('Vary', 'Origin', { append: true })
  const origin = c.req.header('origin')
  if (origin === undefined || !isOriginAllowed(form, origin)) return false
  c.header('Access-Control-Allow-Origin', origin)
  return true
}

/**
 * Every form's public URL, for the boot log. Nothing else surfaces a form key
 * yet — there is no forms UI in the MVP — so without this an operator would have
 * to read the SQLite file to find the endpoint their own website should post to.
 */
export async function intakeUrls(db: Executor, publicBaseUrl: string): Promise<string[]> {
  return (await db.select({ formKey: intakeForms.formKey }).from(intakeForms).orderBy(asc(intakeForms.id))).map((form) => urlUnder(publicBaseUrl, `/api/intake/${form.formKey}`))
}

async function findForm(db: Executor, formKey: string): Promise<IntakeForm | undefined> {
  const [form] = await db
    .select({
      id: intakeForms.id,
      formKey: intakeForms.formKey,
      name: intakeForms.name,
      allowedOrigins: intakeForms.allowedOrigins,
      pipelineId: intakeForms.pipelineId,
      definition: intakeForms.definition,
    })
    .from(intakeForms)
    .where(eq(intakeForms.formKey, formKey))
    .limit(1)
  return form === undefined ? undefined : { ...form, definition: readDefinition(form.definition) }
}

/**
 * The mapped payload, or a status to answer with. `undefined` content type and
 * anything other than the two a plain HTML form or a fetch() can send is a 415,
 * so a misconfigured integration gets told what is wrong instead of silently
 * filing an empty lead.
 */
async function readPayload(c: Context): Promise<Record<string, unknown> | undefined> {
  const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
  if (contentType.startsWith('application/json')) {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return undefined
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
    return body as Record<string, unknown>
  }
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    return parseFormEncoded(await c.req.text())
  }
  return undefined
}

function isSupportedContentType(c: Context, form: IntakeForm): boolean {
  const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
  return (
    contentType.startsWith('application/json') ||
    contentType.startsWith('application/x-www-form-urlencoded') ||
    (form.definition !== null && contentType.startsWith('multipart/form-data'))
  )
}

type RawAnswers = Record<string, string | File | (string | File)[]>

/**
 * A post to a form with a definition, as name to values — multipart or
 * urlencoded from the page, JSON from anything else. Non-string JSON values
 * are read as text.
 */
async function readRaw(c: Context): Promise<RawAnswers | undefined> {
  const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
  if (contentType.startsWith('application/json')) {
    const body = await readPayload(c)
    if (body === undefined) return undefined
    const raw: RawAnswers = {}
    for (const [key, value] of Object.entries(body)) {
      const values = (Array.isArray(value) ? value : [value]).filter(
        (entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean',
      )
      raw[key] = values.map(String)
    }
    return raw
  }
  try {
    return (await c.req.parseBody({ all: true })) as RawAnswers
  } catch {
    return undefined
  }
}

/**
 * Lead and its `created` event in one transaction — DESIGN.md (Data model): the
 * timeline is written with the mutation it records, never after it. Returns
 * undefined when the form's funnel has no stage to file the lead under, which
 * the last-stage rule in stages/service.ts keeps from happening.
 */
async function createLead(
  ctx: PhiloTenantContext,
  form: IntakeForm,
  submission: Submission,
  fieldQuestions: Map<string, string> = new Map(),
): Promise<CreatedLead | undefined> {
  return transaction(ctx, async (tx) => {
    // The first stage of the form's own funnel — ADR-0009.
    const funnelId = form.pipelineId ?? await defaultFunnelId(tx)
    if (funnelId === undefined) return undefined
    const [stage] = await tx
      .select({ id: stages.id })
      .from(stages)
      .where(eq(stages.pipelineId, funnelId))
      .orderBy(asc(stages.position), asc(stages.id))
      .limit(1)
    if (stage === undefined) return undefined

    // Answers the form maps onto the funnel's typed fields are copied there,
    // coerced; one that does not fit is flagged, never refused — ADR-0014.
    // `fields` keeps every answer as sent.
    // A page's field question fills its field first, whatever keys the field lists — ADR-0032.
    const fields = (await fieldsOf(tx, funnelId)).map((field) => {
      const question = fieldQuestions.get(field.key)
      return question === undefined ? field : { ...field, intakeKeys: [question, ...field.intakeKeys] }
    })
    const typed = intakeFieldValues(fields, submission.fields)

    // One instant for both, so a new lead's time in stage is exactly its age — ADR-0014.
    const now = new Date()
    const [lead] = await tx
      .insert(leads)
      .values({
        name: submission.name,
        email: submission.email,
        phone: submission.phone,
        phoneKey: phoneKey(submission.phone),
        source: form.name,
        formId: form.id,
        currentStageId: stage.id,
        fields: JSON.stringify(submission.fields),
        fieldValues: JSON.stringify(typed.values),
        fieldIssues: JSON.stringify(typed.issues),
        // First touch, from fixed keys; a value that does not fit is dropped — ADR-0018.
        attribution: JSON.stringify(extractAttribution(submission.fields)),
        isSpam: submission.isSpam,
        createdAt: now,
        stageEnteredAt: now,
      })
      .returning({ id: leads.id })
    if (lead === undefined) throw new Error('intake insert returned no lead')

    await tx.insert(leadEvents).values({
        leadId: lead.id,
        type: 'created',
        payload: JSON.stringify({ via: CREATED_VIA_INTAKE, form: form.name, isSpam: submission.isSpam }),
        actor: `form:${form.formKey}`,
      })
    // ADR-0035: a quarantined lead starts its sequence only once promoted.
    if (!submission.isSpam) await enterStageInTx(tx, lead.id, stage.id, now)

    return { id: lead.id, formId: form.id, isSpam: submission.isSpam }
  })
}

async function leadExists(db: Executor, id: number): Promise<boolean> {
  return (await db.select({ id: leads.id }).from(leads).where(eq(leads.id, id)).limit(1)).length > 0
}

export function createIntakeRoutes(deps: IntakeDeps, tuning: IntakeTuning = {}): Hono<IntakeEnv> {
  const routes = new Hono<IntakeEnv>()
  // Per app instance, so a test gets a fresh budget and a restart forgives.
  const bucket = new TokenBucket({
    capacity: INTAKE_BURST,
    refillPerSecond: INTAKE_REFILL_PER_SECOND,
    ...tuning.rateLimit,
  })
  const dedupe = new DedupeWindow(tuning.dedupeWindowMs ?? DEDUPE_WINDOW_MS)
  // Submissions still being filed, by hash: a repeat waits for the first
  // rather than filing a second lead while the first one's queries run.
  const filing = new Map<string, Promise<unknown>>()

  // Before the body limit, not after, so a refusal from any layer below still
  // carries the CORS headers the form needs in order to read it. Without this a
  // visitor whose answer ran past the size cap sees a generic network error and
  // the form has nothing to tell them.
  const resolveForm: MiddlewareHandler<IntakeEnv> = async (c, next) => {
    const formKey = c.req.param('formKey')
    const form = formKey === undefined ? undefined : await findForm(deps.tenant.db, formKey)
    if (form === undefined) return c.json({ error: 'not_found' }, 404)
    c.set('form', form)
    c.set('corsAllowed', applyCors(c, form))
    return next()
  }

  const limitIntake = bodyLimit({
    maxSize: MAX_INTAKE_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  })
  const limitPage = bodyLimit({
    maxSize: MAX_PAGE_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  })
  // A form with a page takes files, in multipart only — ADR-0032.
  const limitBody: MiddlewareHandler<IntakeEnv> = (c, next) => {
    const multipart = c.req.header('content-type')?.toLowerCase().startsWith('multipart/form-data') ?? false
    return (c.get('form').definition !== null && multipart ? limitPage : limitIntake)(c, next)
  }

  for (const path of GUARDED_PATHS) {
    routes.use(path, noStore)
    routes.use(path, resolveForm)
    routes.use(path, limitBody)
  }

  /**
   * Preflight. Deliberately outside the rate limit: browsers send one of these
   * per submission, so counting them would halve a form's real budget, and the
   * work is a single indexed lookup.
   */
  routes.options('/:formKey', (c) => {
    if (c.get('corsAllowed')) {
      c.header('Access-Control-Allow-Methods', 'POST, OPTIONS')
      c.header('Access-Control-Allow-Headers', 'Content-Type')
      c.header('Access-Control-Max-Age', String(PREFLIGHT_MAX_AGE_SECONDS))
    }
    return c.body(null, 204)
  })

  routes.post('/:formKey', async (c) => {
    const form = c.get('form')
    const key = clientKey(c, deps.trustProxy)
    const shared = tuning.sharedRateLimit
    const over = shared !== undefined && !shared.take(key) ? shared : bucket.take(key) ? undefined : bucket
    if (over !== undefined) {
      const retryAfterSeconds = over.retryAfterSeconds(key)
      c.header('Retry-After', String(retryAfterSeconds))
      return c.json({ error: 'too_many_requests', retryAfterSeconds }, 429)
    }

    if (!isSupportedContentType(c, form)) return c.json({ error: 'unsupported_media_type' }, 415)

    let payload: Record<string, unknown> | undefined
    let files: UploadedFile[] = []
    let fieldQuestions = new Map<string, string>()
    let fromPage = false
    let embedded = false
    let tokenFailed = false
    const definition = form.definition
    if (definition === null) {
      payload = await readPayload(c)
      if (payload === undefined) return c.json({ error: 'invalid_request' }, 400)
    } else {
      // A form with a page — ADR-0032: its questions decide what is filed.
      const raw = await readRaw(c)
      if (raw === undefined) return c.json({ error: 'invalid_request' }, 400)
      fromPage = raw['_page'] !== undefined
      embedded = raw['_embed'] !== undefined
      const funnelId = form.pipelineId ?? (await defaultFunnelId(deps.tenant.db))
      const fields = funnelId === undefined ? [] : await fieldsOf(deps.tenant.db, funnelId)
      const { leadLanguage } = await readEmailSettings(deps.tenant.db)
      const read = await readSubmission(definition, fields, raw, translator(leadLanguage))
      if (Object.keys(read.errors).length > 0) {
        if (fromPage) {
          const carried = carriedFrom(
            Object.fromEntries(Object.entries(read.values).map(([name, given]) => [name, given[0] ?? ''])),
          )
          return answerWithPage(
            c,
            deps.tenant,
            { ...form, definition },
            { carried, values: read.values, errors: read.errors, embedded },
            422,
          )
        }
        return c.json({ error: 'invalid_answers', questions: read.errors }, 422)
      }
      payload = read.payload
      files = read.files
      fieldQuestions = read.fieldQuestions
      tokenFailed = checkFormToken(await tokenSecret(deps.tenant.db), form.formKey, raw['_t'] === undefined ? undefined : String(raw['_t'])) !== 'ok'
      delete payload['_t']
      delete payload['_page']
      delete payload['_embed']
    }
    if (!isWithinDepthLimit(payload)) return c.json({ error: 'payload_too_deep' }, 400)
    // The site visitor id the tracking script adds — ADR-0037. Machinery, like the honeypot: never in `fields`.
    const visitorId = typeof payload[VISITOR_FIELD] === 'string' ? payload[VISITOR_FIELD] : undefined
    delete payload[VISITOR_FIELD]

    const mapped = mapSubmission(payload)
    // A page post without a fresh token is quarantined, never refused — ADR-0032.
    const submission = tokenFailed ? { ...mapped, isSpam: true } : mapped
    if (!isContactable(submission)) return c.json({ error: 'email_or_phone_required' }, 422)
    const done = (): Response | Promise<Response> =>
      fromPage && definition !== null ? answerWithThanks(c, deps.tenant, { ...form, definition }, embedded) : accepted(c)

    // Spam is accepted and answered exactly like anything else, so a bot cannot
    // tell the honeypot tripped — including through the dedupe window.
    // A repeat whose lead has since been deleted is a new submission: the person
    // is applying again, and swallowing it would lose them without a word.
    const hash = submissionHash(form.formKey, submission)
    while (filing.has(hash)) await filing.get(hash)!.catch(() => undefined)
    const seen = dedupe.leadFor(hash)
    if (seen !== undefined && (await leadExists(deps.tenant.db, seen))) {
      if (visitorId !== undefined && !submission.isSpam) await joinVisitor(deps.tenant, visitorId, seen)
      return done()
    }

    const pending = createLead(deps.tenant, form, submission, fieldQuestions)
    filing.set(hash, pending)
    let created: CreatedLead | undefined
    try {
      created = await pending
      if (created !== undefined) dedupe.record(hash, created.id)
    } finally {
      filing.delete(hash)
    }
    if (created === undefined) return c.json({ error: 'no_stage_configured' }, 503)

    // A bot's files are not kept. A file that cannot be stored leaves the
    // lead and its answers in place: losing the applicant would be worse.
    if (!created.isSpam) {
      for (const file of files) {
        const stored = await addAttachment(
          deps.tenant,
          created.id,
          { filename: file.filename, contentType: file.contentType, data: file.data },
          `form:${form.formKey}`,
          deps.attachmentQuota,
        ).catch((error: unknown) => ({ ok: false as const, error: String(error) }))
        if (!stored.ok) console.error(`intake: a file sent with lead ${created.id} was not stored (${stored.error})`)
      }
    }

    if (!created.isSpam) {
      if (visitorId !== undefined) await joinVisitor(deps.tenant, visitorId, created.id)
      notifyLeadCreated(deps.onLeadCreated, created)
      await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.created', created.id, `form:${form.formKey}`)
    }
    return done()
  })

  return routes
}

/**
 * The only success this endpoint has. No lead id: the poster is anonymous, and
 * an incrementing id would tell anyone who asks how many leads the business
 * gets.
 */
function accepted(c: Context) {
  return c.json({ ok: true }, 201)
}
