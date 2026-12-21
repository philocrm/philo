import type { ChannelDriver } from '@philo/contracts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * Each business's chat drivers — ADR-0034. Drivers built from a business's
 * own settings (a Telegram bot token) are registered here when the business
 * starts; the send queue and the API read the same map.
 */

const registries = new WeakMap<PhiloTenantContext, Map<string, ChannelDriver>>()

export function channelsOf(ctx: PhiloTenantContext): Map<string, ChannelDriver> {
  let map = registries.get(ctx)
  if (map === undefined) {
    map = new Map()
    registries.set(ctx, map)
  }
  return map
}
