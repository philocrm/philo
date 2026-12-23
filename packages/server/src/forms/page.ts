import { escapeHtml } from '../escape-html.ts'
import type { FieldDefinition } from '../fields/service.ts'
import { isAccent, type FileAccept, type FormDefinition, type FormQuestion } from './definition.ts'
import { translator, type Translate } from '../i18n/catalog.ts'
import { DEFAULT_LANGUAGE, type Language } from '../i18n/languages.ts'

/**
 * The page Philo serves for a form — ADR-0032. Plain HTML that works with
 * JavaScript off; a small script, allowed by nonce, hides the questions whose
 * condition does not hold. Everything a visitor or an operator wrote is
 * escaped here, once.
 */

type Fields = Pick<FieldDefinition, 'key' | 'type' | 'options'>[]

/** The query keys the page passes on as attribution — ADR-0018. */
export const PAGE_ATTRIBUTION_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'ttclid',
  'li_fat_id',
  '_referrer',
  '_landing_page',
  // The site visitor id — ADR-0037: joins the visitor's visits to the lead.
  '_vid',
] as const

/** What a file question takes, for the picker and for the server's check. */
export const FILE_TYPES: Record<FileAccept, { accept: string; types: readonly string[] | null }> = {
  documents: {
    accept: '.pdf,.doc,.docx,.odt,.rtf,.txt,image/*',
    types: [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.oasis.opendocument.text',
      'application/rtf',
      'text/rtf',
      'text/plain',
      'image/',
    ],
  },
  images: { accept: 'image/*', types: ['image/'] },
  any: { accept: '', types: null },
}

export function fileTypeAllowed(accept: FileAccept, contentType: string): boolean {
  const types = FILE_TYPES[accept].types
  if (types === null) return true
  const type = contentType.toLowerCase().split(';')[0]!.trim()
  return types.some((allowed) => (allowed.endsWith('/') ? type.startsWith(allowed) : type === allowed))
}

/** The page's own words, in the business's lead language. */
function wordsOf(input: { language?: Language | undefined }): Translate {
  return translator(input.language ?? DEFAULT_LANGUAGE)
}

export interface PageInput {
  definition: FormDefinition
  fields: Fields
  businessName: string
  /** Where the form posts: the intake endpoint. */
  action: string
  token: string
  nonce: string
  /** Attribution carried from the page's own URL. */
  carried: Record<string, string>
  /** Answers to put back after a refusal. */
  values?: Record<string, string[]> | undefined
  /** Question ids and what is wrong with each. */
  errors?: Record<string, string> | undefined
  /** The business's lead language — ADR-0040. English when left out. */
  language?: Language | undefined
  /** Inside the embed's iframe: no outer margin, and the height is reported. */
  embedded?: boolean | undefined
}

const DEFAULT_ACCENT = '#2f5bd3'

function attrs(entries: Record<string, string | boolean | undefined>): string {
  return Object.entries(entries)
    .filter(([, value]) => value !== undefined && value !== false)
    .map(([key, value]) => (value === true ? ` ${key}` : ` ${key}="${escapeHtml(value as string)}"`))
    .join('')
}

function choiceList(
  question: FormQuestion,
  type: 'radio' | 'checkbox',
  options: { value: string; label: string }[],
  given: string[],
  describedBy: string | undefined,
): string {
  const items = options
    .map(
      (option, index) =>
        `<label class="choice"><input${attrs({
          type,
          name: question.id,
          value: option.value,
          id: `${question.id}-${index}`,
          checked: given.includes(option.value),
          required: type === 'radio' && question.required,
          'aria-describedby': describedBy,
        })}> ${escapeHtml(option.label)}</label>`,
    )
    .join('')
  return `<fieldset class="choices"><legend>${escapeHtml(question.label)}${question.required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</legend>${items}</fieldset>`
}

