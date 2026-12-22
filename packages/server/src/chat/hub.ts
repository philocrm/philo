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

export class ChatHub {
  readonly #listeners = new Map<string, Set<Listener>>()

  /** Returns the unsubscribe. */
  listen(chat: string, listener: Listener): () => void {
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
  }

  /** Whether anyone has the chat open in this process. */
  watched(chat: string): boolean {
    return (this.#listeners.get(chat)?.size ?? 0) > 0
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
