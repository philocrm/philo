import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * Who has the desk open, and who is typing where — ADR-0038. Hints held in
 * this process and never stored; a deployment with several processes sees
 * only its own share.
 */

export interface DeskPerson {
  userId: number
  name: string
}

export type DeskEvent =
  | { type: 'presence'; people: DeskPerson[] }
  /** Something in this conversation changed: read the desk again. */
  | { type: 'changed'; key: string }
  | { type: 'typing'; key: string; userId: number; name: string }
  | { type: 'claim'; key: string }

type Listener = (event: DeskEvent) => void

export class DeskHub {
  readonly #listeners = new Set<Listener>()
  readonly #here = new Map<number, { name: string; count: number }>()

  people(): DeskPerson[] {
    return [...this.#here]
      .map(([userId, { name }]) => ({ userId, name }))
      .toSorted((a, b) => a.name.localeCompare(b.name))
  }

  /** A person opens the desk. Returns the unsubscribe, which also marks them gone. */
  join(person: DeskPerson, listener: Listener): () => void {
    this.#listeners.add(listener)
    const here = this.#here.get(person.userId)
    this.#here.set(person.userId, { name: person.name, count: (here?.count ?? 0) + 1 })
    this.publish({ type: 'presence', people: this.people() })
    return () => {
      this.#listeners.delete(listener)
      const now = this.#here.get(person.userId)
      if (now !== undefined && now.count > 1) this.#here.set(person.userId, { ...now, count: now.count - 1 })
      else this.#here.delete(person.userId)
      this.publish({ type: 'presence', people: this.people() })
    }
  }

  publish(event: DeskEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch (error: unknown) {
        console.error('desk listener failed', error)
      }
    }
  }
}

const hubs = new WeakMap<PhiloTenantContext, DeskHub>()

export function deskHub(ctx: PhiloTenantContext): DeskHub {
  let hub = hubs.get(ctx)
  if (hub === undefined) {
    hub = new DeskHub()
    hubs.set(ctx, hub)
  }
  return hub
}
