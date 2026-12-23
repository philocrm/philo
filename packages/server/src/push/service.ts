import https from 'node:https'
import webpush, { WebPushError, type RequestDetails } from 'web-push'
import type { Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { activeAdmins, ROLES_ON_ACCOUNTS, type AccessPolicy } from '../auth/access.ts'
import { findLead, type LeadRecord } from '../leads/service.ts'
import type { LeadCreatedHook } from '../notify.ts'
import { urlUnder } from '../trim-slashes.ts'
import { PUSH_AGENT } from './destination.ts'
import { holdAlertText, type AlertText, type ReadAlertText } from './details.ts'
import { vapidSubject, type VapidKeys, type VapidKeysResult } from './keys.ts'
import {
  deleteAllSubscriptions,
  deleteSubscription,
  deliverableSubscriptions,
  sweepLapsedSubscriptions,
  type StoredSubscription,
} from './subscriptions.ts'

/**
 * The Declarative Web Push magic number — the format's version tag, and what
 * tells a user agent this payload can be rendered without waking a service
 * worker. Safari 18.4+ takes that path; everyone else lands in web/src/sw.js,
 * which reads the same `notification` object.
 */
const DECLARATIVE_WEB_PUSH_VERSION = 8030

/**
 * How long a push service should hold the message for a device that is offline.
 * A new lead is worth delivering late; it is not worth delivering tomorrow, and
 * the email has arrived regardless.
 */
const TTL_SECONDS = 6 * 60 * 60

/**
 * Deadline on a whole send, from connecting to the last byte of the answer. An
 * endpoint is a URL an authenticated caller chose, so one that accepts the
 * connection and then says nothing — or dribbles a byte at a time — must not
 * keep its socket, or the send slot it holds, past this. A real push service
 * answers in well under a second.
 */
const SEND_DEADLINE_MS = 10_000

/**
 * Sends in flight at once, across every lead the hook is handed. Each is an
 * outbound socket to a host a signed-in user chose, so a burst of leads queues
 * behind these rather than opening one socket per stored subscription per lead.
 */
const MAX_CONCURRENT_PUSH_SENDS = 4

/** Nothing on a phone's lock screen reads past this, and a push has a size budget. */
const MAX_TEXT_LENGTH = 200

/**
 * A push a receiver could not accept, ever: the subscription is gone. 404 is the
 * endpoint never existing, 410 is it having expired — every push service answers
 * one of the two, and both mean the row is dead rather than the send being
 * unlucky. Anything else (a 429, a 500, a timeout) is the service having a bad
 * moment and is left alone.
 */
const DEAD_SUBSCRIPTION_STATUSES: ReadonlySet<number> = new Set([404, 410])

/** A notification in the declarative format. The app's live stream shows these words as they are. */
export interface DeclarativeNotification {
  web_push: number
  notification: {
    title: string
    body: string
    /** Where a tap lands. Required by the declarative format, and read by sw.js. */
    navigate: string
    /** Collapses a repeat for the same lead instead of stacking a second banner. */
    tag: string
  }
}

/**
 * One alert, in the two forms it goes out in — ADR-0046. A push sends `alert`,
 * which must name no one and quote nothing; the device that wakes fetches the
 * words of `notification` itself.
 */
export interface PushAlert {
  notification: DeclarativeNotification['notification']
  alert: AlertText
}

/** Substituted in tests. Production gets `web-push`. */
export type SendPush = (subscription: StoredSubscription, payload: string) => Promise<unknown>

export interface PushDeps {
  /** The tenant whose devices are reached — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  vapidKeys: VapidKeys
  send?: SendPush | undefined
  /** Whose devices count — ADR-0012. Unset: roles live on the account. */
  access?: AccessPolicy | undefined
}

function clamp(value: string): string {
  return value.length <= MAX_TEXT_LENGTH ? value : `${value.slice(0, MAX_TEXT_LENGTH - 1)}…`
}

/** What the push itself says for each kind of lead alert — ADR-0046. Never about the lead. */
const NEW_LEAD_ALERT: AlertText = { title: 'New lead', body: 'Open Philo to see the details.' }
const REPLY_ALERT: AlertText = { title: 'Reply received', body: 'Open Philo to read it.' }
const VISIT_ALERT: AlertText = { title: 'A lead is back on your site', body: 'Open Philo to see who.' }

/**
 * What the banner says. The name if there is one — a lead reachable only by
 * phone has none, and "New lead" is still the fact worth waking someone for.
 * The body carries whatever contact detail exists, so the operator can decide
 * whether to open the app without opening the app.
 */
export function buildLeadNotification(lead: LeadRecord, appUrl: string): DeclarativeNotification {
  const name = lead.name?.trim() ?? ''
  const details = [lead.email, lead.phone, lead.source]
    .map((value) => value?.trim() ?? '')
    .filter((value) => value !== '')
  return {
    web_push: DECLARATIVE_WEB_PUSH_VERSION,
    notification: {
      title: clamp(name === '' ? 'New lead' : `New lead: ${name}`),
      body: clamp(details.length === 0 ? 'Open Philo to see the details.' : details.join(' · ')),
      navigate: urlUnder(appUrl, `/leads/${lead.id}`),
      tag: `philo-lead-${lead.id}`,
    },
  }
}

/**
 * A reply arrived. Names the lead as the new-lead banner does, and never the
 * mail's subject or words — ADR-0019. Its own tag, so it does not replace a
 * new-lead banner, while a second reply replaces the first.
 */
export function buildReplyNotification(lead: LeadRecord, appUrl: string): DeclarativeNotification {
  const name = lead.name?.trim() ?? ''
  const who = name !== '' ? name : (lead.email?.trim() ?? '')
  return {
    web_push: DECLARATIVE_WEB_PUSH_VERSION,
    notification: {
      title: clamp(who === '' ? 'Reply received' : `Reply from ${who}`),
      body: 'Open Philo to read it.',
      navigate: urlUnder(appUrl, `/leads/${lead.id}`),
      tag: `philo-reply-${lead.id}`,
    },
  }
}

/**
 * A known lead started a new visit on the operator's site — ADR-0037, 16.2.
 * Names the lead and the page they landed on; at most one a day per lead,
 * decided where the visit is recorded.
 */
export function buildVisitNotification(lead: LeadRecord, landingPath: string, appUrl: string): DeclarativeNotification {
  const name = lead.name?.trim() ?? ''
  const who = name !== '' ? name : (lead.email?.trim() ?? '')
  return {
    web_push: DECLARATIVE_WEB_PUSH_VERSION,
    notification: {
      title: clamp(who === '' ? 'A lead is back on your site' : `${who} is back on your site`),
      body: clamp(`Landed on ${landingPath}`),
      navigate: urlUnder(appUrl, `/leads/${lead.id}`),
      tag: `philo-visit-${lead.id}`,
    },
  }
}

/**
 * The earliest account, as fallback contact for the VAPID `sub` claim. Only
 * consulted for a non-https base URL — see `vapidSubject`.
 */
async function firstAdminEmail(db: Executor, policy: AccessPolicy): Promise<string | undefined> {
  return (await activeAdmins(db, policy))[0]?.email
}

function realSend(keys: VapidKeys, subject: string): SendPush {
  return (subscription, payload) => {
    let details: RequestDetails
    try {
      details = webpush.generateRequestDetails(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        payload,
        {
          TTL: TTL_SECONDS,
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
        },
      )
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    return post(details)
  }
}

/**
 * The request `web-push` would make, made here so it has a deadline: the
 * library's own `timeout` is socket inactivity, which a trickle never trips,
 * and it buffers whatever body the endpoint chooses to send back.
 */
function post(details: RequestDetails): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      details.endpoint,
      {
        method: details.method,
        headers: details.headers,
        signal: AbortSignal.timeout(SEND_DEADLINE_MS),
        // The stored endpoint was checked when it was saved, but a name can
        // resolve differently now; this agent refuses to dial a non-public address.
        agent: PUSH_AGENT,
      },
      (response) => {
        // Nothing in the answer but its status is used; drain it unread.
        response.resume()
        response.on('end', () => {
          const status = response.statusCode ?? 0
          if (status >= 200 && status <= 299) return resolve()
          reject(new WebPushError('Received unexpected response code', status, {}, '', details.endpoint))
        })
        response.on('error', reject)
        response.on('close', () => reject(new Error('push response closed before it ended')))
      },
    )
    request.on('error', reject)
    request.end(details.body ?? undefined)
  })
}

