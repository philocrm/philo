import { startChannels } from './channels/lifecycle.ts'
import { channelsOf } from './channels/registry.ts'
import type { Hono } from 'hono'
import { createApp } from './app.ts'
import { createTenantRouter } from './tenancy/router.ts'
import { describeBlobStore, openConfiguredBlobStore } from './blobs/open.ts'
import { startAiLogUpkeep } from './ai/service.ts'
import { startBlobUpkeep } from './blobs/upkeep.ts'
import { SingleTenantProvider, type PhiloTenantContext } from './tenancy/single-tenant.ts'
import { forEachTenant } from './tenancy/jobs.ts'
import { createExternalIdp } from './auth/external-idp.ts'
import { configWarnings, tenantUrlsOf, type Config } from './config.ts'
import { describeDatabase, openConfiguredDatabase, type Db } from './db/index.ts'
import type { ChangeFeed } from './events/feed.ts'
import { accessPolicyOf } from './auth/access.ts'
import { createLeadEmailHook, sweepUnsentEmails, type EmailDeps } from './email/service.ts'
import { isEmailConfigured, readEmailSettings } from './email/settings.ts'
import { createSmtpSender, smtpGreetingName } from './email/transport.ts'
import { HONEYPOT_FIELD } from './intake/payload.ts'
import { INTAKE_BURST, INTAKE_REFILL_PER_SECOND, intakeUrls } from './intake/routes.ts'
import { TokenBucket } from './intake/rate-limit.ts'
import { SlotCeiling } from './sse.ts'
import type { BlobStore, TenancyProvider } from '@philo/contracts'
import { combineLeadCreatedHooks } from './notify.ts'
import { createLiveLeadHook } from './push/live.ts'
import { startReplyNotifications } from './push/replies.ts'
import { createLeadPushHook, resetSubscriptionsForNewKeys, type PushDeps } from './push/service.ts'
import { startWebhookDelivery } from './webhooks/deliver.ts'
import { startConversionDelivery } from './conversions/dispatch.ts'
import { startRuleRunner } from './rules/service.ts'
import { startDigestRunner } from './digest/service.ts'
import { startMessageSender } from './messages/service.ts'
import { startSequenceRunner } from './sequences/runner.ts'
import { startVisitUpkeep } from './tracking/service.ts'
import { startVisitAlerts } from './tracking/alerts.ts'
import { startChatAlerts } from './chat/alerts.ts'
import { startUpdateCheck } from './update-check.ts'
import { backupTargetFor, registerBackupTarget, startBackupSchedule } from './backups/service.ts'
import { startAgentEvents, startAgentEventSweep, type AgentEventDeps } from './agent-events/subscriptions.ts'
import { startAuditUpkeep } from './audit/service.ts'
import { startChatUpkeep } from './chat/service.ts'
import { startReceiver, type InboundTenants } from './inbound/receiver.ts'

export { loadConfig, type Config } from './config.ts'
export { closeDatabase } from './db/index.ts'
export { createTenantContext, type TenantBackends } from './tenancy/context.ts'
export { createTenantRouter, type RequestHandler, type TenantRouterOptions } from './tenancy/router.ts'
export type { PhiloTenantContext } from './tenancy/single-tenant.ts'
export type { TenantRequest, TenantSpec } from '@philo/contracts'
export { VERSION } from './version.ts'
export type { ChangeEvent, ChangeType } from './events/feed.ts'

export interface BootedServer {
  /** Every request, answered by its tenant's app — ADR-0030. */
  app: Hono
  /**
   * Which tenant a request belongs to, as the server resolves it — for an
   * entrypoint that composes more around each tenant, as apps/standalone does.
   */
  tenancy: Pick<PhiloTenancyProvider, 'resolve'>
  /**
   * Every committed change, of every tenant, as webhooks and
   * `GET /api/v1/events` get it — ADR-0010 — for an entrypoint that wants to
   * act on it in process. Listen
   * only: what the routes publish is the record of what happened.
   */
  changes: Pick<ChangeFeed, 'listen'>
  /**
   * Call once the socket is listening: prints what the operator needs to know
   * and starts the work that must not hold up serving.
   */
  onListening(): void
}

/** What a hosting module's provider is built from — ADR-0030. */
export interface TenancyBackends {
  config: Config
  /** The database as opened and migrated at boot. */
  db: Db
  /** The file store as configured. */
  blobs: BlobStore
}

/** A tenancy provider that hands back the core's own contexts — ADR-0030. */
export type PhiloTenancyProvider = TenancyProvider<Db, PhiloTenantContext>

