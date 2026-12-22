import { and, asc, eq, sql } from 'drizzle-orm'
import { asNumber } from '../db/dialect.ts'
import { hasAccess, ACCOUNT_COLUMNS, ROLES_ON_ACCOUNTS, type AccessPolicy } from '../auth/access.ts'
import type { Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import { leads, pipelines, stages, users } from '../db/schema.ts'
import { isEmailConfigured, readEmailSettings } from '../email/settings.ts'
import { smtpSender, type EmailSenderFactory } from '../email/transport.ts'
import { isOverdue, nextStepCondition } from '../leads/next-step.ts'
import { sendPushToUsers, type PushDeps } from '../push/service.ts'
import { translator, type Translate } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, isLanguage, type Language } from '../i18n/languages.ts'
import {
  localClock,
  readDigestHour,
  readDigestLastSent,
  readTimezone,
  writeDigestLastSent,
  type LocalClock,
} from '../settings/zone.ts'

/**
 * The daily follow-up digest — ADR-0017: once a day, at an admin-set local
 * hour, every user with access who has not turned it off gets the leads whose
 * next step is due, by email and push. Best-effort on both channels: the
 * overdue badge and the Follow-ups list show the same thing whenever someone
 * opens Philo, so a digest that fails is not resent.
 */

/** Leads listed in the email; the rest are counted. */
export const DIGEST_EMAIL_LIMIT = 50

/** The sweep's pace. It only has to notice the hour turning. */
export const DIGEST_SWEEP_MS = 60_000

/** The list the Follow-ups tab shows; the digest's links open it. */
export const FOLLOW_UPS_PATH = '/follow-ups'

export interface DigestDeps {
  /** The tenant this instance serves — ADR-0027, ADR-0028. */
  tenant: PhiloTenantContext
  createSender?: EmailSenderFactory | undefined
  access?: AccessPolicy | undefined
  /** Unset: no push, as when VAPID keys are not loaded (tests). */
  push?: PushDeps | undefined
}

export interface DigestItem {
  id: number
  name: string | null
  email: string | null
  phone: string | null
  funnelName: string
  stageName: string
  at: string
  note: string | null
  overdue: boolean
}

export interface DueFollowUps {
  items: DigestItem[]
  total: number
  overdue: number
}

/** Due, non-spam next steps, overdue first (soonest first is overdue first), up to the email limit. */
export async function dueFollowUps(db: Executor, clock: LocalClock): Promise<DueFollowUps> {
  const where = and(eq(leads.isSpam, false), nextStepCondition('due', clock))
  const rows = await db
    .select({
      id: leads.id,
      name: leads.name,
      email: leads.email,
      phone: leads.phone,
      funnelName: pipelines.name,
      stageName: stages.name,
      at: leads.nextStepAt,
      note: leads.nextStepNote,
    })
    .from(leads)
    .innerJoin(stages, eq(stages.id, leads.currentStageId))
    .innerJoin(pipelines, eq(pipelines.id, stages.pipelineId))
    .where(where)
    .orderBy(asc(leads.nextStepAt), asc(leads.id))
    .limit(DIGEST_EMAIL_LIMIT)
  const [counts] = await db
    .select({
      total: asNumber(sql<number>`count(*)`),
      overdue: asNumber(sql<number>`coalesce(sum(CASE WHEN ${nextStepCondition('overdue', clock)} THEN 1 ELSE 0 END), 0)`),
    })
    .from(leads)
    .where(where)
  return {
    items: rows.map((row) => ({ ...row, at: row.at ?? '', overdue: row.at !== null && isOverdue(row.at, clock) })),
    total: counts?.total ?? 0,
    overdue: counts?.overdue ?? 0,
  }
}

