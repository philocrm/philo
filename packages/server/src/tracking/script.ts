/**
 * `GET /t.js` — ADR-0037. One script an operator adds to their site. It fills
 * ADR-0018's attribution and the visitor id into forms that post to this
 * Philo, and, when tracking is on and the browser does not ask otherwise,
 * sends a page view per page. No cookies; the visitor id lives in the site's
 * own `localStorage`. Written as plain ES2017 with no dependencies, so it
 * runs as served.
 */
export const TRACKING_SCRIPT = `(function () {
  'use strict'
  var me = document.currentScript
  if (!me || !me.src) return
  var base = new URL(me.src).origin
  var KEY = 'philo_vid'
  var TOUCH = 'philo_touch'
  var UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']
  var CLICK = ['fbclid', 'gclid', 'gbraid', 'wbraid', 'ttclid', 'li_fat_id']
  var optedOut = navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1'
  var waiting = me.getAttribute('data-consent') === 'wait'
  var queued = []

  function store(kind) {
    try { return kind === 'local' ? window.localStorage : window.sessionStorage } catch (e) { return null }
  }

  function visitorId(create) {
    if (optedOut || waiting) return null
    var local = store('local')
    if (!local) return null
    var id = local.getItem(KEY)
    if (id && /^[A-Za-z0-9_-]{22,32}$/.test(id)) return id
    if (!create) return null
    var bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    id = btoa(String.fromCharCode.apply(null, bytes)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
    local.setItem(KEY, id)
    return id
  }

  // ADR-0018: the first page of the tab with a tag, a click id or another site's referrer wins.
  function touch() {
    var session = store('session')
    var saved = session && session.getItem(TOUCH)
    if (saved) {
      try { return JSON.parse(saved) } catch (e) {}
    }
    var params = new URLSearchParams(location.search)
    var found = {}
    var any = false
    UTM.concat(CLICK).forEach(function (key) {
      var value = params.get(key)
      if (value) { found[key] = value; any = true }
    })
    if (document.referrer) {
      try {
        var host = new URL(document.referrer).hostname
        if (host && host !== location.hostname) { found._referrer = host; any = true }
      } catch (e) {}
    }
    if (!any) return {}
    found._landing_page = location.pathname
    if (session) session.setItem(TOUCH, JSON.stringify(found))
    return found
  }

  function fillForms() {
    var values = touch()
    var id = visitorId(false)
    if (id) values = Object.assign({}, values, { _vid: id })
    var forms = document.querySelectorAll('form')
    for (var i = 0; i < forms.length; i++) {
      var form = forms[i]
      var action = form.getAttribute('action') || ''
      var target
      try { target = new URL(action, location.href) } catch (e) { continue }
      if (target.origin !== base || !/^\\/(api\\/intake|f)\\//.test(target.pathname)) continue
      Object.keys(values).forEach(function (key) {
        var input = form.querySelector('input[name="' + key + '"]')
        if (!input) {
          input = document.createElement('input')
          input.type = 'hidden'
          input.name = key
          form.appendChild(input)
        }
        if (!input.value) input.value = values[key]
      })
    }
    // Links to Philo's own form pages carry the id the same way the embed does.
    if (!id) return
    var links = document.querySelectorAll('a[href]')
    for (var k = 0; k < links.length; k++) {
      var url
      try { url = new URL(links[k].getAttribute('href'), location.href) } catch (e) { continue }
      if (url.origin !== base || !/^\\/f\\//.test(url.pathname) || url.searchParams.get('_vid') === id) continue
      url.searchParams.set('_vid', id)
      links[k].setAttribute('href', url.toString())
    }
  }

  var lastPath = null
  function pageView() {
    if (optedOut) return
    if (waiting) { queued.push(true); return }
    var id = visitorId(true)
    if (!id || location.pathname === lastPath) return
    var first = lastPath === null
    lastPath = location.pathname
    var body = { v: id, p: location.pathname }
    var params = new URLSearchParams(location.search)
    var token = params.get('philo_t')
    if (token) {
      body.t = token
      params.delete('philo_t')
      var rest = params.toString()
      history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash)
    }
    if (first) {
      var seen = touch()
      if (seen._referrer) body.r = seen._referrer
      var tags = {}
      UTM.concat(CLICK).forEach(function (key) { if (seen[key]) tags[key] = seen[key] })
      if (Object.keys(tags).length > 0) body.u = tags
    }
    var data = JSON.stringify(body)
    var url = base + '/api/t'
    if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([data], { type: 'text/plain' }))) return
    fetch(url, { method: 'POST', body: data, keepalive: true, mode: 'cors', credentials: 'omit', headers: { 'Content-Type': 'text/plain' } }).catch(function () {})
  }

  function wrap(name) {
    var original = history[name]
    history[name] = function () {
      var result = original.apply(this, arguments)
      setTimeout(pageView, 0)
      return result
    }
  }
  wrap('pushState')
  wrap('replaceState')
  window.addEventListener('popstate', pageView)

  var api = function (command) {
    if (command === 'consent' && waiting) {
      waiting = false
      fillForms()
      if (queued.length > 0) { queued = []; pageView() }
    } else if (command === 'revoke') {
      waiting = true
      var local = store('local')
      if (local) local.removeItem(KEY)
    }
  }
  var pending = window.philo && window.philo.q
  window.philo = api
  if (pending) for (var j = 0; j < pending.length; j++) api.apply(null, pending[j])

  function start() {
    // The page view first: it makes the id, so a form sent from the first page carries it.
    pageView()
    fillForms()
    // A busy page changes many times a second; one look after it settles is enough.
    var due = false
    new MutationObserver(function () {
      if (due) return
      due = true
      setTimeout(function () { due = false; fillForms() }, 100)
    }).observe(document.body, { childList: true, subtree: true })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
`
