import type { ChannelInbound } from '@philo/contracts'
import type { AttachmentQuota } from '../leads/attachments.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { fileChannelInbound } from './inbound.ts'
import { channelsOf } from './registry.ts'
import { readTelegramSettings, telegramDriver } from './telegram.ts'

/*
 * Starting a business's chat drivers from its own settings — ADR-0034. Called
 * when the business starts and again when an admin changes a channel's
 * settings; the registry then holds the driver the send queue uses.
 */

export interface ChannelStartOptions {
  quota: AttachmentQuota
  fetch?: typeof fetch | undefined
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

export async function startChannels(ctx: PhiloTenantContext, options: ChannelStartOptions): Promise<void> {
  try {
    await startTelegram(ctx, options)
  } catch (error: unknown) {
    console.error('channels: could not start Telegram', error)
  }
}
