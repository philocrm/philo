import type { ChannelDriver } from '@philo/contracts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { chatHub } from './hub.ts'

/**
 * The `webchat` channel — ADR-0038. Messages to a chat are stored by the send
 * queue like any channel's; the driver hands each to whoever has the chat
 * open, and a visitor who is away sees it in the history next time.
 */
export function webChatDriver(ctx: PhiloTenantContext): ChannelDriver {
  return {
    id: 'webchat',
    capabilities: {
      subject: false,
      html: false,
      attachments: false,
      firstContact: 'lead_first',
      replyWindowHours: null,
      templates: false,
    },
    async send(message) {
      chatHub(ctx).publish(message.to, {
        type: 'message',
        message: { id: `m${message.messageId}`, direction: 'out', body: message.text, at: new Date().toISOString() },
      })
      return { ok: true, externalId: null }
    },
  }
}