export interface BootOptions {
  /**
   * Builds the tenancy provider from the opened backends — ADR-0030. Unset:
   * the operator's one business, as the open-source build serves. A provider
   * passed here may serve several businesses, which each sign their people in
   * with the built-in IdP, so it is refused alongside `PHILO_OIDC_ISSUER`.
   */
  tenancy?: ((backends: TenancyBackends) => Promise<PhiloTenancyProvider>) | undefined
}

/**
 * Everything the headless server needs before it can answer a request — the
 * data dir, the database, the generated secrets, the notification hooks — in
 * one place, so its own entrypoint and apps/standalone boot it identically.
 */
export async function bootServer(config: Config, options: BootOptions = {}): Promise<BootedServer> {
  if (options.tenancy !== undefined && config.externalIdp !== undefined) {
    throw new Error(
      'PHILO_OIDC_ISSUER cannot be used with a tenancy provider: each business it serves signs its people in with the built-in IdP (ADR-0030).',
    )
  }
  // Creates the data dir, migrates, and seeds. Done before the server listens so
  // an unusable data dir or a failed migration fails the boot, not a later write.
  const db = await openConfiguredDatabase(config)
  // File bytes in the data dir or an S3 bucket — ADR-0027.
  const blobs = openConfiguredBlobStore(config)
  // One tenant, the operator's, unless a hosting module brings its own
  // provider — ADR-0030. The one tenant's keys are in its settings; an older
  // release's key files in the data dir are imported once — ADR-0029.
  const provider: PhiloTenancyProvider =
    options.tenancy === undefined
      ? await SingleTenantProvider.open(db, blobs, { dataDir: config.dataDir, urls: tenantUrlsOf(config) })
      : await options.tenancy({ config, db, blobs })

  // Links in emails and notifications open the PWA, wherever it is served.
  const createSender = createSmtpSender(smtpGreetingName(config.publicBaseUrl))
  // Roles live on the account unless an external IdP grants them by scope — ADR-0012.
  const access = accessPolicyOf(config.externalIdp)
  const emailDepsOf = (tenant: PhiloTenantContext): EmailDeps => ({ tenant, createSender, access })
  // Each tenant's devices are reached with its own keys — ADR-0029.
  const pushDepsOf = (tenant: PhiloTenantContext): PushDeps => ({ tenant, vapidKeys: tenant.keys.vapid.keys, access })
  const agentEventDepsOf = (tenant: PhiloTenantContext): AgentEventDeps => ({
    tenant,
    access,
    externalIdp: config.externalIdp !== undefined,
  })

  // Every committed change of every tenant, for an embedding entrypoint.
  const changeListeners = new Set<Parameters<ChangeFeed['listen']>[0]>()
  // A tenant's background work starts once, the first time the core meets it:
  // at boot, from the provider's announcement, or on a request, a message or
  // a job tick — ADR-0030.
  const started = new Set<string>()
  const startTenant = (tenant: PhiloTenantContext): void => {
    if (started.has(tenant.tenantId)) return
    started.add(tenant.tenantId)
    // Not a job of its own: `forEachTenant` would list it on the server status page.
    resetSubscriptionsForNewKeys(tenant, tenant.keys.vapid).catch((error: unknown) => {
      console.error(`push: could not drop subscriptions for the old VAPID keys, tenant ${tenant.tenantId}`, error)
    })
    startWebhookDelivery(tenant)
    // What agents subscribed to over MCP — ADR-0043.
    startAgentEvents(agentEventDepsOf(tenant))
    // Ad-platform conversion tracking, for funnels an admin turned it on for — ADR-0015.
    startConversionDelivery(tenant)
    // "Reply received", by push and in-app, for a reply the receiver filed — ADR-0019, #144.
    startReplyNotifications({ tenant, push: pushDepsOf(tenant) })
    // "Back on site", by push and in-app, at most once a day per lead — ADR-0037.
    startVisitAlerts({ tenant, push: pushDepsOf(tenant) })
    startChatAlerts({ tenant, push: pushDepsOf(tenant) })
    // Backups go where the environment says — ADR-0039.
    registerBackupTarget(tenant, backupTargetFor(config, tenant.tenantId))
    // Chat drivers from the business's own settings — ADR-0034.
    void startChannels(tenant, { quota: config.attachmentQuota })
    tenant.feed.listen((event) => {
      for (const listener of changeListeners) listener(event)
    })
  }
  // The tenants known at boot start now, ahead of any request: the server is
  // not listening yet.
  for (const tenant of provider.tenants()) startTenant(tenant)
  provider.onTenant?.(startTenant)
  const tenancy = startingEachTenant(provider, startTenant)

  // The timed jobs walk the tenants on each tick — ADR-0029.
  startBlobUpkeep(tenancy)
  // Old AI request log rows — ADR-0033.
  startAiLogUpkeep(tenancy)
  // The daily follow-up digest, by email and push, best-effort — ADR-0017.
  startDigestRunner(tenancy, (tenant) => ({ tenant, createSender, access, push: pushDepsOf(tenant) }))
  // The one unattended writer — ADR-0014. Publishes its own moves.
  startRuleRunner(tenancy)
  // Messages to leads still queued, from before a restart or awaiting a retry — ADR-0019.
  startMessageSender(tenancy, (tenant) => ({ tenant, createSender, channels: channelsOf(tenant) }))
  // Follow-up sequences take their due steps — ADR-0035.
  startSequenceRunner(tenancy, (tenant) => ({ tenant, channels: channelsOf(tenant) }))
  // Anonymous website visits past their retention period — ADR-0037.
  startVisitUpkeep(tenancy)
  startChatUpkeep(tenancy)
  // Whether a newer release is out, daily unless PHILO_UPDATE_CHECK=off — ADR-0039.
  if (config.updateCheck) startUpdateCheck()
  // Scheduled backups, in the admin's hour — ADR-0039.
  startBackupSchedule(tenancy, (tenant) => ({ tenant, push: pushDepsOf(tenant) }))
  startAuditUpkeep(tenancy)
  // Next steps coming due and leads gone quiet, for the agents watching — ADR-0043.
  startAgentEventSweep(tenancy, agentEventDepsOf)

  const externalIdp = config.externalIdp === undefined ? undefined : createExternalIdp(config.externalIdp)
  // Shared by every tenant's app, so many tenants cannot add up past what one
  // process can hold — ADR-0030.
  const streamCeiling = new SlotCeiling()
  const sharedRateLimit = new TokenBucket({ capacity: INTAKE_BURST, refillPerSecond: INTAKE_REFILL_PER_SECOND })
  // Each tenant's requests are answered by its own app, chosen by the host the
  // request was sent to — ADR-0030. With one tenant, every host is its.
  const app = createTenantRouter(tenancy, (tenant) =>
    createApp({
      tenant,
      access,
      externalIdp,
      trustProxy: config.trustProxy,
      attachmentQuota: config.attachmentQuota,
      webHost: config.webHost,
      aiLocked: config.aiLocked,
      createEmailSender: createSender,
      streamCeiling,
      intakeTuning: { sharedRateLimit },
      // Email is the guaranteed notification channel and push is the fast one —
      // ADR-0004 — with the live stream standing in for push in a browser that
      // cannot subscribe. Independent by construction: each is isolated from the others.
      onLeadCreated: combineLeadCreatedHooks(
        createLeadEmailHook(emailDepsOf(tenant)),
        createLeadPushHook(pushDepsOf(tenant)),
        createLiveLeadHook({ tenant }),
      ),
    }),
  )

  return {
    app,
    tenancy,
    changes: {
      listen: (listener) => {
        changeListeners.add(listener)
        return () => {
          changeListeners.delete(listener)
        }
      },
    },
    onListening: () => {
      onListening(config, db, tenancy, options.tenancy === undefined, () =>
        forEachTenant(tenancy, 'email: unsent sweep', (tenant) => sweepUnsentEmails(emailDepsOf(tenant))),
      ).catch((error: unknown) => {
        console.error('startup after listening failed', error)
      })
    },
  }
}

