import { escapeHtml } from '../forms/page.ts'
import { translator } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, type Language } from '../i18n/languages.ts'
import type { PortalStatus } from './service.ts'

/*
 * The portal's pages — ADR-0041. Plain server-rendered HTML that works with
 * JavaScript off, styled like the form and booking pages.
 */

const STYLE = `*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1c1f24;background:#f4f5f7}
main{max-width:40rem;margin:2rem auto;padding:2rem;background:#fff;border-radius:12px}h1{font-size:1.5rem;margin:0 0 .25rem}
h2{font-size:1.1rem;margin:1.5rem 0 .5rem}.business{margin:0 0 1rem;color:#5b6170;font-size:.9rem}
.status{border-left:4px solid #2457d6;padding:.25rem 0 .25rem 1rem;margin:0 0 1rem}.status strong{display:block;font-size:1.1rem}
.status p{margin:.25rem 0 0;white-space:pre-line}a{color:#2457d6}`

function shell(title: string, nonce: string, body: string, language: Language): string {
  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main></body></html>`
}

export interface PortalPageInput {
  nonce: string
  language: Language
  businessName: string
  status: PortalStatus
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
    `${business}<h1>${escapeHtml(t('portal', 'title'))}</h1>${hello}<h2>${escapeHtml(t('portal', 'statusHeading'))}</h2>${status}`,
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
