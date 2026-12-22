/*
 * Chat alerts — ADR-0038, 17.2. A new website chat, or one that was closed and
 * goes on, tells everyone, in the app and by push. A visitor's later words in
 * an anonymous chat that someone has
 * claimed tell that person by push. A chat joined to a lead uses the lead's
 * reply alerts like any other channel.
 */

import { users } from '../db/schema.ts'
import { claimOf } from '../desk/service.ts'
import { sendPushToUsers, type PushDeps } from '../push/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

const pushes = new WeakMap<PhiloTenantContext, PushDeps>()

/** The push setup chat alerts use, if this business has one. */
export function chatPushDeps(ctx: PhiloTenantContext): PushDeps | undefined {
  return pushes.get(ctx)
}

/** Push alerts for this business's chats. Without it, chats still alert in the app. */
export function startChatAlerts(deps: { tenant: PhiloTenantContext; push?: PushDeps | undefined }): () => void {
  if (deps.push !== undefined) pushes.set(deps.tenant, deps.push)
  return () => {
    pushes.delete(deps.tenant)
  }
}

function excerpt(text: string): string {
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

function deskLink(ctx: PhiloTenantContext, chatId: number): string {
  return `${ctx.urls.appUrl.replace(/\/+$/, '')}/desk?chat=${chatId}`
}

/** Called once the visitor's words are stored; `news` when nobody is looking after this chat yet. Never throws. */
export async function alertVisitorMessage(
  ctx: PhiloTenantContext,
  chatId: number,
  text: string,
  news: boolean,
): Promise<void> {
  try {
    const notification = {
      title: news ? 'New chat on your website' : 'New message in a website chat',
      body: excerpt(text),
      navigate: deskLink(ctx, chatId),
      tag: `philo-chat-${chatId}`,
    }
    const push = pushes.get(ctx)
    if (news) {
      ctx.live.publish(notification)
      if (push === undefined) return
      const everyone = await ctx.db.select({ id: users.id }).from(users)
      await sendPushToUsers(push, new Set(everyone.map((row) => row.id)), notification, `chat ${chatId}`)
      return
    }
    const claim = await claimOf(ctx.db, { kind: 'chat', id: chatId })
    if (claim === null || push === undefined) return
    await sendPushToUsers(push, new Set([claim.userId]), notification, `chat ${chatId}`)
  } catch (error: unknown) {
    console.error(`chat ${chatId}: alert failed`, error)
  }
}