/** Runs each task once fewer than `limit` are running; the rest wait in order. */
export type SendSlots = (task: () => Promise<void>) => Promise<void>

function sendSlots(limit: number): SendSlots {
  let running = 0
  const waiting: (() => void)[] = []
  return async (task) => {
    if (running < limit) running += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      await task()
    } finally {
      // A finished task hands its slot straight to the next in line, so a
      // newcomer cannot slip in between and push the count past the limit.
      const next = waiting.shift()
      if (next === undefined) running -= 1
      else next()
    }
  }
}

/** A subscription the push service says no longer exists. */
function isDead(error: unknown): boolean {
  return error instanceof WebPushError && DEAD_SUBSCRIPTION_STATUSES.has(error.statusCode)
}

/**
 * Pushes the new lead to every subscribed browser, and forgets the ones that
 * have gone away.
 *
 * Never throws and never rejects: ADR-0004 makes push the best-effort channel
 * behind a guaranteed email, and DESIGN.md (Intake endpoint) puts every
 * downstream failure behind the 201 the form already has. A subscription that
 * fails is logged and skipped — one dead phone must not cost another its
 * notification.
 *
 * `slots` bounds how many sends are open at once. The hook passes one shared
 * set for every lead, so the bound holds across leads, not just within one.
 */
