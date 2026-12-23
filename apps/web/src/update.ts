/*
 * Noticing that the server now serves a different build of this app. An open tab
 * or an installed app keeps running the code it loaded, for days if nobody
 * closes it, against a server that has moved on.
 *
 * What is compared is the web app's own build, not the server's version: a
 * release that changed nothing here needs no reload, and a build deployed
 * without a version bump does.
 */

import { useEffect, useState } from 'react'

/** Emitted beside index.html by vite.config.ts, naming the build being served. */
export const BUILD_FILE = '/build.json'

/** A tab nobody leaves still finds out; coming back to one asks straight away. */
export const UPDATE_POLL_MS = 5 * 60_000

/** An object, so a test can stand in for the reload jsdom cannot do. */
export const thisPage = {
  reload: () => window.location.reload(),
}

/** The build this page was loaded from. None in dev, where Vite's HMR does this job. */
function runningBuild(): string | undefined {
  const build = document.querySelector<HTMLMetaElement>('meta[name="philo-build"]')?.content
  return build === '' ? undefined : build
}

/** The build a load would get now, or undefined when that cannot be told. */
async function servedBuild(signal: AbortSignal): Promise<string | undefined> {
  try {
    const res = await fetch(BUILD_FILE, { cache: 'no-store', signal })
    if (!res.ok) return undefined
    const body = (await res.json()) as { build?: unknown } | null
    return typeof body?.build === 'string' && body.build !== '' ? body.build : undefined
  } catch {
    // Offline, mid-restart, or a proxy's sign-in page: not news of an update.
    return undefined
  }
}

/**
 * True while the server is serving another build than the one running. A
 * check that could not be made leaves the last answer standing.
 */
export function useUpdateReady(): boolean {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const running = runningBuild()
    if (running === undefined) return
    let controller = new AbortController()
    const check = () => {
      if (document.visibilityState !== 'visible') return
      controller.abort()
      const current = new AbortController()
      controller = current
      void servedBuild(current.signal).then((served) => {
        if (served !== undefined && !current.signal.aborted) setReady(served !== running)
      })
    }
    check()
    const timer = window.setInterval(check, UPDATE_POLL_MS)
    document.addEventListener('visibilitychange', check)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])
  return ready
}
