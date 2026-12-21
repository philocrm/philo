import type { Hono } from 'hono'
import { createApp } from './app.ts'
import { createTenantRouter } from './tenancy/router.ts'
import { describeBlobStore, openConfiguredBlobStore } from './blobs/open.ts'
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
import { intakeUrls } from './intake/routes.ts'
import { combineLeadCreatedHooks } from './notify.ts'
import { createLiveLeadHook } from './push/live.ts'
import { startReplyNotifications } from './push/replies.ts'
import { createLeadPushHook, resetSubscriptionsForNewKeys, type PushDeps } from './push/service.ts'
import { startWebhookDelivery } from './webhooks/deliver.ts'
import { startConversionDelivery } from './conversions/dispatch.ts'
import { startRuleRunner } from './rules/service.ts'
import { startDigestRunner } from './digest/service.ts'
import { startMessageSender } from './messages/service.ts'
import { startReceiver, type InboundTenants } from './inbound/receiver.ts'

export { loadConfig, type Config } from './config.ts'
export { VERSION } from './version.ts'
export type { ChangeEvent, ChangeType } from './events/feed.ts'

export interface BootedServer {
  /** Every request, answered by its tenant's app — ADR-0030. */
  app: Hono
  /**
   * Every committed change, as webhooks and `GET /api/v1/events` get it —
   * ADR-0010 — for an entrypoint that wants to act on it in process. Listen
   * only: what the routes publish is the record of what happened.
   */
  changes: Pick<ChangeFeed, 'listen'>
  /**
   * Call once the socket is listening: prints what the operator needs to know
   * and starts the work that must not hold up serving.
   */
  onListening(): void
}

/**
 * Everything the headless server needs before it can answer a request — the
 * data dir, the database, the generated secrets, the notification hooks — in
 * one place, so its own entrypoint and apps/standalone boot it identically.
 */
export async function bootServer(config: Config): Promise<BootedServer> {
  // Creates the data dir, migrates, and seeds. Done before the server listens so
  // an unusable data dir or a failed migration fails the boot, not a later write.
  const db = await openConfiguredDatabase(config)
  // File bytes in the data dir or an S3 bucket — ADR-0027. One tenant: the operator's.
  const blobs = openConfiguredBlobStore(config)
  // The tenant's keys are in its settings; an older release's key files in the
  // data dir are imported once — ADR-0029.
  const tenancy = await SingleTenantProvider.open(db, blobs, {
    dataDir: config.dataDir,
    urls: tenantUrlsOf(config),
  })
  startBlobUpkeep(tenancy)

  // Links in emails and notifications open the PWA, wherever it is served.
  const createSender = createSmtpSender(smtpGreetingName(config.publicBaseUrl))
  // Roles live on the account unless an external IdP grants them by scope — ADR-0012.
  const access = accessPolicyOf(config.externalIdp)
  const emailDepsOf = (tenant: PhiloTenantContext): EmailDeps => ({ tenant, createSender, access })

  // Each tenant's devices are reached with its own keys — ADR-0029.
  const pushDepsOf = (tenant: PhiloTenantContext): PushDeps => ({ tenant, vapidKeys: tenant.keys.vapid.keys, access })
  // Queued ahead of any request: the server is not listening yet.
  void forEachTenant(tenancy, 'push: could not drop subscriptions for the old VAPID keys', (tenant) =>
    resetSubscriptionsForNewKeys(tenant, tenant.keys.vapid),
  )

  // Background work runs for every tenant — ADR-0029. The timed jobs walk the
  // tenants on each tick; the feed listeners subscribe once per tenant.
  // The daily follow-up digest, by email and push, best-effort — ADR-0017.
  startDigestRunner(tenancy, (tenant) => ({ tenant, createSender, access, push: pushDepsOf(tenant) }))
  // The one unattended writer — ADR-0014. Publishes its own moves.
  startRuleRunner(tenancy)
  // Messages to leads still queued, from before a restart or awaiting a retry — ADR-0019.
  startMessageSender(tenancy, (tenant) => ({ tenant, createSender }))
  for (const tenant of tenancy.tenants()) {
    startWebhookDelivery(tenant)
    // Ad-platform conversion tracking, for funnels an admin turned it on for — ADR-0015.
    startConversionDelivery(tenant)
    // "Reply received", by push and in-app, for a reply the receiver filed — ADR-0019, #144.
    startReplyNotifications({ tenant, push: pushDepsOf(tenant) })
  }

  const externalIdp = config.externalIdp === undefined ? undefined : createExternalIdp(config.externalIdp)
  // Each tenant's requests are answered by its own app, chosen by the host the
  // request was sent to — ADR-0030. One tenant here, so every host is its.
  const app = createTenantRouter(tenancy, (tenant) =>
    createApp({
      tenant,
      access,
      externalIdp,
      trustProxy: config.trustProxy,
      attachmentQuota: config.attachmentQuota,
      webHost: config.webHost,
      createEmailSender: createSender,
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
    changes: { listen: (listener) => tenancy.resolve().feed.listen(listener) },
    onListening: () => {
      onListening(config, db, tenancy, () =>
        forEachTenant(tenancy, 'email: unsent sweep', (tenant) => sweepUnsentEmails(emailDepsOf(tenant))),
      ).catch((error: unknown) => {
        console.error('startup after listening failed', error)
      })
    },
  }
}

async function onListening(
  config: Config,
  db: Db,
  tenancy: InboundTenants,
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
  startSmtpReceiver(config, tenancy, emailSettings.replyDomain)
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
function startSmtpReceiver(config: Config, tenants: InboundTenants, replyDomain: string): void {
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
