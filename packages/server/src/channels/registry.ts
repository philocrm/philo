import type { ChannelDriver } from '@philo/contracts'
import { perTenantState } from '../tenancy/state.ts'

/*
 * Each business's chat drivers — ADR-0034. Drivers built from a business's
 * own settings (a Telegram bot token) are registered here when the business
 * starts; the send queue and the API read the same map.
 */

export const channelsOf = perTenantState(() => new Map<string, ChannelDriver>())
