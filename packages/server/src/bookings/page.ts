import { escapeHtml } from '../forms/page.ts'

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

function shell(title: string, nonce: string, body: string, askZone: boolean): string {
  // Once, when the link carries no zone: reload with the browser's own.
  const script = askZone
    ? `<script nonce="${nonce}">(()=>{try{const z=Intl.DateTimeFormat().resolvedOptions().timeZone;const u=new URL(location.href);if(z&&!u.searchParams.has('tz')){u.searchParams.set('tz',z);location.replace(u.toString())}}catch{}})()</script>`
    : ''
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>${script}</body></html>`
}

function header(input: Pick<BookingPageInput, 'businessName' | 'typeName' | 'durationMinutes' | 'location'>): string {
  const meta = [`${input.durationMinutes} minutes`, ...(input.location === '' ? [] : [input.location])].join(' · ')
  return `${input.businessName === '' ? '' : `<p class="business">${escapeHtml(input.businessName)}</p>`}<h1>${escapeHtml(input.typeName)}</h1><p class="meta">${escapeHtml(meta)}</p>`
}

export function renderBookingPage(input: BookingPageInput): string {
  const zone = `<p class="tz">Times are in ${escapeHtml(input.timezone.replaceAll('_', ' '))}.</p>`
  const error = input.error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(input.error)}</p>`
  let body: string
  if (input.day === undefined) {
    body =
      input.days.length === 0
        ? '<p>No times are open right now. Please check back later.</p>'
        : `<h2>Pick a day</h2><ul class="days">${input.days
            .map(
              (day) =>
                `<li><a href="${escapeHtml(query(input.keep, { day: day.day }))}">${escapeHtml(day.label)}</a></li>`,
            )
            .join('')}</ul>`
  } else {
    const values = input.values ?? {}
    const contact = input.askContact
      ? `<label for="name">Your name</label><input type="text" id="name" name="name" required maxlength="200" autocomplete="name" value="${escapeHtml(values.name ?? '')}">
<label for="email">Email</label><input type="email" id="email" name="email" required maxlength="320" autocomplete="email" value="${escapeHtml(values.email ?? '')}">
<label for="phone">Phone (optional)</label><input type="tel" id="phone" name="phone" maxlength="200" autocomplete="tel" value="${escapeHtml(values.phone ?? '')}">`
      : ''
    const hidden = Object.entries(input.keep)
      .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
      .join('')
    body = `<p><a href="${escapeHtml(query(input.keep))}">Other days</a></p><h2>${escapeHtml(input.day.label)}</h2>${
      input.day.slots.length === 0
        ? '<p>No times are open on this day.</p>'
        : `<form method="post" action="${escapeHtml(input.action)}">${hidden}<input type="hidden" name="_t" value="${escapeHtml(input.formToken)}"><div class="hp" aria-hidden="true"><label for="_hp">Leave this empty</label><input type="text" id="_hp" name="_hp" tabindex="-1" autocomplete="off"></div><fieldset><legend>Time</legend><div class="slots">${input.day.slots
            .map(
              (slot, index) =>
                `<label class="slot"><input type="radio" name="start" value="${escapeHtml(slot.iso)}"${index === 0 ? ' required' : ''}>${escapeHtml(slot.label)}</label>`,
            )
            .join('')}</div></fieldset>${contact}<button type="submit">Book</button></form>`
    }`
  }
  return shell(input.typeName, input.nonce, `${header(input)}${zone}${error}${body}`, input.keep['tz'] === undefined)
}

export function renderBookedPage(input: {
  nonce: string
  businessName: string
  typeName: string
  durationMinutes: number
  location: string
  when: string
  cancelUrl: string | undefined
  emailed: boolean
}): string {
  const body = `${header(input)}<p role="status">You're booked for ${escapeHtml(input.when)}.</p>${
    input.emailed ? '<p>A confirmation with a calendar invite is on its way by email.</p>' : ''
  }${input.cancelUrl === undefined ? '' : `<p><a href="${escapeHtml(input.cancelUrl)}">Cancel or pick another time</a></p>`}`
  return shell(input.typeName, input.nonce, body, false)
}

export function renderCancelPage(input: {
  nonce: string
  businessName: string
  typeName: string
  durationMinutes: number
  location: string
  when: string
  state: 'confirm' | 'cancelled' | 'already'
  action: string
  rebookUrl: string
}): string {
  const rebook = `<p><a href="${escapeHtml(input.rebookUrl)}">Pick a new time</a></p>`
  const body =
    input.state === 'confirm'
      ? `<p>Your booking: ${escapeHtml(input.when)}.</p><form method="post" action="${escapeHtml(input.action)}"><button type="submit">Cancel this booking</button></form>${rebook}`
      : `<p role="status">${input.state === 'cancelled' ? 'Cancelled' : 'This booking was already cancelled'}: ${escapeHtml(input.when)}.</p>${rebook}`
  return shell(input.typeName, input.nonce, `${header(input)}${body}`, false)
}

export function renderMissingPage(nonce: string): string {
  return shell(
    'Not found',
    nonce,
    '<h1>This booking page does not exist</h1><p>Check the link you were sent.</p>',
    false,
  )
}