/** Who gets it: every account with access that has not turned it off — ADR-0017. */
export async function digestRecipients(
  db: Executor,
  policy: AccessPolicy,
  now = new Date(),
): Promise<{ id: number; email: string; language: Language }[]> {
  return (await db
    .select({ ...ACCOUNT_COLUMNS, followUpDigest: users.followUpDigest, language: users.language })
    .from(users)
    .orderBy(asc(users.id)))
    .filter((row) => row.followUpDigest && hasAccess(row, policy, now))
    .map((row) => ({
      id: row.id,
      email: row.email,
      language: isLanguage(row.language) ? row.language : DEFAULT_LANGUAGE,
    }))
}

/**
 * `Tue, Dec 8` or `Tue, Dec 8, 2:00 PM`: the stored wall-clock value, read
 * as written. Formatted in UTC so the server's own zone cannot shift it.
 */
export function formatNextStepAt(at: string, language: Language = DEFAULT_LANGUAGE): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(at)
  if (match === null) return at
  const [, year, month, day, hour, minute] = match
  const timed = hour !== undefined
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour ?? 0), Number(minute ?? 0)))
  return date.toLocaleString(language === 'en' ? 'en-US' : language, {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(timed ? { hour: 'numeric', minute: '2-digit' } : {}),
  })
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}

/** "3 follow-ups due (1 overdue)". */
export function digestHeadline(due: DueFollowUps, t: Translate = translator()): string {
  const head = t('digest', 'headline', { count: due.total })
  return due.overdue === 0 ? head : `${head} ${t('digest', 'overdueCount', { count: due.overdue })}`
}

function titleOf(item: DueFollowUps['items'][number], t: Translate): string {
  return item.name ?? item.email ?? item.phone ?? t('digest', 'lead', { id: item.id })
}

/** The app URL without trailing slashes. A loop rather than `/\/+$/`, which backtracks on a long run of slashes. */
function base(appUrl: string): string {
  let end = appUrl.length
  while (end > 0 && appUrl[end - 1] === '/') end -= 1
  return appUrl.slice(0, end)
}

/**
 * The email: fixed text, not an editable template, because it is a working
 * list for the people who use Philo, not a message to a lead. Everything from
 * a lead is escaped.
 */
export function renderDigestEmail(
  due: DueFollowUps,
  appUrl: string,
  businessName: string,
  language: Language = DEFAULT_LANGUAGE,
): { subject: string; html: string } {
  const t = translator(language)
  const root = base(appUrl)
  const rows = due.items
    .map((item) => {
      const title = titleOf(item, t)
      const when = `${formatNextStepAt(item.at, language)}${item.overdue ? ` — ${t('digest', 'overdue')}` : ''}`
      const note = item.note === null ? '' : `<br>${escapeHtml(item.note)}`
      return (
        `<li><a href="${root}/leads/${item.id}">${escapeHtml(title)}</a> · ${escapeHtml(item.funnelName)}, ` +
        `${escapeHtml(item.stageName)}<br><strong>${escapeHtml(when)}</strong>${note}</li>`
      )
    })
    .join('\n')
  const more = due.total > due.items.length ? `<p>${t('digest', 'more', { count: due.total - due.items.length })}</p>` : ''
  const subject = `${digestHeadline(due, t)}${businessName === '' ? '' : ` · ${businessName}`}`
  const html =
    `<p>${escapeHtml(digestHeadline(due, t))}.</p>\n<ul>\n${rows}\n</ul>\n${more}\n` +
    `<p><a href="${root}${FOLLOW_UPS_PATH}">${escapeHtml(t('digest', 'open'))}</a></p>\n` +
    `<p style="color:#5b6672;font-size:12px">${escapeHtml(t('digest', 'footer'))}</p>`
  return { subject: escapeHtmlSubject(subject), html }
}

/** A subject is a header, not HTML: only line breaks have to go. */
function escapeHtmlSubject(subject: string): string {
  return subject.replace(/[\r\n]+/g, ' ')
}

export interface DigestOutcome {
  due: number
  emailed: number
  pushedTo: number
}

