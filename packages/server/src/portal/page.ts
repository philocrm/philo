import { escapeHtml } from '../escape-html.ts'
import type { FieldDefinition } from '../fields/service.ts'
import type { FormQuestion } from '../forms/definition.ts'
import { formStyles, questionsHtml } from '../forms/page.ts'
import { translator } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, type Language } from '../i18n/languages.ts'
import type { PortalMeetings } from './meetings.ts'
import type { PortalStatus } from './service.ts'

/*
 * The portal's pages — ADR-0041. Plain server-rendered HTML that works with
 * JavaScript off, styled like the form and booking pages.
 */

const STYLE = `${formStyles()}
h2{font-size:1.1rem;margin:1.5rem 0 .5rem}.business{margin:0 0 1rem;color:#5b6170;font-size:.9rem}
.status{border-left:4px solid #2457d6;padding:.25rem 0 .25rem 1rem;margin:0 0 1rem}.status strong{display:block;font-size:1.1rem}
.status p{margin:.25rem 0 0;white-space:pre-line}a{color:#2457d6}.sent{color:#1d6b35;font-weight:600}.meetings,.offers{padding:0;list-style:none}.meetings li,.offers li{margin:0 0 .75rem}`

function shell(title: string, nonce: string, body: string, language: Language): string {
  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main></body></html>`
}

export interface PortalPageInput {
  nonce: string
  language: Language
  businessName: string
  status: PortalStatus
  /** The stage's open requests, if any — 19.1b. */
  needed?: PortalNeeded | undefined
  /** Upcoming bookings and meeting types to book — 19.1c. */
  meetings?: PortalMeetings | undefined
  /** When the chat widget is on: it starts a chat already tied to this lead. */
  chat?: { token: string; scriptUrl: string } | undefined
}

function meetingsHtml(meetings: PortalMeetings, language: Language): string {
  if (meetings.upcoming.length === 0 && meetings.offers.length === 0) return ''
  const t = translator(language)
  const upcoming = meetings.upcoming
    .map(
      (meeting) =>
        `<li><strong>${escapeHtml(meeting.name)}</strong><br>${escapeHtml(meeting.when)}<br><a href="${escapeHtml(meeting.cancelUrl)}">${escapeHtml(t('portal', 'cancelMeeting'))}</a>${
          meeting.rebookUrl === null
            ? ''
            : ` · <a href="${escapeHtml(meeting.rebookUrl)}">${escapeHtml(t('portal', 'otherTime'))}</a>`
        }</li>`,
    )
    .join('')
  const offers = meetings.offers
    .map(
      (offer) =>
        `<li><a href="${escapeHtml(offer.url)}">${escapeHtml(t('portal', 'bookType', { name: offer.name }))}</a></li>`,
    )
    .join('')
  return `<h2>${escapeHtml(t('portal', 'meetingsHeading'))}</h2>${
    upcoming === '' ? '' : `<ul class="meetings">${upcoming}</ul>`
  }${offers === '' ? '' : `<ul class="offers">${offers}</ul>`}`
}

export interface PortalNeeded {
  /** Where the answers post: the page's own address. */
  action: string
  questions: FormQuestion[]
  fields: FieldDefinition[]
  values?: Record<string, string[]> | undefined
  errors?: Record<string, string> | undefined
  /** Just saved: thank the lead above whatever is still open. */
  sent?: boolean | undefined
}

function neededHtml(needed: PortalNeeded, language: Language): string {
  const t = translator(language)
  const thanks = needed.sent === true ? `<p class="sent" role="status">${escapeHtml(t('portal', 'sent'))}</p>` : ''
  if (needed.questions.length === 0) return thanks
  const formError = needed.errors?.['_form']
  const summary = formError === undefined ? '' : `<p class="summary" role="alert">${escapeHtml(formError)}</p>`
  const questions = questionsHtml(needed.questions, {
    fields: needed.fields,
    values: needed.values,
    errors: needed.errors,
    language,
  })
  return `${thanks}<h2>${escapeHtml(t('portal', 'neededHeading'))}</h2><p class="intro">${escapeHtml(t('portal', 'neededIntro'))}</p>${summary}<form method="post" enctype="multipart/form-data" action="${escapeHtml(needed.action)}" aria-label="${escapeHtml(t('portal', 'neededHeading'))}">${questions}<button type="submit">${escapeHtml(t('portal', 'send'))}</button></form>`
}

export function renderPortalPage(input: PortalPageInput): string {
  const t = translator(input.language)
  const business = input.businessName === '' ? '' : `<p class="business">${escapeHtml(input.businessName)}</p>`
  const hello =
    input.status.name === null || input.status.name.trim() === ''
      ? ''
      : `<p>${escapeHtml(t('portal', 'hello', { name: input.status.name.trim() }))}</p>`
  const status =
    input.status.label === null
      ? `<div class="status" role="status"><p>${escapeHtml(t('portal', 'neutral'))}</p></div>`
      : `<div class="status" role="status"><strong>${escapeHtml(input.status.label)}</strong>${
          input.status.message === null ? '' : `<p>${escapeHtml(input.status.message)}</p>`
        }</div>`
  return shell(
    t('portal', 'title'),
    input.nonce,
    `${business}<h1>${escapeHtml(t('portal', 'title'))}</h1>${hello}<h2>${escapeHtml(t('portal', 'statusHeading'))}</h2>${status}${
      input.needed === undefined ? '' : neededHtml(input.needed, input.language)
    }${input.meetings === undefined ? '' : meetingsHtml(input.meetings, input.language)}${
      input.chat === undefined
        ? ''
        : `<h2>${escapeHtml(t('portal', 'messageHeading'))}</h2><p>${escapeHtml(t('portal', 'messageBody'))}</p><script nonce="${input.nonce}" src="${escapeHtml(input.chat.scriptUrl)}" data-portal="${escapeHtml(input.chat.token)}" async></script>`
    }`,
    input.language,
  )
}

/** Unknown, expired, revoked and portal-off links all get this one page. */
export function renderPortalGone(nonce: string, language: Language = DEFAULT_LANGUAGE): string {
  const t = translator(language)
  return shell(
    t('portal', 'gone'),
    nonce,
    `<h1>${escapeHtml(t('portal', 'gone'))}</h1><p>${escapeHtml(t('portal', 'goneBody'))}</p>`,
    language,
  )
}

export function renderPortalBusy(nonce: string, language: Language = DEFAULT_LANGUAGE): string {
  const t = translator(language)
  return shell(t('portal', 'title'), nonce, `<p role="alert">${escapeHtml(t('portal', 'busy'))}</p>`, language)
}