function control(
  question: FormQuestion,
  fields: Fields,
  given: string[],
  describedBy: string | undefined,
  t: Translate,
): string | undefined {
  const value = given[0] ?? ''
  const base = { name: question.id, id: question.id, required: question.required, 'aria-describedby': describedBy }
  const label = `<label for="${escapeHtml(question.id)}">${escapeHtml(question.label)}${question.required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>`
  switch (question.kind) {
    case 'contact': {
      const kind = { name: ['text', 'name'], email: ['email', 'email'], phone: ['tel', 'tel'] }[question.contact]
      return `${label}<input${attrs({ ...base, type: kind[0], autocomplete: kind[1], value, maxlength: '320' })}>`
    }
    case 'text':
      return question.multiline
        ? `${label}<textarea${attrs({ ...base, rows: '4', maxlength: '2000' })}>${escapeHtml(value)}</textarea>`
        : `${label}<input${attrs({ ...base, type: 'text', value, maxlength: '2000' })}>`
    case 'consent':
      return `<label class="choice consent"><input${attrs({ ...base, type: 'checkbox', value: 'yes', checked: value === 'yes' })}> ${escapeHtml(question.label)}${question.required ? ' <span class="req" aria-hidden="true">*</span>' : ''}</label>`
    case 'file':
      return `${label}<input${attrs({
        ...base,
        type: 'file',
        multiple: question.maxFiles > 1,
        accept: FILE_TYPES[question.accept].accept || undefined,
      })}>`
    case 'field': {
      const field = fields.find((candidate) => candidate.key === question.field)
      if (field === undefined) return undefined
      switch (field.type) {
        case 'number':
          return `${label}<input${attrs({ ...base, type: 'number', step: 'any', inputmode: 'decimal', value })}>`
        case 'date':
          return `${label}<input${attrs({ ...base, type: 'date', value })}>`
        case 'boolean':
          return choiceList(
            question,
            'radio',
            [
              { value: 'yes', label: t('forms', 'yes') },
              { value: 'no', label: t('forms', 'no') },
            ],
            given,
            describedBy,
          )
        case 'select':
          return choiceList(question, 'radio', field.options, given, describedBy)
        case 'multi_select':
          return choiceList(question, 'checkbox', field.options, given, describedBy)
        default:
          return `${label}<input${attrs({ ...base, type: 'text', value, maxlength: '2000' })}>`
      }
    }
  }
}

function questionHtml(question: FormQuestion, input: PageInput): string {
  const given = input.values?.[question.id] ?? []
  const error = input.errors?.[question.id]
  const helpId = question.help === null ? undefined : `${question.id}-help`
  const errorId = error === undefined ? undefined : `${question.id}-error`
  const describedBy = [helpId, errorId].filter((id) => id !== undefined).join(' ') || undefined
  const body = control(question, input.fields, given, describedBy, wordsOf(input))
  if (body === undefined) return ''
  const condition =
    question.showIf === null ? undefined : JSON.stringify({ q: question.showIf.question, a: question.showIf.answers })
  return `<div${attrs({ class: error === undefined ? 'question' : 'question invalid', 'data-show-if': condition, 'data-question': question.id })}>${body}${
    helpId === undefined ? '' : `<p class="help" id="${escapeHtml(helpId)}">${escapeHtml(question.help!)}</p>`
  }${errorId === undefined ? '' : `<p class="error" id="${escapeHtml(errorId)}">${escapeHtml(error!)}</p>`}</div>`
}

/**
 * The page's CSS. The accent is checked again here, where it is written: a
 * stored definition is read back as it is, and a restored backup or a direct
 * database edit never went through `parseDefinition`.
 */
