import { translate } from './i18n/index.ts'
import { useState } from 'react'
import { HONEYPOT_FIELD, type FunnelForm } from './api.ts'

/** A form a website can paste in as-is, posting straight to this funnel. */
export function sampleForm(intakeUrl: string): string {
  return `<form method="post" action="${intakeUrl}">
  <input name="name" placeholder="${translate('intake', 'sampleName')}">
  <input name="email" type="email" placeholder="${translate('intake', 'sampleEmail')}">
  <input name="phone" type="tel" placeholder="${translate('intake', 'samplePhone')}">
  <!-- Any other field is kept with the lead, under its own name. -->
  <textarea name="message"></textarea>
  <!-- Spam trap: hidden from people, filled in by bots. Leave it empty. -->
  <input name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off" style="display:none">
  <button type="submit">${translate('intake', 'sampleSend')}</button>
</form>`
}

/** The intake path every form key sits under: what the script looks for in a form's action. */
function intakePrefix(intakeUrl: string): string {
  const at = intakeUrl.lastIndexOf('/api/intake/')
  return at === -1 ? intakeUrl : intakeUrl.slice(0, at + '/api/intake/'.length)
}

/**
 * The attribution snippet — ADR-0018. Pasted on the operator's own pages, never
 * served by Philo. It remembers the first page of the visit that carried UTM
 * tags, a click id or another site as referrer, in sessionStorage only, and
 * fills hidden inputs on any form posting to this Philo. Written as plain ES5
 * so it runs on whatever page it lands on, and kept short enough to read.
 */
export function attributionScript(intakeUrl: string): string {
  return `<script>
/* Philo: remembers where this visit came from (UTM tags, ad click ids, the
   referring site's name) and adds it to forms that post to Philo. No cookies;
   kept only in this tab, and sent only with the visitor's own form. */
(function () {
  var INTAKE = ${JSON.stringify(intakePrefix(intakeUrl))};
  var KEY = 'philo_attribution';
  var PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'fbclid', 'gclid', 'gbraid', 'wbraid', 'ttclid', 'li_fat_id'];
  var store, saved = null;
  try { store = window.sessionStorage; store.getItem(KEY); } catch (e) { return; }
  try { saved = JSON.parse(store.getItem(KEY)); } catch (e) {}
  if (!saved) {
    var query = new URLSearchParams(location.search), found = {}, any = false, host = '';
    PARAMS.forEach(function (name) {
      var value = query.get(name);
      if (value) { found[name] = value.slice(0, 500); any = true; }
    });
    try { host = new URL(document.referrer).hostname; } catch (e) {}
    if (host && host !== location.hostname) { found._referrer = host; any = true; }
    if (any) {
      found._landing_page = location.pathname;
      saved = found;
      try { store.setItem(KEY, JSON.stringify(saved)); } catch (e) {}
    }
  }
  if (!saved) return;
  function fill(form) {
    var action = '';
    try { action = new URL(form.getAttribute('action') || '', location.href).href; } catch (e) {}
    if (action.indexOf(INTAKE) !== 0) return;
    Object.keys(saved).forEach(function (name) {
      var input = form.querySelector('input[name="' + name + '"]');
      if (!input) {
        input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        form.appendChild(input);
      }
      if (!input.value) input.value = saved[name];
    });
  }
  function fillAll() { Array.prototype.forEach.call(document.forms, fill); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fillAll);
  else fillAll();
  document.addEventListener('submit', function (event) { fill(event.target); }, true);
})();
</script>`
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)

  function copy() {
    // Absent on http origins other than localhost, which is a deployment
    // DESIGN.md allows — so the text stays selectable beside the button.
    void navigator.clipboard?.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  }

  return (
    <button type="button" aria-label={label} onClick={copy}>
      {copied ? translate('intake', 'copied') : translate('intake', 'copy')}
    </button>
  )
}

/**
 * Everything a website needs to send leads into one funnel: its form's URL,
 * what to post there, and a form to start from. The URL alone says which
 * funnel — each funnel has a form key of its own (ADR-0009).
 */
export function IntakeDetails({ form }: { form: FunnelForm }) {
  const sample = sampleForm(form.intakeUrl)
  const script = attributionScript(form.intakeUrl)
  return (
    <div className="intake">
      <div className="field">
        <span className="field-label">{translate('intake', 'intakeUrl')}</span>
        <div className="copy-row">
          <code className="intake-url">{form.intakeUrl}</code>
          <CopyButton text={form.intakeUrl} label={translate('intake', 'copyUrl', { name: form.name })} />
        </div>
      </div>
      <p className="hint">
        {translate('intake', 'pointA')} <code>POST</code>
        {translate('intake', 'pointB')} <code>name</code> {translate('intake', 'or')} <code>first_name</code>{' '}
        {translate('intake', 'and')} <code>last_name</code>), <code>email</code> {translate('intake', 'and')}{' '}
        <code>phone</code>
        {translate('intake', 'pointC')} <code>{HONEYPOT_FIELD}</code> {translate('intake', 'pointD')}
      </p>
      <details>
        <summary>{translate('intake', 'sampleForm')}</summary>
        <pre className="intake-sample">{sample}</pre>
        <CopyButton text={sample} label={translate('intake', 'copySample', { name: form.name })} />
      </details>
      <details>
        <summary>{translate('intake', 'whereFrom')}</summary>
        <p className="hint">
          {translate('intake', 'scriptA')} <code>{'</body>'}</code>
          {translate('intake', 'scriptB')}
        </p>
        <pre className="intake-sample">{script}</pre>
        <CopyButton text={script} label={translate('intake', 'copyScript', { name: form.name })} />
      </details>
    </div>
  )
}
