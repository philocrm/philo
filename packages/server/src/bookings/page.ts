import { escapeHtml } from '../escape-html.ts'
import { translator, type Translate } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, type Language } from '../i18n/languages.ts'

/**
 * The booking page — ADR-0036. Plain HTML that works without JavaScript; one
 * small script, allowed by nonce, asks for the visitor's own time zone once.
 */

export interface DaySlots {
  /** `YYYY-MM-DD` on the display clock. */
  day: string
  label: string
  slots: { iso: string; label: string }[]
}

export interface BookingPageInput {
  nonce: string
  /** The business's lead language — ADR-0040. */
  language: Language
  businessName: string
  typeName: string
  durationMinutes: number
  location: string
  timezone: string
  /** Asked when no lead token came with the link. */
  askContact: boolean
  days: DaySlots[]
  /** The day being shown, or undefined for the list of days. */
  day: DaySlots | undefined
  /** The query to keep on every link: `t` and `tz`. */
  keep: Record<string, string>
  action: string
  formToken: string
  error?: string | undefined
  values?: { name?: string; email?: string; phone?: string } | undefined
}

const STYLE = `*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1c1f24;background:#f4f5f7}
main{max-width:40rem;margin:2rem auto;padding:2rem;background:#fff;border-radius:12px}h1{font-size:1.5rem;margin:0 0 .25rem}
.business,.meta,.tz{margin:0 0 1rem;color:#5b6170;font-size:.9rem}.days{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(11rem,1fr));gap:.5rem}
.days a{display:block;padding:.6rem .8rem;border:1px solid #c5c9d3;border-radius:8px;color:#1c1f24;text-decoration:none}.days a:hover,.days a:focus{border-color:#2457d6}
fieldset{border:0;margin:0 0 1rem;padding:0}legend,label{display:block;font-weight:600;margin:0 0 .35rem}.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(7rem,1fr));gap:.5rem}
.slot{display:flex;gap:.4rem;align-items:center;font-weight:400;border:1px solid #c5c9d3;border-radius:8px;padding:.5rem .6rem}
input[type=text],input[type=email],input[type=tel]{width:100%;padding:.6rem .7rem;font:inherit;border:1px solid #c5c9d3;border-radius:8px;margin:0 0 1rem}
button{background:#2457d6;color:#fff;border:0;border-radius:8px;padding:.7rem 1.4rem;font:inherit;font-weight:600;cursor:pointer}
.error{color:#b3261e}.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}a{color:#2457d6}`

function query(keep: Record<string, string>, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ ...keep, ...extra })
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}

