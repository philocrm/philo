import { html, raw } from 'hono/html'
import type { HtmlEscapedString } from 'hono/utils/html'
import { MIN_PASSWORD_LENGTH } from '../auth/password.ts'
import { translator, type Translate, type TranslationKey } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, type Language } from '../i18n/languages.ts'

/** What `html` yields — synchronous unless an interpolated value is a promise. */
type Html = HtmlEscapedString | Promise<HtmlEscapedString>

/**
 * The authorization request, as it will be re-submitted by the form. Every value
 * has already been validated against the registered client by the time it is
 * rendered; the POST validates them again from scratch, so nothing here is
 * trusted on the way back in.
 */
export interface ConsentRequest {
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string | undefined
  resource: string | undefined
  /** As requested; what is granted is decided on the POST, from the client. */
  scope: string | undefined
  nonce: string | undefined
}

export interface ConsentPage extends ConsentRequest {
  /**
   * `consent` asks the operator to let a third-party client in; `signin` is the
   * PWA's own sign-in, where there is nobody else to approve; `setup` is
   * first-boot, creating the account the other two sign in to.
   */
  mode: 'consent' | 'signin' | 'setup'
  /** What the client called itself at registration. Untrusted display text. */
  clientName: string | null
  /** Shown so the operator can see where approval would send the code. */
  clientUri: string | null
  /** Set after a rejected sign-in, so the page can say what went wrong. */
  error?: string | undefined
  /** Kept across a retry so a mistyped password does not clear the address too. */
  email?: string | undefined
  /** After the password, the second-factor step — ADR-0039. */
  second?: SecondStepPage | undefined
  /** Whether anyone here has a passkey, so the sign-in page offers one. */
  passkeys?: boolean | undefined
  /** From the browser's Accept-Language: nobody is signed in yet — ADR-0040. */
  language?: Language | undefined
}

export type SecondStepPage =
  | { step: 'code'; ticket: string; passkey: boolean }
  | { step: 'enroll'; ticket: string; secret: string; qrSvg: string }
  | { step: 'codes'; ticket: string; codes: string[] }

/**
 * The PWA's palette (apps/web/src/index.css), copied rather than linked: this
 * page is served apart from the PWA's hashed bundle, and must look like the
 * same app the operator just left.
 */
const DARK_TOKENS = `
    color-scheme: dark;
    --bg: #14181c; --surface: #1b2126; --surface-sunken: #171c21; --surface-hover: #262e35;
    --border: #2d363e; --border-strong: #46525d; --text: #e6ebef; --muted: #98a4b0;
    --accent: #7db4ec; --accent-contrast: #0d1216; --error: #f2b8b5; --error-bg: #3a1e1c;
    --shadow-card: 0 1px 2px rgb(0 0 0 / 0.3);`

