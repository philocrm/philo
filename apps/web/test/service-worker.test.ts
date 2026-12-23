import { describe, expect, it, vi } from 'vitest'
import { CALLBACK_PATH } from '../src/auth.ts'
import {
  loadServiceWorker,
  makeClient,
  ORIGIN,
  pushEvent,
  TEST_PRECACHE,
} from './support/service-worker.ts'

function navigation(path: string) {
  return { request: { url: `${ORIGIN}${path}`, method: 'GET', mode: 'navigate' } }
}

function assetRequest(path: string) {
  return { request: { url: `${ORIGIN}${path}`, method: 'GET', mode: 'no-cors' } }
}

function html(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

describe('install and activate', () => {
  it('precaches the whole shell — not just the page — and takes over', async () => {
    const worker = loadServiceWorker()
    await worker.dispatch('install', {})

    expect(worker.skippedWaiting).toBe(true)
    const cache = worker.caches.get(worker.cacheName)
    // A shell cached without its bundle is a blank screen offline.
    for (const path of TEST_PRECACHE) {
      await expect(cache?.match(path)).resolves.toBeDefined()
    }
  })

  it('fails install rather than taking over with a half-cached shell', async () => {
    const worker = loadServiceWorker(async (input) =>
      String(input).endsWith('.js') ? new Response('gone', { status: 404 }) : new Response('ok'),
    )

    await expect(worker.dispatch('install', {})).rejects.toThrow()
    expect(worker.skippedWaiting).toBe(false)
  })

  it('drops caches from previous builds and claims open pages', async () => {
    const worker = loadServiceWorker()
    await worker.dispatch('install', {})
    worker.caches.set('philo-oldbuild000', worker.caches.get(worker.cacheName)!)

    await worker.dispatch('activate', {})

    expect([...worker.caches.keys()]).toEqual([worker.cacheName])
    expect(worker.claimed).toBe(true)
  })
})

describe('fetch', () => {
  it('serves navigations from the network, so a deploy lands on the next load', async () => {
    const fetchImpl = vi.fn(async () => html('shell from network'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)
    await worker.dispatch('install', {})
    fetchImpl.mockResolvedValue(html('shell from the deploy that just landed'))

    const response = (await worker.dispatch('fetch', navigation('/leads/42'))) as Response
    await expect(response.text()).resolves.toBe('shell from the deploy that just landed')
  })

  it.each([
    ['a newer deploy', 'text/html'],
    ['a navigation that is not the shell at all, like /version', 'application/json'],
  ])('never rewrites the precached shell from %s', async (_label, contentType) => {
    // The cache holds this build's shell beside this build's assets. Half of a
    // newer build in there is a shell asking for bundles that are not present —
    // a blank screen offline, which is what the precache exists to prevent.
    const fetchImpl = vi.fn(async () => html('shell from network'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)
    await worker.dispatch('install', {})
    fetchImpl.mockResolvedValue(new Response('something else', { headers: { 'content-type': contentType } }))

    await worker.dispatch('fetch', navigation('/'))

    const cached = await worker.caches.get(worker.cacheName)?.match('/')
    await expect(cached?.text()).resolves.toBe('shell from network')
  })

  it('falls back to the cached shell when the network is gone', async () => {
    // Installed while online, then the network drops — the sequence a phone in
    // a yard with no signal actually goes through.
    const fetchImpl = vi.fn(async () => html('shell from network'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)
    await worker.dispatch('install', {})
    fetchImpl.mockRejectedValue(new TypeError('offline'))

    const response = (await worker.dispatch('fetch', navigation('/board'))) as Response
    await expect(response.text()).resolves.toBe('shell from network')
  })

  it('leaves the sign-in callback to the browser, so the cached shell never answers it', async () => {
    // The extra-token helper's hidden frame lands here, and the callback's own
    // response is the one whose `frame-ancestors 'self'` lets it render framed.
    // The cached shell carries the shell's `frame-ancestors 'none'`.
    const fetchImpl = vi.fn(async () => html('shell from network'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)
    await worker.dispatch('install', {})
    fetchImpl.mockClear()
    fetchImpl.mockRejectedValue(new TypeError('offline'))

    const response = await worker.dispatch('fetch', navigation(`${CALLBACK_PATH}?code=abc&state=xyz`))

    expect(response).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rethrows when there is neither a network nor a cached shell', async () => {
    const worker = loadServiceWorker(async () => {
      throw new TypeError('offline')
    })

    await expect(worker.dispatch('fetch', navigation('/'))).rejects.toThrow('offline')
  })

  it('serves a precached asset without going to the network at all', async () => {
    const fetchImpl = vi.fn(async () => html('bundle'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)
    await worker.dispatch('install', {})
    fetchImpl.mockClear()

    await worker.dispatch('fetch', assetRequest('/assets/index-abc123.js'))

    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('caches an asset the precache missed, once', async () => {
    const fetchImpl = vi.fn(async () => new Response('lazy chunk'))
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)

    await worker.dispatch('fetch', assetRequest('/assets/later-def456.js'))
    await worker.dispatch('fetch', assetRequest('/assets/later-def456.js'))

    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('still answers when the cache refuses the write', async () => {
    // Quota is a real limit on a phone, and it is not a reason to fail a
    // request whose response has already come back.
    const worker = loadServiceWorker(async () => new Response('bundle'))
    await worker.dispatch('install', {})
    const cache = worker.caches.get(worker.cacheName)
    if (cache !== undefined) {
      cache.put = () => Promise.reject(new DOMException('quota', 'QuotaExceededError'))
    }

    const asset = (await worker.dispatch('fetch', assetRequest('/assets/later-def456.js'))) as Response
    await expect(asset.text()).resolves.toBe('bundle')
  })

  it.each([
    ['an API response', { request: { url: `${ORIGIN}/api/v1/leads`, method: 'GET', mode: 'cors' } }],
    ['a cross-origin request', { request: { url: 'https://elsewhere.example.com/x.js', method: 'GET', mode: 'cors' } }],
    ['a mutation', { request: { url: `${ORIGIN}/api/v1/leads`, method: 'POST', mode: 'cors' } }],
  ])('never answers %s', async (_label, event) => {
    const worker = loadServiceWorker()
    await expect(worker.dispatch('fetch', event)).resolves.toBeUndefined()
  })
})

describe('push', () => {
  const declarative = {
    web_push: 8030,
    notification: {
      title: 'New lead: Dana Okafor',
      body: 'Applied through the careers form',
      navigate: `${ORIGIN}/leads/42`,
      tag: 'lead-42',
    },
  }

  it('renders a Declarative Web Push payload', async () => {
    const worker = loadServiceWorker()
    await worker.dispatch('push', pushEvent(declarative))

    expect(worker.shown).toHaveLength(1)
    expect(worker.shown[0]?.title).toBe('New lead: Dana Okafor')
    expect(worker.shown[0]?.options).toMatchObject({
      body: 'Applied through the careers form',
      tag: 'lead-42',
      data: { navigate: `${ORIGIN}/leads/42` },
    })
  })

  describe('with details to fetch (ADR-0046)', () => {
    const TOKEN = 'one-use-token'
    const plain = {
      title: 'New lead',
      body: 'Open Philo to see the details.',
      navigate: `${ORIGIN}/leads/42`,
      tag: 'philo-lead-42',
      data: { details: TOKEN },
    }
    const full = { title: 'New lead: Dana Okafor', body: 'dana@example.com' }

    it('trades the token for the words and shows them', async () => {
      const calls: { url: string; init: RequestInit | undefined }[] = []
      const worker = loadServiceWorker(async (url, init) => {
        calls.push({ url: String(url), init })
        return Response.json(full)
      })
      await worker.dispatch('push', pushEvent({ web_push: 8030, mutable: true, notification: plain }))

      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ url: '/api/push/alert', init: { method: 'POST', body: JSON.stringify({ token: TOKEN }) } })
      expect(worker.shown).toEqual([
        {
          title: full.title,
          options: expect.objectContaining({ body: full.body, tag: plain.tag, data: { navigate: plain.navigate } }),
        },
      ])
    })

    const failures: [string, typeof fetch][] = [
      ['offline', async () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a used token', async () => Response.json({ error: 'not_found' }, { status: 404 })],
      ['a host that answers with the app shell', async () => new Response('<!doctype html>')],
    ]
    it.each(failures)('shows the plain alert when the words cannot be had: %s', async (_label, fetchImpl) => {
      const worker = loadServiceWorker(fetchImpl)
      await worker.dispatch('push', pushEvent({ web_push: 8030, mutable: true, notification: plain }))
      expect(worker.shown.map((one) => [one.title, one.options['body']])).toEqual([[plain.title, plain.body]])
    })

    it('reads the notification Safari has already parsed, and leaves showing the plain one to Safari', async () => {
      const online = loadServiceWorker(async () => Response.json(full))
      await online.dispatch('push', { data: null, notification: plain })
      expect(online.shown[0]?.title).toBe(full.title)

      const offline = loadServiceWorker(failures[0]![1])
      await offline.dispatch('push', { data: null, notification: plain })
      expect(offline.shown).toHaveLength(0)
    })
  })

  it.each([
    ['no data at all', {}],
    ['a body that is not JSON', { data: { json: () => JSON.parse('not json') } }],
    ['JSON in some other shape', pushEvent({ hello: 'world' })],
    ['a notification with no title', pushEvent({ notification: { body: 'orphaned' } })],
  ])('shows nothing for %s', async (_label, event) => {
    const worker = loadServiceWorker()
    await worker.dispatch('push', event)
    expect(worker.shown).toHaveLength(0)
  })
})

/**
 * A browser rotating this subscription on its own. The worker holds no token,
 * so it re-subscribes and leaves telling the server to the app's next
 * signed-in load.
 */
describe('pushsubscriptionchange', () => {
  const OLD_KEY = new Uint8Array([4, 1, 2, 3]).buffer

  it('re-subscribes with the key the old subscription used, and calls no API', async () => {
    const fetchImpl = vi.fn(defaultResponse)
    const worker = loadServiceWorker(fetchImpl as unknown as typeof fetch)

    await worker.dispatch('pushsubscriptionchange', { oldSubscription: { options: { applicationServerKey: OLD_KEY } } })

    expect(worker.subscribeCalls).toEqual([{ userVisibleOnly: true, applicationServerKey: OLD_KEY }])
    // Bearer-only API: an unauthenticated call could only be refused.
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('leaves a subscription the browser already replaced alone', async () => {
    const worker = loadServiceWorker()

    await worker.dispatch('pushsubscriptionchange', {
      oldSubscription: { options: { applicationServerKey: OLD_KEY } },
      newSubscription: { endpoint: `${ORIGIN}/push/new` },
    })

    expect(worker.subscribeCalls).toEqual([])
  })

  it('gives up quietly when there is no key to subscribe with', async () => {
    const worker = loadServiceWorker()

    await expect(worker.dispatch('pushsubscriptionchange', {})).resolves.toBeUndefined()
    expect(worker.subscribeCalls).toEqual([])
  })
})

async function defaultResponse(): Promise<Response> {
  return new Response('unused')
}

function clickEvent(data: unknown) {
  return { notification: { data, close: () => undefined } }
}

describe('notificationclick', () => {
  it('focuses a window already showing the target', async () => {
    const worker = loadServiceWorker()
    const other = makeClient(`${ORIGIN}/board`)
    const match = makeClient(`${ORIGIN}/leads/42`)
    worker.clients.push(other, match)

    await worker.dispatch('notificationclick', clickEvent({ navigate: `${ORIGIN}/leads/42` }))

    expect(match.focused).toBe(true)
    expect(match.navigatedTo).toBeUndefined()
    expect(other.focused).toBe(false)
  })

  it('steers an already-open window rather than opening a second one', async () => {
    const worker = loadServiceWorker()
    const open = makeClient(`${ORIGIN}/board`)
    worker.clients.push(open)

    await worker.dispatch('notificationclick', clickEvent({ navigate: `${ORIGIN}/leads/42` }))

    expect(open.focused).toBe(true)
    expect(open.navigatedTo).toBe(`${ORIGIN}/leads/42`)
    expect(worker.openedWindows).toHaveLength(0)
  })

  it('opens a window when the app is not running', async () => {
    const worker = loadServiceWorker()
    await worker.dispatch('notificationclick', clickEvent({ navigate: '/leads/42' }))
    expect(worker.openedWindows).toEqual([`${ORIGIN}/leads/42`])
  })

  it('opens a window when an open one refuses to be steered', async () => {
    // A tab opened before this worker took over is not one it may navigate.
    const worker = loadServiceWorker()
    const uncontrolled = makeClient(`${ORIGIN}/board`)
    uncontrolled.navigate = () => Promise.reject(new TypeError('not controlled'))
    worker.clients.push(uncontrolled)

    await worker.dispatch('notificationclick', clickEvent({ navigate: `${ORIGIN}/leads/42` }))

    expect(worker.openedWindows).toEqual([`${ORIGIN}/leads/42`])
  })

  it.each([
    ['a cross-origin target', { navigate: 'https://elsewhere.example.com/steal' }],
    ['a target that is not a string', { navigate: 42 }],
    ['no target at all', undefined],
  ])('opens nothing for %s', async (_label, data) => {
    const worker = loadServiceWorker()
    await worker.dispatch('notificationclick', clickEvent(data))
    expect(worker.openedWindows).toHaveLength(0)
  })
})
