/*
 * Keeping a screen current while it is open — ADR-0010. The server streams every
 * change it commits; a screen hears the ones it cares about and refetches.
 * Refetching rather than patching from the event keeps one source of truth for
 * each screen's shape: the request it already makes.
 */

import { useEffect, useRef } from 'react'
import { streamChanges, type ChangeEvent } from './api.ts'

const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 60_000

/** A stream open this long is taken as connected: `open` itself only says when one ends. */
export const STREAM_STEADY_MS = 1_000

/**
 * Holds a stream open until `signal` aborts. The server ends each stream every
 * few minutes so the next connect carries a fresh token; a dropped connection
 * backs off rather than hammering a server that is down.
 *
 * Nothing sent between two connections is sent again, and a laptop that slept
 * can have been away for hours, so `onReconnect` runs each time a later
 * connection settles: the moment to read afresh whatever the stream keeps current.
 */
export async function holdStream(
  open: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  onReconnect?: () => void,
): Promise<void> {
  let delay = RECONNECT_MIN_MS
  let first = true
  while (!signal.aborted) {
    const again = !first
    first = false
    const steady = setTimeout(() => {
      // A connection that worked and then dropped is not a server that is down.
      delay = RECONNECT_MIN_MS
      if (again && !signal.aborted) onReconnect?.()
    }, STREAM_STEADY_MS)
    try {
      await open(signal)
      delay = RECONNECT_MIN_MS
    } catch {
      delay = Math.min(delay * 2, RECONNECT_MAX_MS)
    } finally {
      clearTimeout(steady)
    }
    await wait(delay, signal)
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

/**
 * Changes arriving this close together are handed over as one batch: a stage
 * reorder or a burst of form submissions is one refetch, not several.
 */
export const LIVE_BATCH_MS = 250

/**
 * Calls `onChanges` with each batch of changes while mounted, scoped to one
 * funnel when `funnelId` is given, and `onMissed` when some may have gone by
 * unheard, which should refetch everything the screen shows. Both may change
 * every render; the stream is reopened only when the funnel does.
 */
export function useLiveChanges(
  onChanges: (events: ChangeEvent[]) => void,
  onMissed: () => void,
  funnelId?: number,
): void {
  const handler = useRef(onChanges)
  handler.current = onChanges
  const missed = useRef(onMissed)
  missed.current = onMissed

  useEffect(() => {
    const controller = new AbortController()
    let pending: ChangeEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = () => {
      timer = undefined
      const batch = pending
      pending = []
      if (!controller.signal.aborted) handler.current(batch)
    }
    void holdStream(
      (signal) =>
        streamChanges(
          (event) => {
            pending.push(event)
            timer ??= setTimeout(flush, LIVE_BATCH_MS)
          },
          signal,
          funnelId,
        ),
      controller.signal,
      () => missed.current(),
    )
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [funnelId])
}
