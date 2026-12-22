import { startGateway, startTelegram, type ChannelStartOptions } from '../channels/lifecycle.ts'
import { newGatewayKey, newGatewaySecret, readGatewaySettings, writeGatewaySettings, type GatewaySettings } from '../channels/webhook.ts'
import { webhookUrl } from '../webhooks/service.ts'
import { trimTrailingSlashes } from '../trim-slashes.ts'
import { readTrackingSettings, updateTrackingSettings, type TrackingSettings } from '../tracking/service.ts'
import {
  backupTargetOf,
  isBackupRunning,
  listBackups,
  readBackupSchedule,
  readLastBackup,
  runBackup,
  updateBackupSchedule,
} from '../backups/service.ts'
import type { BackupEntry } from '../backups/target.ts'
import { S3BlobStore } from '../blobs/s3-store.ts'
import { MIGRATIONS_DIR } from '../db/index.ts'
import { DB_KIND } from '../db/kind.ts'
import { PG_MIGRATIONS_DIR } from '../db/pg/index.ts'
import { appliedMigrationCount, migrationCount } from '../db/upgrade.ts'
import { jobHeartbeats } from '../tenancy/jobs.ts'
import { updateStatus } from '../update-check.ts'
import { VERSION } from '../version.ts'
import { readChatSettings, updateChatSettings, type ChatSettings } from '../chat/service.ts'
import { botUsername, isBotToken, readTelegramSettings, writeTelegramSettings } from '../channels/telegram.ts'
import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { currentUser, type AuthEnv } from '../auth/middleware.ts'
import type { Db } from '../db/index.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { parseFunnelParam, readFunnelEmailSettings, resolveFunnelId } from '../funnels/service.ts'
import { isReceiving } from '../inbound/state.ts'
import { sendTestEmail, type TestEmailError } from '../email/service.ts'
import {
  ackReplyTo,
  readEmailSettings,
  validateEmailSettings,
  withFunnelOverrides,
  writeEmailSettings,
  type EmailSettings,
} from '../email/settings.ts'
import {
  isEmailTrigger,
  deleteEmailTemplate,
  getEmailTemplate,
  listEmailTemplates,
  previewEmailTemplate,
  updateEmailTemplate,
  type EmailTemplateError,
  type TemplateResult,
} from '../email/templates.ts'
import type { EmailSenderFactory } from '../email/transport.ts'
import { readJsonBody } from '../json-body.ts'
import { hasSecondFactor, secondFactorRequired, setSecondFactorRequired } from '../auth/second-factor.ts'
import { callModel, callsToday, type AiDeps } from '../ai/service.ts'
import { readAiSettings, validateAiSettings, writeAiSettings, type AiSettings } from '../ai/settings.ts'
import { isDigestHour, isTimezone, readSchedule, writeDigestHour, writeTimezone } from './zone.ts'
import { readPortalSettings, updatePortalSettings } from '../portal/service.ts'

export interface SettingsRoutesDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  createEmailSender?: EmailSenderFactory | undefined
  /** The AI layer — ADR-0033. */
  ai: AiDeps
  /** Chat channels — ADR-0034: restarting a driver after its settings change. */
  channels: ChannelStartOptions
}

/**
 * What the settings screen reads back. The SMTP password is deliberately not on
 * it — it is write-only, and a boolean is all a form needs to say whether one is
 * stored. Round-tripping it would put the credential in every GET, in the
 * browser's memory, and in anything that logs a response body.
 */
interface EmailSettingsResponse extends Omit<EmailSettings, 'smtpPassword'> {
  smtpPasswordSet: boolean
  /** Whether the SMTP receiver is listening — ADR-0020. Read only. */
  receiving: boolean
}

function toResponse(config: EmailSettings): EmailSettingsResponse {
  const { smtpPassword, ...rest } = config
  return { ...rest, smtpPasswordSet: smtpPassword !== '', receiving: isReceiving() }
}

/** The AI settings as the screen reads them: the key is write-only, like the SMTP password. */
function aiResponse(config: AiSettings, usedToday: number) {
  const { apiKey, ...rest } = config
  return { ...rest, apiKeySet: apiKey !== '', usedToday }
}

