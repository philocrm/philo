import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * Who is listening to which chat, in this process — ADR-0038. Messages are
 * stored before they are published here; typing is a hint and never stored.
 */

export type ChatEvent =
  | { type: 'message'; message: { id: string; direction: 'in' | 'out'; body: string; at: string } }
  | { type: 'typing'; who: 'visitor' | 'staff' }
  | { type: 'attached' }
  | { type: 'closed' }

type Listener = (event: ChatEvent) => void
type AnyListener = (chat: string, event: ChatEvent) => void

export class ChatHub {
  readonly #listeners = new Map<string, Set<Listener>>()
  /** Visitors' own streams, for `watched`. */
  readonly #visitors = new Map<string, number>()
  readonly #everything = new Set<AnyListener>()

  /** Every chat's events, for the desk. Returns the unsubscribe. */
  listenAll(listener: AnyListener): () => void {
    this.#everything.add(listener)
    return () => {
      this.#everything.delete(listener)
    }
  }

  /** Returns the unsubscribe. */
  listen(chat: string, listener: Listener, visitor = false): () => void {
    if (visitor) this.#visitors.set(chat, (this.#visitors.get(chat) ?? 0) + 1)
    let set = this.#listeners.get(chat)
    if (set === undefined) {
      set = new Set()
      this.#listeners.set(chat, set)
    }
    set.add(listener)
    return () => {
      const current = this.#listeners.get(chat)
      current?.delete(listener)
      if (current?.size === 0) this.#listeners.delete(chat)
      if (visitor) {
        const left = (this.#visitors.get(chat) ?? 1) - 1
        if (left > 0) this.#visitors.set(chat, left)
        else this.#visitors.delete(chat)
      }
    }
  }

  publish(chat: string, event: ChatEvent): void {
    for (const listener of this.#listeners.get(chat) ?? []) {
      try {
        listener(event)
      } catch (error: unknown) {
        console.error('chat listener failed', error)
      }
    }
    for (const listener of this.#everything) {
      try {
        listener(chat, event)
      } catch (error: unknown) {
        console.error('chat listener failed', error)
      }
    }
  }

  /** Whether the visitor has the chat open, as far as this process knows. */
  watched(chat: string): boolean {
    return (this.#visitors.get(chat) ?? 0) > 0
  }
}

const hubs = new WeakMap<PhiloTenantContext, ChatHub>()

export function chatHub(ctx: PhiloTenantContext): ChatHub {
  let hub = hubs.get(ctx)
  if (hub === undefined) {
    hub = new ChatHub()
    hubs.set(ctx, hub)
  }
  return hub
}