export async function sendNewLeadPush(
  deps: PushDeps,
  leadId: number,
  slots: SendSlots = sendSlots(MAX_CONCURRENT_PUSH_SENDS),
): Promise<void> {
  await sendLeadPush(deps, leadId, buildLeadNotification, NEW_LEAD_ALERT, 'new-lead', slots)
}

/**
 * "Reply received" for a lead, to the same devices as a new lead — ADR-0019,
 * "Changes and reply notifications". Never throws and never rejects.
 */
export async function sendReplyPush(
  deps: PushDeps,
  leadId: number,
  slots: SendSlots = sendSlots(MAX_CONCURRENT_PUSH_SENDS),
): Promise<void> {
  await sendLeadPush(deps, leadId, buildReplyNotification, REPLY_ALERT, 'reply', slots)
}

/** One notification about one lead to every deliverable device. Never throws. */
async function sendLeadPush(
  deps: PushDeps,
  leadId: number,
  build: (lead: LeadRecord, appUrl: string) => DeclarativeNotification,
  alert: AlertText,
  what: string,
  slots: SendSlots,
): Promise<void> {
  const read = async () => {
    const lead = await findLead(deps.tenant.db, leadId)
    // Belt to the callers' braces: intake and the promotion route both withhold
    // the hook for a quarantined lead already.
    return lead === undefined || lead.isSpam ? undefined : build(lead, deps.tenant.urls.appUrl).notification
  }
  try {
    const notification = await read()
    if (notification === undefined) return
    await deliver(deps, 'everyone', { notification, alert }, read, `lead ${leadId}`, slots)
  } catch (error: unknown) {
    console.error(`lead ${leadId}: ${what} push failed`, error)
  }
}

/**
 * A notification that is not about one new lead — a chat, the daily follow-up
 * digest (ADR-0017) — to the devices of the given accounts, or of everyone with
 * access. Best-effort like every push: never throws, logs and skips a failing
 * device, prunes a dead one.
 */
export async function sendPushToUsers(
  deps: PushDeps,
  userIds: ReadonlySet<number> | 'everyone',
  push: PushAlert,
  label: string,
): Promise<void> {
  try {
    if (userIds !== 'everyone' && userIds.size === 0) return
    const { title, body } = push.notification
    const read = async () => ({ title: clamp(title), body: clamp(body) })
    await deliver(deps, userIds, push, read, label, sendSlots(MAX_CONCURRENT_PUSH_SENDS))
  } catch (error: unknown) {
    console.error(`${label}: push failed`, error)
  }
}

/**
 * The alert to each deliverable device of these accounts, each with its own
 * token for the words. A device that fails costs no other its notification.
 */
async function deliver(
  deps: PushDeps,
  userIds: ReadonlySet<number> | 'everyone',
  { notification, alert }: PushAlert,
  read: ReadAlertText,
  label: string,
  slots: SendSlots,
): Promise<void> {
  const { db } = deps.tenant
  const policy = deps.access ?? ROLES_ON_ACCOUNTS
  const only = userIds === 'everyone' ? undefined : userIds
  // The send path is where a lapsed device would be reached, so it is where
  // the lapse is swept.
  await sweepLapsedSubscriptions(db, policy)
  const subscriptions = await deliverableSubscriptions(
    db,
    policy,
    new Date(),
    only,
  )
  if (subscriptions.length === 0) return
  const send = deps.send ?? (await buildSender(deps))
  if (send === undefined) return
  const plain = { title: alert.title, body: alert.body, navigate: notification.navigate, tag: notification.tag }
  const saysAll = alert.title === notification.title && alert.body === notification.body
  const payloadFor = ({ endpoint }: StoredSubscription): string => {
    if (saysAll) return JSON.stringify({ web_push: DECLARATIVE_WEB_PUSH_VERSION, notification: plain })
    // Asked again when the device calls: a password change or a lost role
    // since then has taken the device away, and the words with it.
    const readForDevice = async () => {
      const devices = await deliverableSubscriptions(db, policy, new Date(), only)
      return devices.some((one) => one.endpoint === endpoint) ? read() : undefined
    }
    return JSON.stringify({
      web_push: DECLARATIVE_WEB_PUSH_VERSION,
      // Safari runs the service worker only for a mutable push, and shows `plain` if that fails.
      mutable: true,
      notification: { ...plain, data: { details: holdAlertText(deps.tenant, readForDevice, TTL_SECONDS) } },
    })
  }
  await Promise.all(
    subscriptions.map((subscription) =>
      slots(async () => {
        try {
          await send(subscription, payloadFor(subscription))
        } catch (error: unknown) {
          await handleSendFailure(db, label, subscription, error)
        }
      }),
    ),
  )
}