const STYLES = `
  :root {
    color-scheme: light;
    --bg: #f4f6f8; --surface: #ffffff; --surface-sunken: #eef1f4; --surface-hover: #e6eaee;
    --border: #d9dee3; --border-strong: #b3bdc7; --text: #14191e; --muted: #5b6672;
    --accent: #1a5fa8; --accent-contrast: #ffffff; --error: #a4231c; --error-bg: #fdecea;
    --shadow-card: 0 1px 2px rgb(20 25 30 / 0.06);
    --brand: #1a5fa8; --brand-contrast: #ffffff;
    --radius: 6px; --radius-lg: 8px;
  }
  :root[data-theme='dark'] {${DARK_TOKENS}
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme='light']) {${DARK_TOKENS}
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; justify-items: center; align-content: start;
    gap: 1.25rem; padding: max(3rem, 12vh) 1rem 3rem;
    font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: var(--bg); color: var(--text);
  }
  .brand { display: flex; align-items: center; gap: 0.5rem; margin: 0;
           font-weight: 700; font-size: 1.05rem; letter-spacing: 0.01em; }
  .brand rect { fill: var(--brand); }
  .brand path { fill: var(--brand-contrast); }
  main { width: 100%; max-width: 24rem; display: grid; gap: 1rem; padding: 1.5rem;
         background: var(--surface); border: 1px solid var(--border);
         border-radius: var(--radius-lg); box-shadow: var(--shadow-card); }
  main > *, .head > *, form > * { margin: 0; }
  .head { display: grid; gap: 0.3rem; }
  h1 { font-size: 1.375rem; font-weight: 650; letter-spacing: -0.01em; }
  .muted { color: var(--muted); }
  .hint { font-size: 0.8rem; color: var(--muted); margin: 0; }
  .grant { padding: 0.75rem; background: var(--surface-sunken); border: 1px solid var(--border);
           border-radius: var(--radius); display: grid; gap: 0.5rem; }
  .grant > * { margin: 0; }
  .grant ul { padding-left: 1.25rem; }
  .notice { padding: 0.625rem 0.75rem; border-radius: var(--radius); border: 1px solid currentcolor;
            color: var(--error); background: var(--error-bg); }
  form { display: grid; gap: 0.875rem; }
  .field { display: grid; gap: 0.3rem; }
  label { font-size: 0.8rem; font-weight: 550; color: var(--muted); }
  input { width: 100%; padding: 0.5rem 0.6rem; font: inherit; color: inherit;
          background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius); }
  input:focus { border-color: var(--accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .actions { display: flex; flex-direction: row-reverse; gap: 0.5rem; margin-top: 0.25rem; }
  button { flex: 1; padding: 0.55rem 0.8rem; font: inherit; border-radius: var(--radius); cursor: pointer;
           border: 1px solid var(--border-strong); background: var(--surface); color: inherit; }
  button:hover { background: var(--surface-hover); }
  button.primary { background: var(--accent); border-color: var(--accent);
                   color: var(--accent-contrast); font-weight: 550; }
  button.primary:hover { background: var(--accent); filter: brightness(1.08); }
  code { font: 0.88em ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
  .qr { width: 12rem; background: #ffffff; padding: 0.5rem; border-radius: 6px; }
  .qr svg { display: block; width: 100%; height: auto; }
  ul.codes { columns: 2; padding-left: 1.2rem; }
  .passkey-form { margin-top: 0.75rem; }
  .passkey-form .actions button { width: 100%; }
  @media (max-width: 30rem) { main { padding: 1.25rem; } }
  /* iOS zooms the page in on any field set smaller than 16px, and leaves it zoomed. */
  @media (pointer: coarse) { input { font-size: 16px; } }
`

/**
 * The theme the operator picked in the PWA's account menu (apps/web/src/theme.ts),
 * which shares this page's origin unless the PWA is hosted apart. Run before
 * the body paints, so a light choice on a dark system never flashes dark first.
 */
const THEME_SCRIPT = `try {
  var theme = localStorage.getItem('philo.theme')
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
} catch (e) {}`

/**
 * Passkey sign-in — ADR-0039. A button with `data-passkey` asks the server for
 * a challenge, has the browser sign it, and submits the button's form with
 * the answer. No library: the conversions are the few lines below.
 */
const PASSKEY_SCRIPT = `(function () {
  function b64(buffer) {
    var bytes = new Uint8Array(buffer), text = ''
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i])
    return btoa(text).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
  }
  function bytes(value) {
    var text = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
    var out = new Uint8Array(text.length)
    for (var i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
    return out
  }
  document.addEventListener('click', function (event) {
    var button = event.target.closest && event.target.closest('[data-passkey]')
    if (!button) return
    event.preventDefault()
    var form = button.form
    var note = document.getElementById('passkey-note')
    if (!window.PublicKeyCredential) { if (note) note.hidden = false; return }
    button.disabled = true
    var ticket = form.elements.ticket ? form.elements.ticket.value : ''
    fetch('/oauth/passkey/options', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: form.elements.client_id.value, ticket: ticket })
    }).then(function (res) { return res.json() }).then(function (body) {
      var options = body.options
      options.challenge = bytes(options.challenge)
      ;(options.allowCredentials || []).forEach(function (one) { one.id = bytes(one.id) })
      return navigator.credentials.get({ publicKey: options }).then(function (credential) {
        var r = credential.response
        form.elements.challenge_id.value = body.challengeId
        form.elements.passkey.value = JSON.stringify({
          id: credential.id, rawId: b64(credential.rawId), type: credential.type,
          authenticatorAttachment: credential.authenticatorAttachment || undefined,
          clientExtensionResults: credential.getClientExtensionResults(),
          response: {
            clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData),
            signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined
          }
        })
        form.submit()
      })
    }).catch(function () {
      button.disabled = false
      if (note) note.hidden = false
    })
  })
})()`

