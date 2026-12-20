import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import { leadMessages } from '../src/db/schema.ts'
import { startReceiver, type InboundTenants, type RunningReceiver } from '../src/inbound/receiver.ts'
import { SingleTenantProvider, type PhiloTenantContext } from '../src/tenancy/single-tenant.ts'
import { cleanupTestApps, configureEmail, createTestApp, setupAdmin, type TestApp } from './support/app.ts'

let receiver: RunningReceiver | undefined

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await receiver?.close()
  receiver = undefined
  await cleanupTestApps()
  vi.restoreAllMocks()
})

/** Two businesses behind one receiver, each answering for its own reply domain. */
function twoTenants(a: PhiloTenantContext, b: PhiloTenantContext): InboundTenants {
  const all = [a, b]
  return {
    tenants: () => all,
    resolveByReplyDomain: async (domain) => {
      for (const ctx of all) if ((await new SingleTenantProvider(ctx).resolveByReplyDomain(domain)) !== undefined) return ctx
      return undefined
    },
  }
}

async function business(replyDomain: string, tenantId: string): Promise<{ testApp: TestApp; tenant: PhiloTenantContext }> {
  const testApp = await createTestApp()
  await setupAdmin(testApp)
  await configureEmail(testApp, { replyDomain })
  return { testApp, tenant: { ...testApp.tenant, tenantId } }
}

function mail(port: number, to: string | string[]) {
  const transport = createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true, logger: false })
  return transport.sendMail({ from: 'dana@example.com', to, subject: 'Hello', text: 'Is this the right place?' })
}

async function inbox(testApp: TestApp) {
  return await testApp.db.select().from(leadMessages).where(eq(leadMessages.direction, 'in'))
}

describe('inbound mail routed by reply domain (ADR-0029)', () => {
  it("files each message with the business whose reply domain it was sent to", async () => {
    const a = await business('reply.a.example.com', 'a')
    const b = await business('reply.b.example.com', 'b')
    receiver = await startReceiver({
      tenants: twoTenants(a.tenant, b.tenant),
      host: '127.0.0.1',
      port: 0,
      quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
      checkDmarc: async () => 'pass',
    })

    await mail(receiver.port, 'inbox@reply.a.example.com')
    await mail(receiver.port, 'inbox@reply.b.example.com')
    await mail(receiver.port, 'inbox@reply.b.example.com')

    expect(await inbox(a.testApp)).toHaveLength(1)
    expect(await inbox(b.testApp)).toHaveLength(2)
    expect((await inbox(a.testApp))[0]).toMatchObject({ status: 'unmatched', toAddr: 'inbox@reply.a.example.com' })
  })

  it('refuses a domain no business receives at', async () => {
    const a = await business('reply.a.example.com', 'a')
    const b = await business('reply.b.example.com', 'b')
    receiver = await startReceiver({
      tenants: twoTenants(a.tenant, b.tenant),
      host: '127.0.0.1',
      port: 0,
      quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
      checkDmarc: async () => 'pass',
    })
    await expect(mail(receiver.port, 'inbox@reply.c.example.com')).rejects.toMatchObject({ responseCode: 550 })
    expect(await inbox(a.testApp)).toHaveLength(0)
    expect(await inbox(b.testApp)).toHaveLength(0)
  })

  it("keeps one message to one business: another business's recipient is deferred", async () => {
    const a = await business('reply.a.example.com', 'a')
    const b = await business('reply.b.example.com', 'b')
    receiver = await startReceiver({
      tenants: twoTenants(a.tenant, b.tenant),
      host: '127.0.0.1',
      port: 0,
      quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
      checkDmarc: async () => 'pass',
    })
    const info = await mail(receiver.port, ['inbox@reply.a.example.com', 'inbox@reply.b.example.com'])
    expect(info.accepted).toEqual(['inbox@reply.a.example.com'])
    expect(info.rejected).toEqual(['inbox@reply.b.example.com'])
    expect(await inbox(a.testApp)).toHaveLength(1)
    expect(await inbox(b.testApp)).toHaveLength(0)

    // The next message on its own reaches the other business.
    await mail(receiver.port, 'inbox@reply.b.example.com')
    expect(await inbox(b.testApp)).toHaveLength(1)
  })
})

describe('the single-tenant provider, for inbound mail', () => {
  it('answers its tenant only for the reply domain set in Server settings', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const provider = new SingleTenantProvider(testApp.tenant)
    expect(await provider.resolveByReplyDomain('reply.example.com')).toBeUndefined()
    await configureEmail(testApp, { replyDomain: 'reply.example.com' })
    expect(await provider.resolveByReplyDomain('reply.example.com')).toBe(testApp.tenant)
    expect(await provider.resolveByReplyDomain('REPLY.example.com')).toBe(testApp.tenant)
    expect(await provider.resolveByReplyDomain('other.example.com')).toBeUndefined()
  })
})
