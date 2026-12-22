import type { Translate } from '../i18n/catalog.ts'

/**
 * The chat widget — ADR-0038. Plain JavaScript in a shadow root, no
 * framework. Written with `String.raw` and without template literals inside,
 * so nothing in it is an escape or an interpolation on the server's side.
 * Its words come in as `W`, in the business's lead language — ADR-0040 — and
 * the settings it needs before there is a chat as `S`.
 */
const CHAT_SCRIPT = String.raw`(function () {
  'use strict'
  /*WORDS*/
  if (window.__philoChat) return
  window.__philoChat = true
  var me = document.currentScript
  if (!me || !me.src) return
  var base = me.src.replace(/\/chat\.js(?:\?.*)?$/, '')
  // On the lead portal the page names the lead: its chat is theirs from the start.
  var portal = me.getAttribute('data-portal')
  var KEY = portal ? 'philo_chat_p' + portal.slice(0, 12) : 'philo_chat'
  var token = null
  try { token = localStorage.getItem(KEY) } catch (e) {}
  var state = { open: false, chat: null, messages: [], seen: {}, stream: null, typingAt: 0 }

  var host = document.createElement('div')
  host.setAttribute('data-philo-chat', '')
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host
  var style = document.createElement('style')
  if (me.nonce) style.nonce = me.nonce
  style.textContent = [
    ':host{all:initial}',
    '.b{position:fixed;right:20px;bottom:20px;z-index:2147483000;font:15px/1.4 system-ui,sans-serif}',
    '.t{width:56px;height:56px;border-radius:50%;border:0;background:#1f4fd1;color:#fff;cursor:pointer;font-size:24px;box-shadow:0 4px 14px rgba(0,0,0,.25)}',
    '.p{position:absolute;right:0;bottom:68px;width:320px;max-width:calc(100vw - 40px);height:440px;max-height:calc(100vh - 110px);background:#fff;color:#111;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.25);display:flex;flex-direction:column;overflow:hidden}',
    '.h{padding:12px 14px;background:#1f4fd1;color:#fff;font-weight:600;display:flex;justify-content:space-between;align-items:center}',
    '.h button{background:none;border:0;color:#fff;font-size:20px;cursor:pointer}',
    '.m{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px}',
    '.g,.i,.o{padding:8px 10px;border-radius:10px;max-width:85%;white-space:pre-wrap;word-wrap:break-word}',
    '.g{background:#f0f2f5;align-self:flex-start}',
    '.o{background:#f0f2f5;align-self:flex-start}',
    '.i{background:#1f4fd1;color:#fff;align-self:flex-end}',
    '.w{font-size:12px;color:#666;padding:0 14px 4px;min-height:16px}',
    'form{display:flex;gap:6px;padding:10px;border-top:1px solid #e3e3e3}',
    'form.c{flex-direction:column}',
    'input,textarea{font:inherit;padding:8px;border:1px solid #ccc;border-radius:8px;flex:1;min-width:0}',
    'textarea{resize:none;height:40px}',
    'form button{font:inherit;padding:8px 12px;border:0;border-radius:8px;background:#1f4fd1;color:#fff;cursor:pointer}',
    '.e{color:#b00020;font-size:13px}'
  ].join('')
  root.appendChild(style)
  var box = el('div', 'b')
  var toggle = el('button', 't')
  toggle.type = 'button'
  toggle.setAttribute('aria-label', W.chatWithUs)
  toggle.textContent = '\u{1F4AC}'
  box.appendChild(toggle)
  root.appendChild(box)

  function el(tag, cls, text) {
    var node = document.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }

  function call(method, path, body) {
    var headers = { 'Content-Type': 'application/json' }
    if (token) headers['x-philo-chat'] = token
    return fetch(base + '/api/chat' + path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit'
    }).then(function (res) {
      if (res.status === 204) return {}
      return res.json().then(function (json) {
        if (!res.ok) { var err = new Error(json && json.error || 'failed'); err.status = res.status; throw err }
        return json
      })
    })
  }

  var panel, list, typing, form, contact, errorLine
  function build() {
    panel = el('div', 'p')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', W.chat)
    var head = el('div', 'h')
    head.appendChild(el('span', '', W.chatWithUs))
    var close = el('button', '', '\u00D7')
    close.type = 'button'
    close.setAttribute('aria-label', W.close)
    close.onclick = function () { show(false) }
    head.appendChild(close)
    panel.appendChild(head)
    list = el('div', 'm')
    list.setAttribute('aria-live', 'polite')
    panel.appendChild(list)
    typing = el('div', 'w')
    panel.appendChild(typing)
    errorLine = el('div', 'e')
    panel.appendChild(errorLine)
    form = el('form')
    var text = el('textarea')
    text.setAttribute('aria-label', W.yourMessage)
    text.placeholder = W.write
    text.maxLength = 4000
    text.onkeydown = function (event) {
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(text) }
      else if (Date.now() - state.typingAt > 3000 && token) {
        state.typingAt = Date.now()
        call('POST', '/typing').catch(function () {})
      }
    }
    var go = el('button', '', W.send)
    go.type = 'submit'
    form.onsubmit = function (event) { event.preventDefault(); send(text) }
    form.appendChild(text)
    form.appendChild(go)
    panel.appendChild(form)
    box.insertBefore(panel, toggle)
  }

  function askContact() {
    // On the portal the business already knows who this is.
    if (portal || (state.chat && state.chat.attached)) return false
    var ask = (state.chat || S).askContact
    var said = state.messages.some(function (m) { return m.direction === 'in' })
    return ask === 'before' ? true : ask === 'after_first' ? said : false
  }

  function renderContact() {
    if (!askContact()) { if (contact) { contact.remove(); contact = null } return }
    if (contact) return
    contact = el('form', 'c')
    contact.appendChild(el('span', '', W.reach))
    var name = el('input'); name.placeholder = W.name; name.setAttribute('aria-label', W.name); name.maxLength = 200
    var email = el('input'); email.type = 'email'; email.placeholder = W.email; email.setAttribute('aria-label', W.email); email.maxLength = 320
    var phone = el('input'); phone.type = 'tel'; phone.placeholder = W.phoneOptional; phone.setAttribute('aria-label', W.phone); phone.maxLength = 200
    var go = el('button', '', W.save)
    go.type = 'submit'
    contact.appendChild(name); contact.appendChild(email); contact.appendChild(phone); contact.appendChild(go)
    contact.onsubmit = function (event) {
      event.preventDefault()
      ensureChat().then(function () {
        return call('POST', '/contact', { name: name.value, email: email.value, phone: phone.value })
      }).then(function (view) {
        state.chat = view.chat
        errorLine.textContent = ''
        renderContact()
      }).catch(function () { errorLine.textContent = W.needContact })
    }
    panel.insertBefore(contact, form)
  }

  function add(message) {
    if (state.seen[message.id]) return
    state.seen[message.id] = true
    state.messages.push(message)
    list.appendChild(el('div', message.direction === 'in' ? 'i' : 'o', message.body))
    list.scrollTop = list.scrollHeight
  }

  function render(view) {
    state.chat = view.chat
    list.textContent = ''
    state.seen = {}
    state.messages = []
    if (view.chat.greeting) list.appendChild(el('div', 'g', view.chat.greeting))
    view.messages.forEach(add)
    renderContact()
  }

  function ensureChat() {
    if (token && state.chat) return Promise.resolve()
    var visitorId = null
    try { visitorId = localStorage.getItem('philo_vid') } catch (e) {}
    var start = portal ? { portal: portal } : visitorId ? { visitorId: visitorId } : {}
    return call('POST', '', start).then(function (view) {
      token = view.token
      try { localStorage.setItem(KEY, token) } catch (e) {}
      render(view)
      listen()
    })
  }

  // The chat is gone, deleted after its days or with its lead: the next words start a new one.
  function forget() {
    token = null
    try { localStorage.removeItem(KEY) } catch (e) {}
    state.chat = null
    if (state.stream) state.stream.abort()
  }

  function say(text, again) {
    return ensureChat().then(function () {
      return call('POST', '/messages', { text: text })
    }).catch(function (error) {
      if (again || !error || error.status !== 404) throw error
      forget()
      return say(text, true)
    })
  }

  function send(input) {
    var text = input.value.trim()
    if (!text) return
    input.value = ''
    errorLine.textContent = ''
    say(text, false).then(function (answer) {
      add(answer.message)
      renderContact()
    }).catch(function () {
      input.value = text
      errorLine.textContent = W.notSent
    })
  }

  function listen() {
    if (!token || state.stream) return
    var controller = new AbortController()
    state.stream = controller
    fetch(base + '/api/chat/events', { headers: { 'x-philo-chat': token }, signal: controller.signal, credentials: 'omit' })
      .then(function (res) {
        if (!res.ok || !res.body) throw new Error('stream')
        var reader = res.body.getReader()
        var decoder = new TextDecoder()
        var buffer = ''
        function pump() {
          return reader.read().then(function (part) {
            if (part.done) throw new Error('ended')
            buffer += decoder.decode(part.value, { stream: true })
            var blocks = buffer.split('\n\n')
            buffer = blocks.pop()
            blocks.forEach(function (block) {
              var data = block.split('\n').filter(function (line) { return line.indexOf('data: ') === 0 }).map(function (line) { return line.slice(6) }).join('')
              if (data) handle(JSON.parse(data))
            })
            return pump()
          })
        }
        return pump()
      })
      .catch(function () {})
      .then(function () {
        if (state.stream === controller) state.stream = null
        // What was said while the stream was down comes with the refresh.
        if (state.open && token) setTimeout(refresh, 3000)
      })
  }

  var typingTimer
  function handle(event) {
    if (event.type === 'message') { add(event.message); typing.textContent = '' }
    else if (event.type === 'typing' && event.who === 'staff') {
      typing.textContent = W.typing
      clearTimeout(typingTimer)
      typingTimer = setTimeout(function () { typing.textContent = '' }, 4000)
    } else if (event.type === 'attached' && state.chat) { state.chat.attached = true; renderContact() }
  }

  function show(open) {
    state.open = open
    if (open && !panel) build()
    if (panel) panel.style.display = open ? 'flex' : 'none'
    toggle.setAttribute('aria-expanded', String(open))
    if (!open) {
      if (state.stream) state.stream.abort()
      return
    }
    if (token) refresh()
    else start()
  }

  function refresh() {
    if (!state.open || !token || state.stream) return
    call('GET', '').then(function (view) {
      var last = view.messages[view.messages.length - 1]
      // Nothing new: leave the list where the visitor scrolled it.
      if (state.chat && (!last || state.seen[last.id])) { state.chat = view.chat; renderContact() }
      else render(view)
      listen()
    }).catch(function (error) {
      if (error && error.status === 404) forget()
      else setTimeout(refresh, 10000)
      if (!state.chat) start()
    })
  }

  function start() {
    // Nothing is created until the visitor writes.
    list.textContent = ''
    state.messages = []
    state.seen = {}
    if (S.greeting) list.appendChild(el('div', 'g', S.greeting))
    renderContact()
  }

  toggle.onclick = function () { show(!state.open) }
  if (document.body) document.body.appendChild(host)
  else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(host) })
})()
`

/** JSON in a script: `<` is escaped so no word can close a tag around it. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

/** The widget with its words and settings filled in. */
export function chatScript(t: Translate, settings: { greeting: string; askContact: string }): string {
  const words = {
    chatWithUs: t('chat', 'chatWithUs'),
    chat: t('chat', 'chat'),
    close: t('chat', 'close'),
    yourMessage: t('chat', 'yourMessage'),
    write: t('chat', 'write'),
    send: t('chat', 'send'),
    reach: t('chat', 'reach'),
    name: t('chat', 'name'),
    email: t('chat', 'email'),
    phoneOptional: t('chat', 'phoneOptional'),
    phone: t('chat', 'phone'),
    save: t('chat', 'save'),
    needContact: t('chat', 'needContact'),
    notSent: t('chat', 'notSent'),
    typing: t('chat', 'typing'),
  }
  // A function, because `$` in replacement text has a meaning of its own.
  const { greeting, askContact } = settings
  return CHAT_SCRIPT.replace('/*WORDS*/', () => `var W = ${scriptJson(words)}, S = ${scriptJson({ greeting, askContact })}`)
}