/** Sends today's digest now, whatever the hour. Never throws. */
export async function sendDigest(deps: DigestDeps, now = new Date()): Promise<DigestOutcome> {
  const outcome: DigestOutcome = { due: 0, emailed: 0, pushedTo: 0 }
  try {
    const { db } = deps.tenant
    const clock = localClock(await readTimezone(db), now)
    const due = await dueFollowUps(db, clock)
    outcome.due = due.total
    if (due.total === 0) return outcome
    const recipients = await digestRecipients(db, deps.access ?? ROLES_ON_ACCOUNTS, now)
    if (recipients.length === 0) return outcome

    const config = await readEmailSettings(db)
    if (isEmailConfigured(config)) {
      const emails = new Map<Language, { subject: string; html: string }>()
      const emailIn = (language: Language) => {
        let email = emails.get(language)
        if (email === undefined) {
          email = renderDigestEmail(due, deps.tenant.urls.appUrl, config.businessName, language)
          emails.set(language, email)
        }
        return email
      }
      const send = (deps.createSender ?? smtpSender)(config)
      // One message each: colleagues' addresses are not shared on a header,
      // and one refused address does not cost the others theirs.
      for (const recipient of recipients) {
        try {
          const { subject, html } = emailIn(recipient.language)
          const { accepted } = await send({ to: [recipient.email], subject, html })
          if (accepted.length > 0) outcome.emailed += 1
        } catch (error: unknown) {
          console.error(`follow-up digest: email to user ${recipient.id} failed`, error)
        }
      }
    }

    if (deps.push !== undefined) {
      // One notification per language, each to the people who read it.
      const byLanguage = new Map<Language, Set<number>>()
      for (const recipient of recipients) {
        const ids = byLanguage.get(recipient.language) ?? new Set<number>()
        ids.add(recipient.id)
        byLanguage.set(recipient.language, ids)
      }
      for (const [language, ids] of byLanguage) {
        const t = translator(language)
        const names = due.items
          .slice(0, 3)
          .map((item) => titleOf(item, t))
          .join(', ')
        await sendPushToUsers(
          deps.push,
          ids,
          {
            title: digestHeadline(due, t),
            body: due.total > 3 ? t('digest', 'andMore', { names, count: due.total - 3 }) : names,
            navigate: `${base(deps.tenant.urls.appUrl)}${FOLLOW_UPS_PATH}`,
            tag: 'philo-follow-ups',
          },
          'follow-up digest',
        )
      }
      outcome.pushedTo = recipients.length
    }
  } catch (error: unknown) {
    console.error('follow-up digest failed', error)
  }
  return outcome
}

/**
 * Sends today's digest if it is owed: the local hour has reached the digest
 * hour, and it has not gone out today. The date is stored before sending, so
 * a crash mid-send skips the day rather than sending twice; a missed hour
 * (the instance was down) is made up later the same local day, never the next.
 */
export async function runDigestIfOwed(deps: DigestDeps, now = new Date()): Promise<DigestOutcome | undefined> {
  // Settings stay synchronous until their own pass: shared leaf helpers convert last — ADR-0028.
  const { db } = deps.tenant
  const clock = localClock(await readTimezone(db), now)
  if (clock.hour < await readDigestHour(db)) return undefined
  if (await readDigestLastSent(db) === clock.today) return undefined
  await writeDigestLastSent(db, clock.today)
  return sendDigest(deps, now)
}

/**
 * The in-process sweep: every minute and at boot, `unref`'d, like the rule
 * runner, for each tenant in turn — ADR-0029. `depsFor` builds a tenant's deps.
 */
export function startDigestRunner(
  tenants: Tenants,
  depsFor: (ctx: PhiloTenantContext) => DigestDeps,
  intervalMs = DIGEST_SWEEP_MS,
): () => void {
  return startTenantJob(tenants, 'follow-up digest: sweep', (ctx) => runDigestIfOwed(depsFor(ctx)), intervalMs)
}