const TEST_STATUS: Record<TestEmailError, ContentfulStatusCode> = {
  invalid_email: 400,
  // The request was fine and the instance's state is what refused it.
  not_configured: 409,
  // The failure came from the SMTP server, not from here.
  send_failed: 502,
}

/** A refused template edit, with the Handlebars complaint when there is one. */
function templateError(c: Context<AuthEnv>, result: TemplateResult<unknown> & { ok: false }) {
  return c.json(
    { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
    TEMPLATE_STATUS[result.error],
  )
}

const TEMPLATE_STATUS: Record<EmailTemplateError, ContentfulStatusCode> = {
  not_found: 404,
  invalid_subject: 400,
  invalid_body: 400,
  invalid_text_body: 400,
  invalid_enabled: 400,
  invalid_subject_template: 400,
  invalid_body_template: 400,
  invalid_text_body_template: 400,
  invalid_lead: 400,
  // The two arrival emails belong to every funnel: switch one off instead.
  not_deletable: 409,
}

/**
 * The funnel a template route means — ADR-0009: `?funnel=<id>`, or the default
 * funnel when absent. A malformed id is a 400; one that names no funnel, a 404.
 */
async function templateFunnel(c: Context<AuthEnv>, db: Db): Promise<number | Response> {
  const requested = parseFunnelParam(c.req.query('funnel'))
  if (requested === null) return c.json({ error: 'invalid_request' }, 400)
  const funnelId = await resolveFunnelId(db, requested)
  if (funnelId === undefined) return c.json({ error: 'funnel_not_found' }, 404)
  return funnelId
}

export function createSettingsRoutes(deps: SettingsRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()

  /**
   * The mail server settings and the test-send are open to any credential
   * acting for the user — ADR-0007: an agent does what its user can. The stored
   * password is still write-only; no credential reads it back.
   */
  routes.get('/email', async (c) => c.json({ settings: toResponse(await readEmailSettings(deps.tenant.db)) }))

  /**
   * PATCH rather than PUT: a key the body leaves out keeps its stored value,
   * which is what lets the password stay write-only. Sending `""` clears it.
   */
  routes.patch('/email', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    // Every validation code names a field the caller got wrong, so they all
    // answer 400 — there is no state on this resource that could refuse one.
    const validated = validateEmailSettings(await readEmailSettings(deps.tenant.db), body)
    if (!validated.ok) return c.json({ error: validated.error }, 400)

    await writeEmailSettings(deps.tenant, validated.value)
    return c.json({ settings: toResponse(validated.value) })
  })

  /**
   * Sends with the settings as stored, not as typed — so the screen saves before
   * it tests, and a green result is a statement about the configuration the next
   * lead will actually be sent with.
   */
  routes.post('/email/test', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const result = await sendTestEmail(
      { createSender: deps.createEmailSender },
      await readEmailSettings(deps.tenant.db),
      body['to'],
    )
    if (result.ok) return c.json({ ok: true, to: result.to })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      TEST_STATUS[result.error],
    )
  })

  /** The model endpoint — ADR-0033. Admin-only, like the rest of `/settings`. */
  routes.get('/ai', async (c) =>
    c.json({ settings: aiResponse(await readAiSettings(deps.tenant.db), await callsToday(deps.tenant)) }),
  )

  routes.patch('/ai', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const validated = validateAiSettings(await readAiSettings(deps.tenant.db), body)
    if (!validated.ok) return c.json({ error: validated.error }, 400)
    await writeAiSettings(deps.tenant, validated.value)
    return c.json({ settings: aiResponse(validated.value, await callsToday(deps.tenant)) })
  })

  /**
   * Website activity — ADR-0037. `scriptTag` is what the operator pastes on
   * their site.
   */
  const trackingView = (config: TrackingSettings) => ({
    ...config,
    scriptTag: `<script src="${trimTrailingSlashes(deps.tenant.urls.publicBaseUrl)}/t.js" async></script>`,
  })
  routes.get('/tracking', async (c) => c.json({ tracking: trackingView(await readTrackingSettings(deps.tenant.db)) }))
  routes.patch('/tracking', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const result = await updateTrackingSettings(deps.tenant, body as Record<string, unknown>)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json({ tracking: trackingView(result.value) })
  })

  /**
   * Backups — ADR-0039. Where they go is the operator's (`target`, null when
   * none is set up); when and how many is the admin's.
   */
  const backupsView = async () => {
    const target = backupTargetOf(deps.tenant)
    let held: BackupEntry[] = []
    let listError: string | null = null
    try {
      held = await listBackups(deps.tenant)
    } catch (error: unknown) {
      listError = error instanceof Error ? error.message : String(error)
    }
    return {
      ...(await readBackupSchedule(deps.tenant.db)),
      target: target?.describe() ?? null,
      running: isBackupRunning(deps.tenant),
      last: await readLastBackup(deps.tenant.db),
      held: held.map((entry) => ({ name: entry.name, size: entry.size, at: entry.at.toISOString() })),
      listError,
    }
  }
  routes.get('/backups', async (c) => c.json({ backups: await backupsView() }))
  routes.patch('/backups', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const result = await updateBackupSchedule(deps.tenant, body as Record<string, unknown>)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json({ backups: await backupsView() })
  })
  /** Starts a backup now; the page reads `running` and `last` to follow it. */
  routes.post('/backups/run', async (c) => {
    if (backupTargetOf(deps.tenant) === undefined) return c.json({ error: 'no_target' }, 409)
    if (isBackupRunning(deps.tenant)) return c.json({ error: 'busy' }, 409)
    void runBackup(deps.tenant, { scheduled: false })
    return c.json({ backups: await backupsView() }, 202)
  })

  /**
   * Whether everyone must use two-step sign-in — ADR-0039, roadmap 18.3. An
   * admin turns it on only once their own is set up, so the switch can't lock
   * out the person flipping it.
   */
  routes.get('/security', async (c) =>
    c.json({ security: { requireSecondFactor: await secondFactorRequired(deps.tenant.db) } }),
  )
  routes.patch('/security', async (c) => {
    const body = await readJsonBody(c)
    const required = body?.['requireSecondFactor']
    if (typeof required !== 'boolean') return c.json({ error: 'invalid_request' }, 400)
    if (required && !(await hasSecondFactor(deps.tenant.db, currentUser(c).id))) {
      return c.json({ error: 'enroll_first' }, 409)
    }
    await setSecondFactorRequired(deps.tenant.db, required)
    return c.json({ security: { requireSecondFactor: required } })
  })

  /**
   * How this server is doing — ADR-0039, roadmap 18.2: version, backends,
   * migrations, the last backup, the recurring jobs' last passes, and whether
   * a newer release is out.
   */
  routes.get('/status', async (c) => {
    const { tenant } = deps
    const folder = DB_KIND === 'postgres' ? PG_MIGRATIONS_DIR : MIGRATIONS_DIR
    const update = updateStatus()
    return c.json({
      status: {
        version: VERSION,
        database: DB_KIND,
        files: tenant.blobs instanceof S3BlobStore ? 's3' : 'disk',
        migrations: { applied: await appliedMigrationCount(tenant.db, DB_KIND), known: migrationCount(folder) },
        backups: { target: backupTargetOf(tenant)?.describe() ?? null, last: await readLastBackup(tenant.db) },
        jobs: jobHeartbeats().map((job) => ({ label: job.label, at: job.at.toISOString(), failed: job.failed })),
        update: { checked: update.checkedAt !== null, latest: update.latest, available: update.available, checkedAt: update.checkedAt },
      },
    })
  })

  /** The web chat widget — ADR-0038. `scriptTag` is what to paste on the site. */
  const chatView = (config: ChatSettings) => ({
    ...config,
    scriptTag: `<script src="${trimTrailingSlashes(deps.tenant.urls.publicBaseUrl)}/chat.js" async></script>`,
  })
  /** The lead portal — ADR-0041. */
  routes.get('/portal', async (c) => c.json({ portal: await readPortalSettings(deps.tenant.db) }))
  routes.patch('/portal', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const result = await updatePortalSettings(deps.tenant.db, body as Record<string, unknown>)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json({ portal: result.value })
  })

  routes.get('/chat', async (c) => c.json({ chat: chatView(await readChatSettings(deps.tenant.db)) }))
  routes.patch('/chat', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'invalid_request' }, 400)
    }
    const result = await updateChatSettings(deps.tenant, body as Record<string, unknown>)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json({ chat: chatView(result.value) })
  })

  /**
   * Telegram — ADR-0034, roadmap 13.2. The bot token is write-only; the
   * answer says whether one is stored and which bot it is.
   */
  routes.get('/telegram', async (c) => {
    const config = await readTelegramSettings(deps.tenant.db)
    return c.json({ telegram: { connected: config.botToken !== '', botUsername: config.botUsername || null } })
  })

  /** `{ botToken }` connects a bot (checked with Telegram first); `{ botToken: null }` disconnects. */
  routes.patch('/telegram', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || !('botToken' in body)) return c.json({ error: 'invalid_request' }, 400)
    const raw = body['botToken']
    if (raw === null) {
      await writeTelegramSettings(deps.tenant, { botToken: '', botUsername: '' })
      await startTelegram(deps.tenant, deps.channels)
      return c.json({ telegram: { connected: false, botUsername: null } })
    }
    if (typeof raw !== 'string' || !isBotToken(raw.trim())) return c.json({ error: 'invalid_token' }, 400)
    const token = raw.trim()
    const username = await botUsername(token, deps.channels.fetch)
    if (username === undefined) return c.json({ error: 'token_refused' }, 422)
    await writeTelegramSettings(deps.tenant, { botToken: token, botUsername: username })
    await startTelegram(deps.tenant, deps.channels)
    return c.json({ telegram: { connected: true, botUsername: username } })
  })

  /**
   * The message gateway — ADR-0034, roadmap 13.3. The signing secret is shown
   * once, when it is made; the inbound URL carries its own secret key.
   */
  const gatewayView = (config: GatewaySettings) => ({
    connected: config.url !== '',
    url: config.url === '' ? null : config.url,
    inboundUrl: config.key === '' ? null : `${deps.tenant.urls.publicBaseUrl.replace(/\/$/, '')}/api/channels/webhook/${config.key}`,
  })

  routes.get('/gateway', async (c) => c.json({ gateway: gatewayView(await readGatewaySettings(deps.tenant.db)) }))

  /** `{ url }` connects or moves the gateway; `{ url: null }` disconnects; `rotateSecret: true` makes a new secret. */
  routes.patch('/gateway', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined || !('url' in body)) return c.json({ error: 'invalid_request' }, 400)
    const current = await readGatewaySettings(deps.tenant.db)
    if (body['url'] === null) {
      await writeGatewaySettings(deps.tenant, { url: '', secret: '', key: '' })
      await startGateway(deps.tenant, deps.channels)
      return c.json({ gateway: gatewayView({ url: '', secret: '', key: '' }) })
    }
    const url = webhookUrl(body['url'])
    if (url === undefined) return c.json({ error: 'invalid_url' }, 400)
    const fresh = current.secret === '' || body['rotateSecret'] === true
    const next = { url, secret: fresh ? newGatewaySecret() : current.secret, key: current.key === '' ? newGatewayKey() : current.key }
    await writeGatewaySettings(deps.tenant, next)
    await startGateway(deps.tenant, deps.channels)
    return c.json({ gateway: gatewayView(next), ...(fresh ? { secret: next.secret } : {}) })
  })

  /**
   * One tiny prompt to the endpoint as stored, on or off, so an admin can check
   * it before turning AI on. Counts against the daily limit like any call.
   */
  routes.post('/ai/test', async (c) => {
    const config = await readAiSettings(deps.tenant.db)
    if (deps.ai.modelProvider === undefined && (config.baseUrl === '' || config.model === '')) {
      return c.json({ error: 'not_configured' }, 409)
    }
    const result = await callModel(
      deps.ai,
      {
        feature: 'test',
        userId: currentUser(c).id,
        request: {
          messages: [
            { role: 'system', content: 'You are checking a connection. Answer with one short sentence.' },
            { role: 'user', content: 'Say hello.' },
          ],
          maxTokens: 40,
        },
      },
      { config },
    )
    if (result.ok) return c.json({ ok: true, answer: result.value.slice(0, 500) })
    const status: ContentfulStatusCode = result.error === 'model_failed' ? 502 : result.error === 'limit_reached' ? 429 : 409
    return c.json({ error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) }, status)
  })

  /**
   * The business's clock — ADR-0017: the time zone that decides which next
   * steps are due, and the local hour the daily digest goes out. Admin-only,
   * like the rest of `/settings`.
   */
  routes.get('/schedule', async (c) => c.json({ settings: await readSchedule(deps.tenant.db) }))

  routes.patch('/schedule', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const timezone = body['timezone']
    const digestHour = body['digestHour']
    // Both checked before either is written.
    if (timezone !== undefined && !isTimezone(timezone)) return c.json({ error: 'invalid_timezone' }, 400)
    if (digestHour !== undefined && !isDigestHour(digestHour)) return c.json({ error: 'invalid_digest_hour' }, 400)
    if (timezone !== undefined) await writeTimezone(deps.tenant.db, timezone)
    if (digestHour !== undefined) await writeDigestHour(deps.tenant.db, digestHour)
    return c.json({ settings: await readSchedule(deps.tenant.db) })
  })

  routes.get('/email/templates', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    return c.json({ templates: await listEmailTemplates(deps.tenant, funnelId) })
  })

  routes.get('/email/templates/:trigger', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    const trigger = c.req.param('trigger')
    const template = isEmailTrigger(trigger) ? await getEmailTemplate(deps.tenant, funnelId, trigger) : undefined
    if (template === undefined) return c.json({ error: 'not_found' }, 404)
    return c.json({ template })
  })

  routes.patch('/email/templates/:trigger', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    const trigger = c.req.param('trigger')
    if (!isEmailTrigger(trigger)) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const result = await updateEmailTemplate(deps.tenant, deps.tenant.urls.appUrl, funnelId, trigger, body)
    if (!result.ok) return templateError(c, result)
    return c.json({ template: result.value })
  })

  /** A stage's email only — ADR-0019. Saving one with PATCH is what creates it. */
  routes.delete('/email/templates/:trigger', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    const trigger = c.req.param('trigger')
    if (!isEmailTrigger(trigger)) return c.json({ error: 'not_found' }, 404)
    const result = await deleteEmailTemplate(deps.tenant, funnelId, trigger)
    if (!result.ok) return templateError(c, result)
    return c.body(null, 204)
  })

  /**
   * Renders the draft in the boxes — nothing is saved, so an operator can iterate
   * on a template without committing anything a real lead would then be sent.
   */
  routes.post('/email/templates/:trigger/preview', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    const trigger = c.req.param('trigger')
    if (!isEmailTrigger(trigger)) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const result = await previewEmailTemplate(deps.tenant, deps.tenant.urls.appUrl, funnelId, trigger, body)
    if (!result.ok) return templateError(c, result)
    return c.json({ preview: result.value })
  })

  /**
   * The same rendering, put through SMTP to the address of the user the
   * credential acts for — an agent's test lands in its user's inbox. Deliberately
   * not an arbitrary recipient: the question a template test answers is "does
   * this read right in my mail client", and only that inbox can answer it.
   */
  routes.post('/email/templates/:trigger/test', async (c) => {
    const funnelId = await templateFunnel(c, deps.tenant.db)
    if (funnelId instanceof Response) return funnelId
    const trigger = c.req.param('trigger')
    if (!isEmailTrigger(trigger)) return c.json({ error: 'not_found' }, 404)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)

    const rendered = await previewEmailTemplate(deps.tenant, deps.tenant.urls.appUrl, funnelId, trigger, body)
    if (!rendered.ok) return templateError(c, rendered)

    // Sent as the funnel sends it: its sender name and reply-to, not the instance's.
    const config = withFunnelOverrides(await readEmailSettings(deps.tenant.db), await readFunnelEmailSettings(deps.tenant.db, funnelId))
    const result = await sendTestEmail(
      { createSender: deps.createEmailSender },
      config,
      currentUser(c).email,
      {
        subject: rendered.value.subject,
        html: rendered.value.body,
        text: rendered.value.text,
        // Mail to a lead carries one in production — the acknowledgment and the
        // stage emails — so the rehearsal has to as well: a reply-to that is
        // wrong is exactly what this test is for.
        ...(trigger === 'new_lead_notify' ? {} : { replyTo: ackReplyTo(config) }),
      },
    )
    if (result.ok) return c.json({ ok: true, to: result.to })
    return c.json(
      { error: result.error, ...(result.detail === undefined ? {} : { detail: result.detail }) },
      TEST_STATUS[result.error],
    )
  })

  return routes
}
