import { asc, eq } from 'drizzle-orm'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { clientKey, publicClientAddress } from '../client-key.ts'
import {
  captureWebsiteContext,
  storeWebsiteContext,
  wantsWebsiteContext,
  type WebsiteContext,
} from '../conversions/website.ts'
import type { Db } from '../db/index.ts'
import type { ChangeFeed } from '../events/feed.ts'
import { intakeForms, leadEvents, leads, stages } from '../db/schema.ts'
import { defaultFunnelId } from '../funnels/service.ts'
import { fieldsOf, intakeFieldValues } from '../fields/service.ts'
import { notifyLeadCreated, type CreatedLead, type LeadCreatedHook } from '../notify.ts'
import { extractAttribution } from './attribution.ts'
import { DedupeWindow } from './dedupe.ts'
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
  db: Db
  /**
   * Fired once the lead is committed, and nothing it does can change the answer
   * the form gets — DESIGN.md (Intake endpoint): a failing notification must not
   * turn an accepted lead into an error. Email (#11) and push (#13) hang here.
   * Spam submissions are not announced.
   */
  onLeadCreated?: LeadCreatedHook | undefined
  /** Told about each accepted non-spam lead — ADR-0010. */
  changes: ChangeFeed
  /**
   * Reverse proxies in front of this process, from the config of the same name.
   * Without it every submission behind a proxy shares one bucket, and one
   * attacker can spend the whole deployment's budget — see `clientKey`.
   */
  trustProxy: boolean
}

export interface IntakeTuning {
  rateLimit?: Partial<TokenBucketOptions>
  dedupeWindowMs?: number
}

