import { afterEach, describe, expect, it, vi } from 'vitest'
import { forEachTenant, onlyTenant, startTenantJob, type Tenants } from '../src/tenancy/jobs.ts'
import type { PhiloTenantContext } from '../src/tenancy/single-tenant.ts'

// The jobs only read the tenant id; the rest of the context is never touched here.
function tenant(tenantId: string): PhiloTenantContext {
  return { tenantId } as PhiloTenantContext
}

const two: Tenants = { tenants: () => [tenant('a'), tenant('b')] }

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('background jobs per tenant (ADR-0029)', () => {
  it('runs the pass for every tenant, one at a time, in order', async () => {
    const log: string[] = []
    await forEachTenant(two, 'test', async (ctx) => {
      log.push(`start ${ctx.tenantId}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
      log.push(`end ${ctx.tenantId}`)
    })
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b'])
  })

  it("still runs the other tenants when one tenant's pass fails, and logs it", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ran: string[] = []
    await forEachTenant(two, 'test job', async (ctx) => {
      if (ctx.tenantId === 'a') throw new Error('broken tenant')
      ran.push(ctx.tenantId)
    })
    expect(ran).toEqual(['b'])
    expect(errors).toHaveBeenCalledWith('test job: failed for tenant a', expect.any(Error))
  })

  it('walks every tenant at boot and on each tick, and stops', async () => {
    vi.useFakeTimers()
    const ran: string[] = []
    const stop = startTenantJob(two, 'test', async (ctx) => ran.push(ctx.tenantId), 1000)
    await vi.advanceTimersByTimeAsync(0)
    expect(ran).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(ran).toEqual(['a', 'b', 'a', 'b'])
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ran).toHaveLength(4)
  })

  it('never starts a tick while the last one is still running', async () => {
    vi.useFakeTimers()
    const gate: { release?: () => void } = {}
    let started = 0
    const stop = startTenantJob(
      onlyTenant(tenant('a')),
      'test',
      async () => {
        started += 1
        await new Promise<void>((resolve) => (gate.release = resolve))
      },
      100,
    )
    await vi.advanceTimersByTimeAsync(350)
    expect(started).toBe(1)
    gate.release?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(started).toBe(2)
    stop()
    gate.release?.()
  })
})
