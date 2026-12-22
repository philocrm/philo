import { VERSION } from './version.ts'

/*
 * Whether a newer release exists — ADR-0039, roadmap 18.2. One request a day
 * to GitHub's public releases API, carrying nothing about this instance but
 * its address. Off with `PHILO_UPDATE_CHECK=off`.
 */

export const RELEASES_URL = 'https://api.github.com/repos/philocrm/philo/releases/latest'
const EVERY_MS = 24 * 60 * 60 * 1000
const TIMEOUT_MS = 10_000

export interface UpdateStatus {
  /** The newest published release, like `0.13.0`, or null when unknown. */
  latest: string | null
  available: boolean
  checkedAt: string | null
}

let status: UpdateStatus = { latest: null, available: false, checkedAt: null }

export function updateStatus(): UpdateStatus {
  return status
}

function versionParts(version: string): number[] {
  return version.replace(/^v/, '').split('-')[0]!.split('.').map(Number)
}

/** `a` is newer than `b`, comparing dotted numbers; anything else is not newer. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [versionParts(a), versionParts(b)]
  if ([...x, ...y].some((part) => !Number.isInteger(part))) return false
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const [p, q] = [x[index] ?? 0, y[index] ?? 0]
    if (p !== q) return p > q
  }
  return false
}

export async function checkForUpdate(fetcher: typeof fetch = fetch, now: Date = new Date()): Promise<UpdateStatus> {
  try {
    const res = await fetcher(RELEASES_URL, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'philo-update-check' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) {
      await res.body?.cancel()
      return status
    }
    const body = (await res.json()) as { tag_name?: unknown }
    if (typeof body.tag_name !== 'string' || body.tag_name.length > 40) return status
    const latest = body.tag_name.replace(/^v/, '')
    status = { latest, available: isNewer(latest, VERSION), checkedAt: now.toISOString() }
  } catch {
    // Offline or blocked: the page says when it last knew.
  }
  return status
}

/** Checks now and daily. Returns the stop. */
export function startUpdateCheck(fetcher: typeof fetch = fetch): () => void {
  void checkForUpdate(fetcher)
  const timer = setInterval(() => void checkForUpdate(fetcher), EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}
