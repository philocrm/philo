/*
 * Open event streams — ADR-0042. Each holds a socket for as long as an agent
 * watches, so they are counted, as the API counts its own (sse.ts there).
 */

export const MAX_EVENT_STREAMS_PER_USER = 16
export const MAX_EVENT_STREAMS_PER_PROCESS = 64

/** Shared by every app in the process, as the sockets are: a host serving many businesses has one supply. */
let openInProcess = 0

export class EventStreams {
  readonly #perUser = new Map<number, number>()

  /** Takes a place for `userId`, or answers undefined at either limit. The release is safe to call twice. */
  acquire(userId: number): (() => void) | undefined {
    const held = this.#perUser.get(userId) ?? 0
    if (held >= MAX_EVENT_STREAMS_PER_USER || openInProcess >= MAX_EVENT_STREAMS_PER_PROCESS) return undefined
    this.#perUser.set(userId, held + 1)
    openInProcess += 1
    let released = false
    return () => {
      if (released) return
      released = true
      openInProcess -= 1
      const left = (this.#perUser.get(userId) ?? 1) - 1
      if (left > 0) this.#perUser.set(userId, left)
      else this.#perUser.delete(userId)
    }
  }
}

/**
 * The response `open` gives, closed when `ended` aborts, with `release` called
 * once it is over however that comes about.
 */
export async function streamed(open: () => Promise<Response>, ended: AbortSignal, release: () => void): Promise<Response> {
  let response: Response
  try {
    response = await open()
  } catch (error) {
    release()
    throw error
  }
  // A refused subscription is an answer like any other.
  if (response.body === null || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const end = () => {
        release()
        reader.cancel().catch(() => {})
        try {
          controller.close()
        } catch {
          // The client left first.
        }
      }
      if (ended.aborted) end()
      else ended.addEventListener('abort', end, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (ended.aborted) return
        if (!done) return controller.enqueue(value)
        release()
        controller.close()
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  const headers = new Headers(response.headers)
  // nginx buffers proxied responses by default, which would hold every event.
  headers.set('X-Accel-Buffering', 'no')
  return new Response(body, { status: response.status, headers })
}
