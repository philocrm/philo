import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppShell } from '../src/AppShell.tsx'
import { BUILD_FILE, thisPage, UPDATE_POLL_MS } from '../src/update.ts'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

/** What /build.json answers with; a test changes it to deploy. */
let served: () => Response | Promise<Response>
let checks = 0
let visibility: DocumentVisibilityState = 'visible'

const build = (name: string) => () => Response.json({ build: name })

function loadedFrom(name: string): void {
  const meta = document.createElement('meta')
  meta.name = 'philo-build'
  meta.content = name
  document.head.append(meta)
}

function show(): void {
  render(<AppShell user={TEST_USER} onSignOut={vi.fn()} onSessionExpired={vi.fn()} />)
}

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const reloadButton = () => screen.queryByRole('button', { name: 'Reload' })

async function setVisibility(state: DocumentVisibilityState) {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  checks = 0
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  installFakeApi()
  const api = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== BUILD_FILE) return api(input, init)
    checks += 1
    return Promise.resolve().then(served)
  })
})

afterEach(() => {
  document.querySelector('meta[name="philo-build"]')?.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the update banner', () => {
  it('appears once the server serves another build, and reloads only when pressed', async () => {
    const reload = vi.spyOn(thisPage, 'reload').mockImplementation(() => undefined)
    loadedFrom('aaa')
    served = build('aaa')
    show()
    await settle()
    expect(checks).toBe(1)
    expect(reloadButton()).toBeNull()

    served = build('bbb')
    await settle(UPDATE_POLL_MS)
    expect(screen.getByText(/Philo has been updated/)).toBeDefined()
    expect(reload).not.toHaveBeenCalled()

    fireEvent.click(reloadButton()!)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('asks on coming back to the tab, and not while it is hidden', async () => {
    loadedFrom('aaa')
    served = build('aaa')
    show()
    await settle()

    await setVisibility('hidden')
    served = build('bbb')
    await settle(3 * UPDATE_POLL_MS)
    expect(checks).toBe(1)

    await setVisibility('visible')
    expect(checks).toBe(2)
    expect(reloadButton()).not.toBeNull()
  })

  it.each([
    ['the server is down', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the file is missing', () => new Response('Not Found', { status: 404 })],
    ['a proxy answers with a page', () => new Response('<!doctype html>')],
    ['the answer names no build', () => Response.json(null)],
  ])('says nothing when %s, and keeps what it already knew', async (_why, broken) => {
    loadedFrom('aaa')
    served = broken
    show()
    await settle()
    expect(reloadButton()).toBeNull()

    served = build('bbb')
    await settle(UPDATE_POLL_MS)
    expect(reloadButton()).not.toBeNull()

    served = broken
    await settle(UPDATE_POLL_MS)
    expect(reloadButton()).not.toBeNull()
  })

  it('never asks in dev, where the page names no build', async () => {
    served = build('bbb')
    show()
    await settle(UPDATE_POLL_MS)
    expect(checks).toBe(0)
    expect(reloadButton()).toBeNull()
  })
})