function styles(stored: string | null, embedded: boolean): string {
  const accent = isAccent(stored) ? stored : DEFAULT_ACCENT
  return `*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1c1f24;background:${embedded ? 'transparent' : '#f4f5f7'}}
main{max-width:40rem;margin:${embedded ? '0' : '2rem auto'};padding:${embedded ? '0.25rem' : '2rem'};background:#fff;border-radius:${embedded ? '0' : '12px'}}
h1{font-size:1.5rem;margin:0 0 .25rem}.business{margin:0 0 1rem;color:#5b6170;font-size:.9rem}.intro{margin:0 0 1.5rem;white-space:pre-line}
.question{margin:0 0 1.25rem}label,legend{display:block;font-weight:600;margin:0 0 .35rem}fieldset{border:0;margin:0;padding:0}
input[type=text],input[type=email],input[type=tel],input[type=number],input[type=date],textarea{width:100%;padding:.6rem .7rem;font:inherit;border:1px solid #c5c9d3;border-radius:8px}
textarea{resize:vertical}.choice{display:flex;gap:.5rem;align-items:center;font-weight:400;margin:.25rem 0}.consent{font-weight:400}
input:focus,textarea:focus,button:focus{outline:3px solid ${accent};outline-offset:2px}.help{margin:.3rem 0 0;color:#5b6170;font-size:.9rem}
.error,.summary{color:#b3261e}.invalid input,.invalid textarea{border-color:#b3261e}.req{color:#b3261e}
button{background:${accent};color:#fff;border:0;border-radius:8px;padding:.7rem 1.4rem;font:inherit;font-weight:600;cursor:pointer}
input[type=radio],input[type=checkbox]{accent-color:${accent};width:1.1rem;height:1.1rem}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}[hidden]{display:none!important}`
}

/** Shows a question only when its condition holds, and keeps a hidden one out of the post. */
function script(embedded: boolean): string {
  return `(()=>{const f=document.querySelector('form');if(!f)return;
const vals=(id)=>Array.from(f.querySelectorAll('[name="'+id+'"]')).filter(e=>(e.type==='radio'||e.type==='checkbox')?e.checked:e.value!=='').map(e=>e.value);
const shown=new Set();
const update=()=>{shown.clear();for(const q of f.querySelectorAll('[data-question]')){const c=q.dataset.showIf;let show=true;
if(c){const s=JSON.parse(c);show=shown.has(s.q)&&vals(s.q).some(v=>s.a.includes(v))}
q.hidden=!show;for(const e of q.querySelectorAll('input,textarea,select'))e.disabled=!show;if(show)shown.add(q.dataset.question)}
${embedded ? "parent.postMessage({philoForm:true,height:document.documentElement.scrollHeight},'*')" : ''}};
f.addEventListener('change',update);f.addEventListener('input',update);update();
${embedded ? 'new ResizeObserver(update).observe(document.body);' : ''}})()`
}

function documentHtml(
  title: string,
  input: Pick<PageInput, 'nonce' | 'embedded' | 'definition' | 'language'>,
  body: string,
  withScript: boolean,
): string {
  const embedded = input.embedded === true
  return `<!DOCTYPE html><html lang="${input.language ?? DEFAULT_LANGUAGE}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style nonce="${input.nonce}">${styles(input.definition.accent, embedded)}</style></head><body><main>${body}</main>${
    withScript ? `<script nonce="${input.nonce}">${script(embedded)}</script>` : ''
  }</body></html>`
}