/** Undefined when there is no usable VAPID subject, which is a send that cannot be signed. */
async function buildSender(deps: PushDeps): Promise<SendPush | undefined> {
  const subject = vapidSubject(deps.tenant.urls.appUrl, await firstAdminEmail(deps.tenant.db, deps.access ?? ROLES_ON_ACCOUNTS))
  if (subject === undefined) {
    console.warn(
      'push: no VAPID contact could be determined, so no notification was sent. ' +
        'Set PHILO_PUBLIC_BASE_URL to the https URL you serve on.',
    )
    return undefined
  }
  return realSend(deps.vapidKeys, subject)
}

async function handleSendFailure(db: Executor, label: string, subscription: StoredSubscription, error: unknown): Promise<void> {
  if (isDead(error)) {
    // Pruned rather than retried: the browser threw the subscription away, and
    // the row would otherwise be attempted on every lead forever.
    try {
      await deleteSubscription(db, subscription.endpoint)
    } catch (deleteError: unknown) {
      console.error('push: could not prune a dead subscription', deleteError)
    }
    return
  }
  if (error instanceof WebPushError && error.statusCode === 403) {
    // Worth naming: this is what a stored subscription answers after the VAPID
    // pair it was made with was replaced. Re-subscribing in Settings fixes it.
    console.error(
      `${label}: push refused the VAPID key for ${subscription.endpoint}. ` +
        'Turn notifications off and on again in Settings to re-subscribe.',
    )
    return
  }
  console.error(`${label}: push failed for ${subscription.endpoint}`, error)
}

/**
 * Clears out subscriptions a regenerated keypair has orphaned. A row made with
 * the old pair can only ever answer 403 — never the 404 or 410 that prunes one
 * — so without this it would be attempted on every lead for the life of the
 * instance. Returns how many were dropped; zero on an ordinary boot.
 */
export async function resetSubscriptionsForNewKeys(ctx: PhiloTenantContext, vapid: VapidKeysResult): Promise<number> {
  if (!vapid.generated) return 0
  const dropped = await deleteAllSubscriptions(ctx.db)
  if (dropped > 0) {
    console.warn(
      `note: a new VAPID keypair was generated, so ${dropped} push subscription(s) were dropped. ` +
        'Turn notifications back on in Settings to re-subscribe.',
    )
  }
  return dropped
}

/** What `AppOptions.onLeadCreated` is wired to in production — see src/index.ts. */
export function createLeadPushHook(deps: PushDeps): LeadCreatedHook {
  const slots = sendSlots(MAX_CONCURRENT_PUSH_SENDS)
  return (lead) => {
    void sendNewLeadPush(deps, lead.id, slots)
  }
}

/** "Back on site" pushes, sharing one bound on open sends — see tracking/alerts.ts. */
export function createVisitPusher(deps: PushDeps): (leadId: number, landingPath: string) => void {
  const slots = sendSlots(MAX_CONCURRENT_PUSH_SENDS)
  return (leadId, landingPath) => {
    void sendLeadPush(
      deps,
      leadId,
      (lead, appUrl) => buildVisitNotification(lead, landingPath, appUrl),
      VISIT_ALERT,
      'visit',
      slots,
    )
  }
}

/** "Reply received" pushes, sharing one bound on open sends — see push/replies.ts. */
export function createReplyPusher(deps: PushDeps): (leadId: number) => void {
  const slots = sendSlots(MAX_CONCURRENT_PUSH_SENDS)
  return (leadId) => {
    void sendReplyPush(deps, leadId, slots)
  }
}