interface IntakeForm {
  id: number
  formKey: string
  name: string
  allowedOrigins: string
  /** Null for a form written before funnels: the default one — ADR-0009. */
  pipelineId: number | null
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
export function intakeUrls(db: Db, publicBaseUrl: string): string[] {
  return db
    .select({ formKey: intakeForms.formKey })
    .from(intakeForms)
    .orderBy(asc(intakeForms.id))
    .all()
    .map((form) => `${publicBaseUrl.replace(/\/+$/, '')}/api/intake/${form.formKey}`)
}

function findForm(db: Db, formKey: string): IntakeForm | undefined {
  const [form] = db
    .select({
      id: intakeForms.id,
      formKey: intakeForms.formKey,
      name: intakeForms.name,
      allowedOrigins: intakeForms.allowedOrigins,
      pipelineId: intakeForms.pipelineId,
    })
    .from(intakeForms)
    .where(eq(intakeForms.formKey, formKey))
    .limit(1)
    .all()
  return form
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

function isSupportedContentType(c: Context): boolean {
  const contentType = c.req.header('content-type')?.toLowerCase() ?? ''
  return (
    contentType.startsWith('application/json') ||
    contentType.startsWith('application/x-www-form-urlencoded')
  )
}

/**
 * Lead and its `created` event in one transaction — DESIGN.md (Data model): the
 * timeline is written with the mutation it records, never after it. Returns
 * undefined when the form's funnel has no stage to file the lead under, which
 * the last-stage rule in stages/service.ts keeps from happening.
 */
function createLead(
  db: Db,
  form: IntakeForm,
  submission: Submission,
  website: () => WebsiteContext,
): CreatedLead | undefined {
  return db.transaction((tx) => {
    // The first stage of the form's own funnel — ADR-0009.
    const funnelId = form.pipelineId ?? defaultFunnelId(db)
    if (funnelId === undefined) return undefined
    const [stage] = tx
      .select({ id: stages.id })
      .from(stages)
      .where(eq(stages.pipelineId, funnelId))
      .orderBy(asc(stages.position), asc(stages.id))
      .limit(1)
      .all()
    if (stage === undefined) return undefined

    // Answers the form maps onto the funnel's typed fields are copied there,
    // coerced; one that does not fit is flagged, never refused — ADR-0014.
    // `fields` keeps every answer as sent.
    const typed = intakeFieldValues(fieldsOf(tx, funnelId), submission.fields)

    // One instant for both, so a new lead's time in stage is exactly its age — ADR-0014.
    const now = new Date()
    const [lead] = tx
      .insert(leads)
      .values({
        name: submission.name,
        email: submission.email,
        phone: submission.phone,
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
      .all()
    if (lead === undefined) throw new Error('intake insert returned no lead')

    // What the browser said, kept only for a lead whose first event is a website
    // event, and only until that event is worked out — ADR-0026. Spam never.
    if (!submission.isSpam && wantsWebsiteContext(db, funnelId, stage.id)) storeWebsiteContext(tx, lead.id, website())

    tx.insert(leadEvents)
      .values({
        leadId: lead.id,
        type: 'created',
        payload: JSON.stringify({ via: 'intake', form: form.name, isSpam: submission.isSpam }),
        actor: `form:${form.formKey}`,
      })
      .run()

    return { id: lead.id, formId: form.id, isSpam: submission.isSpam }
  })
}

function leadExists(db: Db, id: number): boolean {
  return db.select({ id: leads.id }).from(leads).where(eq(leads.id, id)).limit(1).all().length > 0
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

  // Before the body limit, not after, so a refusal from any layer below still
  // carries the CORS headers the form needs in order to read it. Without this a
  // visitor whose answer ran past the size cap sees a generic network error and
  // the form has nothing to tell them.
  const resolveForm: MiddlewareHandler<IntakeEnv> = async (c, next) => {
    const formKey = c.req.param('formKey')
    const form = formKey === undefined ? undefined : findForm(deps.db, formKey)
    if (form === undefined) return c.json({ error: 'not_found' }, 404)
    c.set('form', form)
    c.set('corsAllowed', applyCors(c, form))
    return next()
  }

  const limitBody = bodyLimit({
    maxSize: MAX_INTAKE_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  })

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
    if (!bucket.take(key)) {
      const retryAfterSeconds = bucket.retryAfterSeconds(key)
      c.header('Retry-After', String(retryAfterSeconds))
      return c.json({ error: 'too_many_requests', retryAfterSeconds }, 429)
    }

    if (!isSupportedContentType(c)) return c.json({ error: 'unsupported_media_type' }, 415)
    const payload = await readPayload(c)
    if (payload === undefined) return c.json({ error: 'invalid_request' }, 400)
    if (!isWithinDepthLimit(payload)) return c.json({ error: 'payload_too_deep' }, 400)

    const submission = mapSubmission(payload)
    if (!isContactable(submission)) return c.json({ error: 'email_or_phone_required' }, 422)

    // Spam is accepted and answered exactly like anything else, so a bot cannot
    // tell the honeypot tripped — including through the dedupe window.
    // A repeat whose lead has since been deleted is a new submission: the person
    // is applying again, and swallowing it would lose them without a word.
    const hash = submissionHash(form.formKey, submission)
    const seen = dedupe.leadFor(hash)
    if (seen !== undefined && leadExists(deps.db, seen)) return accepted(c)

    const created = createLead(deps.db, form, submission, () =>
      captureWebsiteContext({
        eventId: submission.tracking.eventId,
        pageUrl: submission.tracking.pageUrl,
        userAgent: c.req.header('user-agent'),
        referer: c.req.header('referer'),
        origin: c.req.header('origin'),
        allowedOrigins: allowedOrigins(form),
        clientAddress: publicClientAddress(c, deps.trustProxy),
      }),
    )
    if (created === undefined) return c.json({ error: 'no_stage_configured' }, 503)
    dedupe.record(hash, created.id)

    if (!created.isSpam) {
      notifyLeadCreated(deps.onLeadCreated, created)
      deps.changes.publishLead(deps.db, 'lead.created', created.id, `form:${form.formKey}`)
    }
    return accepted(c)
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
