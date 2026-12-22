import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { readEmailSettings } from '../email/settings.ts'
import { pageHeaders } from '../forms/page.ts'
import { checkFormToken, signFormToken, tokenSecret } from '../forms/token.ts'
import { isReplyToken } from '../inbound/tokens.ts'
import { TokenBucket } from '../intake/rate-limit.ts'
import { clientKey } from '../client-key.ts'
import { isTimezone, localClock } from '../settings/zone.ts'
import type { EmailSenderFactory } from '../email/transport.ts'
import { formatMeetingTime, sendBookingEmails } from './notify.ts'
import { renderBookedPage, renderBookingPage, renderCancelPage, renderMissingPage, type DaySlots } from './page.ts'
import {
  book,
  bookingPageUrl,
  cancelBooking,
  cancelUrl,
  slotsFor,
  typeBySlug,
  typeRow,
  type Booker,
  type ExternalBusy,
} from './service.ts'
import { eq } from 'drizzle-orm'
import { bookings } from '../db/schema.ts'
import { translator, type TranslationKey } from '../i18n/catalog.ts'
import type { Language } from '../i18n/languages.ts'

/** Public booking pages — ADR-0036. No credential, like a form page. */

const MAX_BODY_BYTES = 16 * 1024
/** Bookings per caller: a burst of 10, then one a minute. */
const BURST = 10
const REFILL_PER_SECOND = 1 / 60

export interface BookingPageDeps {
  tenant: PhiloTenantContext
  createSender?: EmailSenderFactory | undefined
  trustProxy?: boolean | undefined
  external?: ExternalBusy | undefined
  now?: () => Date
}

function nonce(): string {
  return randomBytes(16).toString('base64')
}

function html(c: Context, body: string, nonceValue: string, status: 200 | 404 | 409 | 422 | 429 = 200) {
  return c.body(body, status, pageHeaders({ nonce: nonceValue, origins: [], redirectUrl: null }))
}

function tokenKey(slug: string): string {
  return `booking:${slug}`
}