/**
 * The provider as the core uses it: every tenant it hands back is started
 * first, so a tenant met for the first time on a request, a message or a job
 * tick has its background work running — ADR-0030.
 */
function startingEachTenant(
  provider: PhiloTenancyProvider,
  start: (tenant: PhiloTenantContext) => void,
): PhiloTenancyProvider {
  const seen = <T extends PhiloTenantContext | undefined>(tenant: T): T => {
    if (tenant !== undefined) start(tenant)
    return tenant
  }
  return {
    resolve: (request) => seen(provider.resolve(request)),
    *tenants() {
      for (const tenant of provider.tenants()) yield seen(tenant)
    },
    resolveByReplyDomain: async (domain) => seen(await provider.resolveByReplyDomain(domain)),
  }
}

async function onListening(
  config: Config,
  db: Db,
  tenancy: InboundTenants,
  /** The operator's one business: its forms and email settings are printed. */
  single: boolean,
  sweepUnsent: () => Promise<void>,
): Promise<void> {
  console.log(`  public base url: ${config.publicBaseUrl}`)
  console.log(`  app url:         ${config.appUrl}`)
  console.log(
    config.externalIdp === undefined
      ? `  identity:        built-in IdP at ${config.publicBaseUrl}/oauth`
      : `  identity:        external IdP ${config.externalIdp.issuer} (operator client ${config.externalIdp.clientId})` +
          (config.externalIdp.roles === undefined
            ? ', one account'
            : `, roles from scopes ${config.externalIdp.roles.userScope} / ${config.externalIdp.roles.adminScope}`),
  )
  console.log(`  data dir:        ${config.dataDir}`)
  console.log(`  database:        ${describeDatabase(config)}`)
  console.log(`  files:           ${describeBlobStore(config)}`)
  // One business's forms and mail: a hosting module reports its own tenants'.
  const replyDomain = single ? await printSingleTenant(config, db) : undefined
  // Push is best-effort by design (ADR-0004), but a browser will not subscribe
  // at all outside a secure context — so on a plain-http base URL the toggle in
  // Settings simply never works, with nothing on screen saying why.
  if (config.publicBaseUrl.startsWith('https://')) {
    console.log('  push:            enabled (turn it on per device in Server settings → Notifications)')
  } else {
    console.warn(
      '  note: browsers only allow push notifications over https, so the Settings toggle will not ' +
        'work until PHILO_PUBLIC_BASE_URL is an https URL. Email is unaffected.',
    )
  }
  // After the socket is up, and deliberately not awaited: retry schedules live
  // in memory, so this is what carries the guarantee across a restart — but a
  // mail server that is down must not hold up serving.
  void sweepUnsent()
  startSmtpReceiver(config, tenancy, replyDomain)
  for (const warning of configWarnings(config)) console.warn(`  note: ${warning}`)
  if (config.trustProxy) {
    // Worth stating positively: this is the setting that decides whether a header
    // a stranger can write is allowed to name the caller.
    console.log('  rate limits:     per caller, from X-Forwarded-For (PHILO_TRUSTED_PROXY=true)')
    console.log(
      '                   requires that only the proxy can reach this port — publish it on ' +
        'localhost (-p 127.0.0.1:PORT:PORT) or a private network, not 0.0.0.0',
    )
  } else {
    // Silent by default and easy to leave that way: nothing looks broken, but
    // behind a proxy every rate limit collapses onto that one address, so one
    // flood spends the budget for every real caller.
    console.warn(
      '  note: rate limits key on the socket address. If a reverse proxy sits in front, ' +
        'set PHILO_TRUSTED_PROXY=true so limits apply per caller instead of per deployment.',
    )
  }
}

