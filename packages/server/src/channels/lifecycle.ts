import type { ChannelInbound } from '@philo/contracts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { fileChannelInbound } from './inbound.ts'
import { channelsOf } from './registry.ts'
import { readTelegramSettings, telegramDriver } from './telegram.ts'
import { gatewayDriver, readGatewaySettings } from './webhook.ts'
import type { DeliveryTuning } from '../webhooks/deliver.ts'

/*
 * Starting a business's chat drivers from its own settings — ADR-0034. Called
 * when the business starts and again when an admin changes a channel's
 * settings; the registry then holds the driver the send queue uses.
 */

export interface ChannelStartOptions {
  quota: AttachmentQuota
  fetch?: typeof fetch | undefined
  /** How the gateway channel reaches its URL — tests substitute a resolver. */
  gateway?: DeliveryTuning | undefined
}

export async function startTelegram(ctx: PhiloTenantContext, options: ChannelStartOptions): Promise<boolean> {
  const registry = channelsOf(ctx)
  await registry.get('telegram')?.stop?.()
  registry.delete('telegram')
  const config = await readTelegramSettings(ctx.db)
  if (config.botToken === '') return false
  const driver = telegramDriver(config.botToken, { fetch: options.fetch })
  registry.set('telegram', driver)
  await driver.start?.({
    receive: async (inbound: ChannelInbound) => {
      await fileChannelInbound(ctx, 'telegram', inbound, options.quota)
    },
  })
  return true
}

/** The webhook gateway — ADR-0034, 13.3. Send-only here: inbound arrives on its own route. */
export async function startGateway(ctx: PhiloTenantContext, options: ChannelStartOptions): Promise<boolean> {
  const registry = channelsOf(ctx)
  registry.delete('webhook')
  const config = await readGatewaySettings(ctx.db)
  if (config.url === '' || config.secret === '') return false
  registry.set('webhook', gatewayDriver(config, options.gateway))
  return true
}

export async function startChannels(ctx: PhiloTenantContext, options: ChannelStartOptions): Promise<void> {
  try {
    await startTelegram(ctx, options)
  } catch (error: unknown) {
    console.error('channels: could not start Telegram', error)
  }
  try {
    await startGateway(ctx, options)
  } catch (error: unknown) {
    console.error('channels: could not start the gateway', error)
  }
}