/** Groups open slots by day on the display clock. */
function byDay(slots: Date[], timezone: string, language: Language): DaySlots[] {
  const dayLabel = new Intl.DateTimeFormat(language, {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
  const timeLabel = new Intl.DateTimeFormat(language, { timeZone: timezone, hour: 'numeric', minute: '2-digit' })
  const days = new Map<string, DaySlots>()
  for (const slot of slots) {
    const day = localClock(timezone, slot).today
    let entry = days.get(day)
    if (entry === undefined) {
      entry = { day, label: dayLabel.format(slot), slots: [] }
      days.set(day, entry)
    }
    entry.slots.push({ iso: slot.toISOString(), label: timeLabel.format(slot) })
  }
  return [...days.values()]
}

export function createBookingPageRoutes(deps: BookingPageDeps): Hono {
  const routes = new Hono()
  const bucket = new TokenBucket({ capacity: BURST, refillPerSecond: REFILL_PER_SECOND })
  const now = () => deps.now?.() ?? new Date()
  const leadLanguage = async () => (await readEmailSettings(deps.tenant.db)).leadLanguage

  async function page(
    c: Context,
    slug: string,
    state: { error?: TranslationKey<'bookings'>; values?: Record<string, string>; status?: 200 | 409 | 422 } = {},
  ) {
    const n = nonce()
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    const type = await typeBySlug(deps.tenant.db, slug)
    if (type === undefined || !type.enabled) return html(c, renderMissingPage(n, language), n, 404)
    const query = { ...c.req.query(), ...state.values }
    const { slots, timezone: business } = await slotsFor(deps.tenant, type, now(), deps.external)
    const timezone = isTimezone(query['tz']) ? query['tz'] : business
    const keep: Record<string, string> = {}
    if (typeof query['t'] === 'string' && isReplyToken(query['t'])) keep['t'] = query['t']
    if (isTimezone(query['tz'])) keep['tz'] = query['tz']
    const days = byDay(slots, timezone, language)
    const day = typeof query['day'] === 'string' ? days.find((entry) => entry.day === query['day']) : undefined
    const shown =
      day ??
      (typeof query['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query['day'])
        ? { day: query['day'], label: query['day'], slots: [] }
        : undefined)
    const body = renderBookingPage({
      nonce: n,
      language,
      businessName,
      typeName: type.name,
      durationMinutes: type.durationMinutes,
      location: type.location,
      timezone,
      askContact: keep['t'] === undefined,
      days,
      day: shown,
      keep,
      action: `${bookingPageUrl(deps.tenant, type.slug)}?day=${encodeURIComponent(shown?.day ?? '')}`,
      formToken: signFormToken(await tokenSecret(deps.tenant.db), tokenKey(type.slug), now()),
      error: state.error === undefined ? undefined : translator(language)('bookings', state.error),
      values: state.values,
    })
    return html(c, body, n, state.status ?? 200)
  }

  routes.get('/cancel/:token', async (c) => {
    const n = nonce()
    const token = c.req.param('token')
    const [row] = await deps.tenant.db.select().from(bookings).where(eq(bookings.cancelToken, token)).limit(1)
    const type = row === undefined ? undefined : await typeRow(deps.tenant.db, row.typeId)
    if (row === undefined || type === undefined) return html(c, renderMissingPage(n, await leadLanguage()), n, 404)
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    const timezone = (await slotsFor(deps.tenant, type, now())).timezone
    return html(
      c,
      renderCancelPage({
        nonce: n,
        language,
        businessName,
        typeName: type.name,
        durationMinutes: type.durationMinutes,
        location: type.location,
        when: formatMeetingTime(row.startsAt, timezone, language),
        state: row.status === 'cancelled' ? 'already' : 'confirm',
        action: cancelUrl(deps.tenant, token),
        rebookUrl: bookingPageUrl(deps.tenant, type.slug),
      }),
      n,
    )
  })

  routes.post('/cancel/:token', async (c) => {
    const n = nonce()
    const token = c.req.param('token')
    const result = await cancelBooking(deps.tenant, { token }, 'lead', now())
    if (!result.ok && result.error === 'not_found') return html(c, renderMissingPage(n, await leadLanguage()), n, 404)
    const [row] = await deps.tenant.db.select().from(bookings).where(eq(bookings.cancelToken, token)).limit(1)
    const type = row === undefined ? undefined : await typeRow(deps.tenant.db, row.typeId)
    if (row === undefined || type === undefined) return html(c, renderMissingPage(n, await leadLanguage()), n, 404)
    if (result.ok) {
      await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', row.leadId, 'system')
      await sendBookingEmails(
        deps.tenant,
        'cancelled',
        result.value.booking,
        type,
        result.value.timezone,
        deps.createSender,
      )
    }
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    const timezone = (await slotsFor(deps.tenant, type, now())).timezone
    return html(
      c,
      renderCancelPage({
        nonce: n,
        language,
        businessName,
        typeName: type.name,
        durationMinutes: type.durationMinutes,
        location: type.location,
        when: formatMeetingTime(row.startsAt, timezone, language),
        state: result.ok ? 'cancelled' : 'already',
        action: cancelUrl(deps.tenant, token),
        rebookUrl: bookingPageUrl(deps.tenant, type.slug),
      }),
      n,
    )
  })

  routes.get('/:slug', (c) => page(c, c.req.param('slug')))

  routes.post('/:slug', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.text('Too large', 413) }), async (c) => {
    const slug = c.req.param('slug')
    const type = await typeBySlug(deps.tenant.db, slug)
    if (type === undefined || !type.enabled) {
      const n = nonce()
      return html(c, renderMissingPage(n, await leadLanguage()), n, 404)
    }
    const raw = await c.req.parseBody()
    const field = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string) : '')
    const values: Record<string, string> = {}
    for (const key of ['name', 'email', 'phone', 't', 'tz'])
      if (field(key) !== '') values[key] = field(key).slice(0, 320)

    if (!bucket.take(clientKey(c, deps.trustProxy))) {
      return page(c, slug, {
        error: 'tooMany',
        values,
        status: 409,
      })
    }
    // A filled honeypot or a too-fast post is a bot: it sees nothing different and books nothing.
    const check = checkFormToken(await tokenSecret(deps.tenant.db), tokenKey(slug), field('_t'), now())
    if (field('_hp') !== '' || check === 'too_fast') {
      const n = nonce()
      const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
      return html(
        c,
        renderBookedPage({
          nonce: n,
          language,
          businessName,
          typeName: type.name,
          durationMinutes: type.durationMinutes,
          location: type.location,
          when: translator(language)('bookings', 'timeYouPicked'),
          cancelUrl: undefined,
          emailed: false,
        }),
        n,
      )
    }
    if (check !== 'ok') return page(c, slug, { error: 'expired', values, status: 422 })

    const start = new Date(field('start'))
    if (Number.isNaN(start.getTime())) return page(c, slug, { error: 'pickTime', values, status: 422 })
    const token = field('t')
    const booker: Booker = isReplyToken(token)
      ? { token }
      : { name: field('name'), email: field('email'), phone: field('phone') }
    const result = await book(deps.tenant, type, start, booker, now(), deps.external)
    if (!result.ok) {
      const message = result.error === 'slot_unavailable' ? ('taken' as const) : ('needContact' as const)
      return page(c, slug, { error: message, values, status: result.error === 'slot_unavailable' ? 409 : 422 })
    }
    const { booking, timezone } = result.value
    await deps.tenant.feed.publishLead(deps.tenant.db, 'lead.updated', booking.leadId, 'system')
    await sendBookingEmails(deps.tenant, 'booked', booking, type, timezone, deps.createSender)
    const n = nonce()
    const { businessName, leadLanguage: language } = await readEmailSettings(deps.tenant.db)
    const display = isTimezone(values['tz']) ? values['tz'] : timezone
    return html(
      c,
      renderBookedPage({
        nonce: n,
        language,
        businessName,
        typeName: type.name,
        durationMinutes: type.durationMinutes,
        location: type.location,
        when: formatMeetingTime(booking.startsAt, display, language),
        cancelUrl: cancelUrl(deps.tenant, booking.cancelToken),
        emailed: true,
      }),
      n,
    )
  })

  return routes
}