/**
 * ADR-0020: off unless PHILO_SMTP_LISTEN is set. A port that cannot be bound
 * is reported and the rest keeps serving: replies then go to the funnel's
 * reply-to, as on an instance with no receiver.
 */
function startSmtpReceiver(config: Config, tenants: InboundTenants, replyDomain: string | undefined): void {
  const receiver = config.smtpReceiver
  if (receiver === undefined) {
    console.log('  replies:         not received (set PHILO_SMTP_LISTEN to run the receiver, ADR-0020)')
    return
  }
  startReceiver({ tenants, quota: config.attachmentQuota, ...receiver }).then(
    (running) => {
      console.log(`  replies:         receiving on ${receiver.host}:${running.port}`)
      if (replyDomain === '') {
        console.warn('  note: no reply domain is set, so every recipient is refused. Set it in Server settings → Email.')
      }
    },
    (error: unknown) => {
      console.error(`  replies:         could not listen on ${receiver.host}:${receiver.port}:`, error instanceof Error ? error.message : error)
    },
  )
}

/** What the operator of a one-business instance needs to see at boot. Returns its reply domain. */
async function printSingleTenant(config: Config, db: Db): Promise<string> {
  // The only place a form key is surfaced until there is a forms UI. Printed
  // every boot rather than once, so it survives a lost log — and it is an
  // identifier, not a credential: DESIGN.md (Intake endpoint) makes it public by
  // construction, since the form that posts to it lives in a visitor's browser.
  for (const url of await intakeUrls(db, config.publicBaseUrl)) {
    console.log(`  intake form:     ${url}`)
  }
  console.log(`  honeypot field:  ${HONEYPOT_FIELD} (render it hidden; a filled one is filed as spam)`)
  // Email is the channel a missed lead is missed through, and an unconfigured
  // instance looks identical to a working one from the outside — every send is
  // best-effort and nothing upstream reports it. So say so at boot.
  const emailSettings = await readEmailSettings(db)
  if (isEmailConfigured(emailSettings)) {
    console.log(`  email:           ${emailSettings.smtpHost}:${emailSettings.smtpPort} as ${emailSettings.fromAddress}`)
  } else {
    console.warn('  note: SMTP is not configured, so no lead notifications or acknowledgments are sent. Set it up in Server settings, from the account menu.')
  }
  return emailSettings.replyDomain
}
