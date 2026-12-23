/*
 * Philo's service worker. Not bundled: vite.config.ts emits this file verbatim
 * at /sw.js, filling in the two placeholders below from the build it just made.
 * Every deploy therefore names its own cache, and `activate` can drop the
 * previous one whole.
 *
 * Two jobs, both deliberately small:
 *   1. Keep the app shell openable when the network is not there.
 *   2. Render a push the browser could not render itself (see `push` below).
 */

const CACHE = 'philo-__PHILO_BUILD__'

/** The shell and the hashed files it pulls in — enough to boot with no network. */
const PRECACHE = __PHILO_PRECACHE__

/** The one navigation response worth keeping: the server answers every client-side route with it. */
const SHELL = '/'

/** CALLBACK_PATH in auth.ts. */
const CALLBACK = '/auth/callback'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // All or nothing: a shell cached without its bundle is a blank screen,
      // and failing here leaves the previous worker in charge.
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // The sign-in callback is the browser's to load. The extra-token helper's
  // hidden frame lands here, and renders only under the callback's own
  // `frame-ancestors 'self'`; the cached shell carries the shell's `'none'`,
  // so falling back to it would block the frame. Offline there is no code
  // exchange to finish anyway.
  if (url.pathname === CALLBACK) return

  // Network first, so a deploy is picked up on the next load rather than
  // whenever the shell happens to fall out of the cache.
  if (request.mode === 'navigate') {
    event.respondWith(shellFirstFromNetwork(request))
    return
  }

  // Content-hashed by vite, so a hit is never stale. Everything else — the API
  // above all — is left alone: a cached answer about leads is a wrong answer.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request))
  }
})

/**
 * The network answer goes straight back, and the cache is left alone. What is
 * in it is this build's shell alongside this build's assets, and a deploy that
 * landed a minute ago would overwrite the first without the second — a shell
 * asking for bundles that are not there, which is a blank screen offline. The
 * new build gets its own cache when its own worker installs.
 */
async function shellFirstFromNetwork(request) {
  try {
    return await fetch(request)
  } catch (error) {
    const cached = await caches.open(CACHE).then((cache) => cache.match(SHELL))
    if (cached) return cached
    throw error
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) await store(cache, request, response)
  return response
}

/**
 * Writing to the cache is best-effort. Storage can be full or evicted mid-write,
 * and neither is a reason to fail a request whose answer is already in hand.
 */
async function store(cache, key, response) {
  try {
    await cache.put(key, response.clone())
  } catch {
    // Nothing to do: the response still goes back, just without being kept.
  }
}

/*
 * Declarative Web Push (DESIGN.md, Notifications), one payload for every
 * browser. The push names no one (ADR-0046); it carries a one-use token this
 * worker trades for the words. Safari has parsed the payload already: it hands
 * over `event.notification`, and shows that itself if nothing is shown here.
 * Every other browser hands over the JSON, and a push must end in a
 * notification, so without the words the plain one is shown.
 */
self.addEventListener('push', (event) => {
  // The second name is the one Safari's first versions of this proposed.
  const proposed = event.notification ?? event.proposedNotification
  const notification = proposed ?? readDeclarativeNotification(event.data)
  if (!notification) return
  event.waitUntil(showAlert(notification, !proposed))
})

/** Long enough for a phone that is just waking its radio, and well inside a push event's life. */
const DETAILS_DEADLINE_MS = 8000

async function showAlert(notification, mustShow) {
  const text = await fetchDetails(notification.data?.details)
  if (text === undefined && !mustShow) return
  await self.registration.showNotification(text?.title ?? notification.title, {
    body: text?.body ?? notification.body,
    tag: notification.tag,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { navigate: notification.navigate },
  })
}

/** The words for this alert, or undefined for any reason at all: offline, used, expired, or an API on another host. */
async function fetchDetails(token) {
  if (typeof token !== 'string') return undefined
  try {
    const response = await fetch('/api/push/alert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'omit',
      signal: AbortSignal.timeout(DETAILS_DEADLINE_MS),
    })
    if (!response.ok) return undefined
    const text = await response.json()
    return typeof text?.title === 'string' && typeof text.body === 'string' ? text : undefined
  } catch {
    return undefined
  }
}

function readDeclarativeNotification(data) {
  if (!data) return undefined
  let payload
  try {
    payload = data.json()
  } catch {
    // A payload this worker cannot parse is not worth a blank notification.
    return undefined
  }
  const notification = payload?.notification
  if (typeof notification?.title !== 'string') return undefined
  return notification
}

/*
 * The browser replaced this subscription on its own — key expiry, or a push
 * service rotating the endpoint. Without a new one, every later lead would be
 * pushed nowhere. The worker can re-subscribe, but it cannot tell the server:
 * the API takes only a bearer token (ADR-0006), and the token lives with the
 * page, not here. So it subscribes with the key the old subscription used, and
 * the app registers the result on its next signed-in load (`syncPushSubscription`).
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(resubscribe(event))
})

async function resubscribe(event) {
  // Already replaced by the browser: nothing left for the worker to do.
  if (event.newSubscription) return
  const key = event.oldSubscription?.options?.applicationServerKey
  // No key to subscribe with. The settings toggle reads "off", which is the
  // truth, and email is the guaranteed channel meanwhile (ADR-0004).
  if (!key) return
  try {
    await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  } catch {
    // Best-effort by design. The stale row is pruned by the 410 it earns on
    // the next send, and the toggle re-subscribes when next used.
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const navigateTo = event.notification.data?.navigate
  if (typeof navigateTo !== 'string') return
  event.waitUntil(openApp(navigateTo))
})

/** Reuse an open window when there is one; a second copy of the app helps nobody. */
async function openApp(navigateTo) {
  let target
  try {
    target = new URL(navigateTo, self.location.origin)
  } catch {
    return
  }
  // The payload arrives from the network, so where it points is not taken on trust.
  if (target.origin !== self.location.origin) return

  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const existing = windows.find((client) => client.url === target.href) ?? windows[0]
  if (existing === undefined) return self.clients.openWindow(target.href)

  await existing.focus()
  if (existing.url === target.href) return
  try {
    await existing.navigate(target.href)
  } catch {
    // navigate() refuses on a window this worker does not control — the tab was
    // open before the worker took over. A new window still gets them there.
    await self.clients.openWindow(target.href)
  }
}