export function renderFormPage(input: PageInput): string {
  const { definition } = input
  const t = wordsOf(input)
  const errors = input.errors === undefined ? 0 : Object.keys(input.errors).length
  const hidden = [
    `<input type="hidden" name="_t" value="${escapeHtml(input.token)}">`,
    '<input type="hidden" name="_page" value="1">',
    ...(input.embedded === true ? ['<input type="hidden" name="_embed" value="1">'] : []),
    ...Object.entries(input.carried).map(
      ([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`,
    ),
  ].join('')
  const body = `${input.businessName === '' ? '' : `<p class="business">${escapeHtml(input.businessName)}</p>`}<h1>${escapeHtml(definition.title)}</h1>${
    definition.intro === null ? '' : `<p class="intro">${escapeHtml(definition.intro)}</p>`
  }${errors === 0 ? '' : `<p class="summary" role="alert">${escapeHtml(t('forms', 'checkAnswers', { count: errors }))}</p>`}<form method="post" action="${escapeHtml(input.action)}" enctype="multipart/form-data" novalidate>${hidden}<div class="hp" aria-hidden="true"><label for="_hp">${escapeHtml(t('forms', 'leaveEmpty'))}</label><input type="text" id="_hp" name="_hp" tabindex="-1" autocomplete="off"></div>${definition.questions
    .map((question) => questionHtml(question, input))
    .join('')}<button type="submit">${escapeHtml(definition.submitLabel)}</button></form>`
  return documentHtml(definition.title, input, body, true)
}

export function renderThanksPage(
  input: Pick<PageInput, 'definition' | 'nonce' | 'embedded' | 'businessName' | 'language'>,
): string {
  const body = `${input.businessName === '' ? '' : `<p class="business">${escapeHtml(input.businessName)}</p>`}<h1>${escapeHtml(input.definition.title)}</h1><p class="intro" role="status">${escapeHtml(input.definition.successMessage)}</p>`
  return documentHtml(input.definition.title, input, body, input.embedded === true)
}

/**
 * The embed: one script tag on the operator's page. It puts the form in an
 * iframe after itself, carrying the host page's attribution keys and referrer,
 * and sizes the iframe to the form.
 */
/** `title` names the iframe for screen readers: the form's own title. */
/** A JSON string literal safe anywhere in script: no `<`, `>`, `&` or line separators left raw. */
function scriptString(value: string): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export function embedScript(pageUrl: string, title: string): string {
  const keys = JSON.stringify(PAGE_ATTRIBUTION_KEYS.filter((key) => !key.startsWith('_')))
  return `(()=>{const me=document.currentScript;const u=new URL(${scriptString(pageUrl)});
const q=new URLSearchParams(location.search);for(const k of ${keys}){const v=q.get(k);if(v)u.searchParams.set(k,v)}
if(document.referrer)u.searchParams.set('_referrer',document.referrer);u.searchParams.set('_landing_page',location.pathname);u.searchParams.set('embed','1');
try{const v=localStorage.getItem('philo_vid');if(v&&/^[A-Za-z0-9_-]{22,32}$/.test(v))u.searchParams.set('_vid',v)}catch(e){}
const f=document.createElement('iframe');f.src=u.toString();f.title=${scriptString(title)};f.style.cssText='width:100%;border:0;min-height:480px';f.loading='lazy';
window.addEventListener('message',(e)=>{if(e.source===f.contentWindow&&e.data&&e.data.philoForm&&typeof e.data.height==='number')f.style.height=Math.ceil(e.data.height)+'px'});
me.parentNode.insertBefore(f,me.nextSibling)})()`
}

/**
 * Headers for a page Philo serves: a nonce for its one style and script, posts
 * only to this server (and to the operator's thank-you address, which a
 * browser checks a form's redirect against), and framing by the form's own
 * origins, or by any site when it names none.
 */
export function pageHeaders(options: {
  nonce: string
  origins: string[]
  redirectUrl: string | null
}): Record<string, string> {
  const origins = options.origins.filter((origin) => origin === '*' || /^https?:\/\/[^\s;,'"]+$/.test(origin))
  const ancestors = origins.length === 0 || origins.includes('*') ? '*' : origins.join(' ')
  let redirectOrigin = ''
  if (options.redirectUrl !== null) {
    try {
      redirectOrigin = ` ${new URL(options.redirectUrl).origin}`
    } catch {
      redirectOrigin = ''
    }
  }
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': [
      "default-src 'none'",
      `style-src 'nonce-${options.nonce}'`,
      `script-src 'nonce-${options.nonce}'`,
      `form-action 'self'${redirectOrigin}`,
      "base-uri 'none'",
      `frame-ancestors ${ancestors}`,
    ].join('; '),
  }
}

/** The form's look, for other public pages that ask questions — the portal (ADR-0041). */
export function formStyles(): string {
  return styles(null, false)
}

/** Questions rendered as the form page renders them, for pages that post elsewhere. */
export function questionsHtml(
  questions: FormQuestion[],
  input: Pick<PageInput, 'fields' | 'values' | 'errors' | 'language'>,
): string {
  const page = {
    ...input,
    definition: { questions } as FormDefinition,
    businessName: '',
    action: '',
    token: '',
    nonce: '',
    carried: {},
  } satisfies PageInput
  return questions.map((question) => questionHtml(question, page)).join('')
}