function shell(title: string, nonce: string, body: string, askZone: boolean, language: Language): string {
  // Once, when the link carries no zone: reload with the browser's own.
  const script = askZone
    ? `<script nonce="${nonce}">(()=>{try{const z=Intl.DateTimeFormat().resolvedOptions().timeZone;const u=new URL(location.href);if(z&&!u.searchParams.has('tz')){u.searchParams.set('tz',z);location.replace(u.toString())}}catch{}})()</script>`
    : ''
  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>${script}</body></html>`
}

function header(
  input: Pick<BookingPageInput, 'businessName' | 'typeName' | 'durationMinutes' | 'location'>,
  t: Translate,
): string {
  const meta = [
    t('bookings', 'minutes', { count: input.durationMinutes }),
    ...(input.location === '' ? [] : [input.location]),
  ].join(' · ')
  return `${input.businessName === '' ? '' : `<p class="business">${escapeHtml(input.businessName)}</p>`}<h1>${escapeHtml(input.typeName)}</h1><p class="meta">${escapeHtml(meta)}</p>`
}

export function renderBookingPage(input: BookingPageInput): string {
  const t = translator(input.language)
  const zone = `<p class="tz">${escapeHtml(t('bookings', 'timesIn', { zone: input.timezone.replaceAll('_', ' ') }))}</p>`
  const error = input.error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(input.error)}</p>`
  let body: string
  if (input.day === undefined) {
    body =
      input.days.length === 0
        ? `<p>${escapeHtml(t('bookings', 'noneOpen'))}</p>`
        : `<h2>${escapeHtml(t('bookings', 'pickDay'))}</h2><ul class="days">${input.days
            .map(
              (day) =>
                `<li><a href="${escapeHtml(query(input.keep, { day: day.day }))}">${escapeHtml(day.label)}</a></li>`,
            )
            .join('')}</ul>`
  } else {
    const values = input.values ?? {}
    const contact = input.askContact
      ? `<label for="name">${escapeHtml(t('bookings', 'yourName'))}</label><input type="text" id="name" name="name" required maxlength="200" autocomplete="name" value="${escapeHtml(values.name ?? '')}">
<label for="email">${escapeHtml(t('bookings', 'email'))}</label><input type="email" id="email" name="email" required maxlength="320" autocomplete="email" value="${escapeHtml(values.email ?? '')}">
<label for="phone">${escapeHtml(t('bookings', 'phone'))}</label><input type="tel" id="phone" name="phone" maxlength="200" autocomplete="tel" value="${escapeHtml(values.phone ?? '')}">`
      : ''
    const hidden = Object.entries(input.keep)
      .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
      .join('')
    body = `<p><a href="${escapeHtml(query(input.keep))}">${escapeHtml(t('bookings', 'otherDays'))}</a></p><h2>${escapeHtml(input.day.label)}</h2>${
      input.day.slots.length === 0
        ? `<p>${escapeHtml(t('bookings', 'noneThisDay'))}</p>`
        : `<form method="post" action="${escapeHtml(input.action)}">${hidden}<input type="hidden" name="_t" value="${escapeHtml(input.formToken)}"><div class="hp" aria-hidden="true"><label for="_hp">${escapeHtml(t('bookings', 'leaveEmpty'))}</label><input type="text" id="_hp" name="_hp" tabindex="-1" autocomplete="off"></div><fieldset><legend>${escapeHtml(t('bookings', 'time'))}</legend><div class="slots">${input.day.slots
            .map(
              (slot, index) =>
                `<label class="slot"><input type="radio" name="start" value="${escapeHtml(slot.iso)}"${index === 0 ? ' required' : ''}>${escapeHtml(slot.label)}</label>`,
            )
            .join(
              '',
            )}</div></fieldset>${contact}<button type="submit">${escapeHtml(t('bookings', 'book'))}</button></form>`
    }`
  }
  return shell(
    input.typeName,
    input.nonce,
    `${header(input, t)}${zone}${error}${body}`,
    input.keep['tz'] === undefined,
    input.language,
  )
}

export function renderBookedPage(input: {
  nonce: string
  language: Language
  businessName: string
  typeName: string
  durationMinutes: number
  location: string
  when: string
  cancelUrl: string | undefined
  emailed: boolean
}): string {
  const t = translator(input.language)
  const body = `${header(input, t)}<p role="status">${escapeHtml(t('bookings', 'booked', { when: input.when }))}</p>${
    input.emailed ? `<p>${escapeHtml(t('bookings', 'emailed'))}</p>` : ''
  }${input.cancelUrl === undefined ? '' : `<p><a href="${escapeHtml(input.cancelUrl)}">${escapeHtml(t('bookings', 'cancelOrMove'))}</a></p>`}`
  return shell(input.typeName, input.nonce, body, false, input.language)
}

export function renderCancelPage(input: {
  nonce: string
  language: Language
  businessName: string
  typeName: string
  durationMinutes: number
  location: string
  when: string
  state: 'confirm' | 'cancelled' | 'already'
  action: string
  rebookUrl: string
}): string {
  const t = translator(input.language)
  const rebook = `<p><a href="${escapeHtml(input.rebookUrl)}">${escapeHtml(t('bookings', 'pickNew'))}</a></p>`
  const body =
    input.state === 'confirm'
      ? `<p>${escapeHtml(t('bookings', 'yourBooking', { when: input.when }))}</p><form method="post" action="${escapeHtml(input.action)}"><button type="submit">${escapeHtml(t('bookings', 'cancelThis'))}</button></form>${rebook}`
      : `<p role="status">${escapeHtml(t('bookings', input.state === 'cancelled' ? 'cancelled' : 'alreadyCancelled', { when: input.when }))}</p>${rebook}`
  return shell(input.typeName, input.nonce, `${header(input, t)}${body}`, false, input.language)
}

export function renderMissingPage(nonce: string, language: Language = DEFAULT_LANGUAGE): string {
  const t = translator(language)
  return shell(
    t('bookings', 'notFound'),
    nonce,
    `<h1>${escapeHtml(t('bookings', 'missing'))}</h1><p>${escapeHtml(t('bookings', 'checkLink'))}</p>`,
    false,
    language,
  )
}
