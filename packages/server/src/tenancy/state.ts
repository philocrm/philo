import type { PhiloTenantContext } from './single-tenant.ts'

/**
 * In-memory state one tenant's work shares, made on first use — ADR-0027.
 * Ids are only unique within a tenant, so state keyed by one can never live at
 * module level. It goes when the tenant's context does.
 */
export function perTenantState<T>(create: () => T): (ctx: PhiloTenantContext) => T {
  const states = new WeakMap<PhiloTenantContext, T>()
  return (ctx) => {
    let state = states.get(ctx)
    if (state === undefined) {
      state = create()
      states.set(ctx, state)
    }
    return state
  }
}