/** The app icon (apps/web/public/favicon.svg), coloured by the stylesheet. */
const MARK = `<svg viewBox="0 0 100 100" width="28" height="28" aria-hidden="true" focusable="false">
  <rect width="100" height="100" rx="22" />
  <path d="M4 10 H96 L58 54 V92 L42 84 V54 Z" transform="translate(22 21.44) scale(0.56)" />
</svg>`

const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#1a5fa8"/>' +
    '<path d="M4 10 H96 L58 54 V92 L42 84 V54 Z" transform="translate(22 21.44) scale(0.56)" fill="#fff"/></svg>',
)}`

export function layout(title: Html | string, body: Html, language: Language = DEFAULT_LANGUAGE): Html {
  return html`<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${title}</title>
    <link rel="icon" href="${FAVICON}" type="image/svg+xml" />
    <script>
      ${raw(THEME_SCRIPT)}
    </script>
    <script>
      ${raw(PASSKEY_SCRIPT)}
    </script>
    <style>
      ${raw(STYLES)}
    </style>
  </head>
  <body>
    <p class="brand">${raw(MARK)} Philo</p>
    <main>${body}</main>
  </body>
</html>`
}

/** Filled in by the passkey script before it submits. */
function passkeyFields(t: Translate): Html {
  return html`<input type="hidden" name="passkey" value="" /><input type="hidden" name="challenge_id" value="" />
    <p class="notice" id="passkey-note" hidden>${t('signIn', 'passkeyFailed')}</p>`
}

function hidden(name: string, value: string | undefined): Html | string {
  if (value === undefined) return ''
  return html`<input type="hidden" name="${name}" value="${value}" />`
}

/**
 * Where the cursor starts: back in the password after a rejected one, since
 * the address is kept; nowhere on a fresh connection request, which should be
 * read before anything is typed; otherwise the first field.
 */
function focusField(page: ConsentPage): 'name' | 'email' | 'password' | undefined {
  if (page.email !== undefined && page.email !== '') return 'password'
  if (page.mode === 'consent') return undefined
  return page.mode === 'setup' ? 'name' : 'email'
}

function autofocus(page: ConsentPage, field: 'name' | 'email' | 'password'): Html | string {
  return focusField(page) === field ? raw('autofocus') : ''
}

/**
 * The IdP's one dialog — DESIGN.md (Auth and access), ADR-0006. One POST
 * both authenticates the operator and records their approval, which is what
 * lets a single-tenant CRM skip a session-backed consent step entirely: the
 * password in the form is the proof, so a cross-site forgery has nothing to
 * ride on.
 *
 * Two details in the button markup are load-bearing rather than cosmetic:
 *
 * - **Approve comes first in the DOM**, with `row-reverse` putting it on the
 *   right. Implicit submission picks the first submit button, so with Cancel
 *   first, pressing Enter after typing the password would deny the request.
 * - **Cancel carries `formnovalidate`**, because the fields above it are
 *   `required`. Without it, declining a request you did not start means
 *   filling in a password first — which is exactly what someone declining an
 *   unexpected request will not do.
 */
export function renderConsentPage(page: ConsentPage): Html {
  if (page.second !== undefined) return renderSecondStep(page, page.second)
  const t = translator(page.language)
  const name = page.clientName ?? t('signIn', 'anApplication')
  const heading =
    page.mode === 'setup'
      ? t('signIn', 'setUpPhilo')
      : page.mode === 'signin'
        ? t('signIn', 'signInToPhilo')
        : t('signIn', 'connectApp', { name })
  const lede =
    page.mode === 'setup'
      ? t('signIn', 'setupLede')
      : page.mode === 'signin'
        ? ''
        : t('signIn', 'consentLede')
  const setup = page.mode === 'setup'
  return layout(
    page.mode === 'consent' ? t('signIn', 'connectTitle') : heading,
    html`<div class="head">
        <h1>${heading}</h1>
        ${lede === '' ? '' : html`<p class="muted">${lede}</p>`}
      </div>
      ${page.mode === 'consent'
        ? html`<div class="grant">
            <p><strong>${name}</strong> ${t('signIn', 'askingAccess')}</p>
            ${page.clientUri === null ? '' : html`<p class="muted"><code>${page.clientUri}</code></p>`}
            <ul>
              <li>${t('signIn', 'grantLeads')}</li>
              <li>${t('signIn', 'grantRest')}</li>
            </ul>
            <p class="hint">
              ${t('signIn', 'sendsBackTo')} <code>${page.redirectUri}</code>. ${t('signIn', 'notYou')}
            </p>
          </div>`
        : ''}
      ${page.error === undefined ? '' : html`<p class="notice" role="alert">${page.error}</p>`}
      <form method="post" action="/oauth/authorize">
        ${hidden('client_id', page.clientId)} ${hidden('redirect_uri', page.redirectUri)}
        ${hidden('response_type', 'code')} ${hidden('code_challenge', page.codeChallenge)}
        ${hidden('code_challenge_method', 'S256')} ${hidden('state', page.state)}
        ${hidden('resource', page.resource)} ${hidden('scope', page.scope)} ${hidden('nonce', page.nonce)}
        ${setup
          ? html`${hidden('setup', '1')}
              <div class="field">
                <label for="name">${t('signIn', 'yourName')}</label>
                <input id="name" name="name" type="text" autocomplete="name" ${autofocus(page, 'name')} />
              </div>`
          : ''}
        <div class="field">
          <label for="email">${t('signIn', 'email')}</label>
          <input
            id="email"
            name="email"
            type="email"
            autocomplete="username"
            required
            value="${page.email ?? ''}"
            ${autofocus(page, 'email')}
          />
        </div>
        <div class="field">
          <label for="password">${t('signIn', 'password')}</label>
          <input
            id="password"
            name="password"
            type="password"
            autocomplete="${setup ? 'new-password' : 'current-password'}"
            ${raw(setup ? `minlength="${MIN_PASSWORD_LENGTH}" aria-describedby="password-hint"` : '')}
            required
            ${autofocus(page, 'password')}
          />
          ${setup ? html`<p class="hint" id="password-hint">${t('signIn', 'minLength', { count: MIN_PASSWORD_LENGTH })}</p>` : ''}
        </div>
        <div class="actions">
          <button type="submit" class="primary" name="approve" value="1">
            ${setup
              ? t('signIn', 'createAccount')
              : page.mode === 'signin'
                ? t('signIn', 'signIn')
                : t('signIn', 'approve')}
          </button>
          ${page.mode === 'consent'
            ? html`<button type="submit" name="deny" value="1" formnovalidate>${t('signIn', 'cancel')}</button>`
            : ''}
        </div>
      </form>
      ${!setup && page.passkeys === true
        ? html`<form method="post" action="/oauth/authorize" class="passkey-form">
            ${requestFields(page)} ${passkeyFields(t)}
            <div class="actions">
              <button type="submit" data-passkey>${t('signIn', 'withPasskey')}</button>
            </div>
          </form>`
        : ''}`,
    page.language,
  )
}

function requestFields(page: ConsentRequest): Html {
  return html`${hidden('client_id', page.clientId)} ${hidden('redirect_uri', page.redirectUri)}
  ${hidden('response_type', 'code')} ${hidden('code_challenge', page.codeChallenge)}
  ${hidden('code_challenge_method', 'S256')} ${hidden('state', page.state)}
  ${hidden('resource', page.resource)} ${hidden('scope', page.scope)} ${hidden('nonce', page.nonce)}`
}

function codeField(label: string, hint: string): Html {
  return html`<div class="field">
    <label for="code">${label}</label>
    <input id="code" name="code" type="text" autocomplete="one-time-code" required autofocus />
    <p class="hint">${hint}</p>
  </div>`
}

/**
 * The step after a right password, for an account with a second factor or an
 * instance that requires one — ADR-0039. The ticket stands in for the
 * password, so nothing typed so far is sent again.
 */
function renderSecondStep(page: ConsentPage, second: SecondStepPage): Html {
  const t = translator(page.language)
  const error = page.error === undefined ? '' : html`<p class="notice" role="alert">${page.error}</p>`
  const form = (fields: Html, button: string) => html`<form method="post" action="/oauth/authorize">
    ${requestFields(page)} ${hidden('ticket', second.ticket)} ${fields}
    <div class="actions">
      <button type="submit" class="primary" name="approve" value="1">${button}</button>
    </div>
  </form>`
  if (second.step === 'code') {
    return layout(
      t('signIn', 'twoStep'),
      html`<div class="head"><h1>${t('signIn', 'twoStep')}</h1></div>
        ${error}
        ${second.passkey
          ? html`<form method="post" action="/oauth/authorize">
              ${requestFields(page)} ${hidden('ticket', second.ticket)} ${passkeyFields(t)}
              <div class="actions">
                <button type="submit" class="primary" data-passkey>${t('signIn', 'usePasskey')}</button>
              </div>
            </form>`
          : ''}
        ${form(
          codeField(t('signIn', 'codeFromAuthenticator'), t('signIn', 'lostPhone')),
          t('signIn', 'continue'),
        )}`,
      page.language,
    )
  }
  if (second.step === 'enroll') {
    return layout(
      t('signIn', 'setUpTwoStep'),
      html`<div class="head">
          <h1>${t('signIn', 'setUpTwoStep')}</h1>
          <p class="muted">${t('signIn', 'needsCode')}</p>
        </div>
        ${error}
        <p>${t('signIn', 'scan')}</p>
        <div class="qr">${raw(second.qrSvg)}</div>
        <p><code>${second.secret}</code></p>
        ${form(codeField(t('signIn', 'codeFromApp'), t('signIn', 'enterCode')), t('signIn', 'turnOn'))}`,
      page.language,
    )
  }
  return layout(
    t('signIn', 'saveCodes'),
    html`<div class="head">
        <h1>${t('signIn', 'saveCodes')}</h1>
        <p class="muted">${t('signIn', 'codesOnce')}</p>
      </div>
      <ul class="codes">
        ${second.codes.map((code) => html`<li><code>${code}</code></li>`)}
      </ul>
      ${form(html``, t('signIn', 'savedThem'))}`,
    page.language,
  )
}

/**
 * The dead end for an authorization request that cannot be sent back to the
 * client — an unknown `client_id`, or a `redirect_uri` the client never
 * registered. Redirecting either of those would make Philo an open redirector,
 * so the error stops here instead.
 */
export function renderAuthorizeError(message: TranslationKey<'signIn'>, language?: Language): Html {
  const t = translator(language)
  return layout(
    t('signIn', 'refused'),
    html`<h1>${t('signIn', 'refused')}</h1>
      <p class="notice">${t('signIn', message)}</p>
      <p class="muted">${t('signIn', 'nothingApproved')}</p>`,
    language,
  )
}

/**
 * The page an invite or reset link opens — ADR-0012. An invite also asks for
 * a name; both set the password the person signs in with from then on.
 */
export function renderLinkPage(page: {
  purpose: 'invite' | 'reset'
  error?: string | undefined
  language?: Language | undefined
}): Html {
  const t = translator(page.language)
  const invite = page.purpose === 'invite'
  const heading = invite ? t('signIn', 'join') : t('signIn', 'newPassword')
  return layout(
    heading,
    html`<div class="head">
        <h1>${heading}</h1>
        <p class="muted">${invite ? t('signIn', 'inviteLede') : t('signIn', 'resetLede')}</p>
      </div>
      ${page.error === undefined ? '' : html`<p class="notice" role="alert">${page.error}</p>`}
      <form method="post">
        ${invite
          ? html`<div class="field">
              <label for="name">${t('signIn', 'yourName')}</label>
              <input id="name" name="name" type="text" autocomplete="name" autofocus />
            </div>`
          : ''}
        <div class="field">
          <label for="password">${t('signIn', 'password')}</label>
          <input
            id="password"
            name="password"
            type="password"
            autocomplete="new-password"
            ${raw(`minlength="${MIN_PASSWORD_LENGTH}" aria-describedby="password-hint"`)}
            required
            ${invite ? '' : raw('autofocus')}
          />
          <p class="hint" id="password-hint">${t('signIn', 'minLength', { count: MIN_PASSWORD_LENGTH })}</p>
        </div>
        <div class="actions">
          <button type="submit">${invite ? t('signIn', 'createAccount') : t('signIn', 'setPassword')}</button>
        </div>
      </form>`,
    page.language,
  )
}

/** A link that is unknown, used, expired or voided: one answer for all, so it says nothing about which. */
export function renderLinkGone(language?: Language): Html {
  const t = translator(language)
  return layout(
    t('signIn', 'linkGoneTitle'),
    html`<h1>${t('signIn', 'linkGone')}</h1>
      <p class="notice">${t('signIn', 'linkGoneBody')}</p>`,
    language,
  )
}
