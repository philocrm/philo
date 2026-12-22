import type { PhiloTenantContext } from './single-tenant.ts'

/**
 * Whose work a background job does: every tenant the provider serves —
 * ADR-0029. A self-hosted instance has one.
 */
export interface Tenants {
  tenants(): Iterable<PhiloTenantContext>
}

/** One tenant, for a caller holding only its context: a test, or the CLI. */
export function onlyTenant(ctx: PhiloTenantContext): Tenants {
  return { tenants: () => [ctx] }
}

/**
 * Runs `pass` for each tenant in turn, one at a time. A tenant's failure is
 * logged under `label` and the rest still run, so one broken tenant cannot
 * starve the others.
 */
/** When each recurring job last finished a pass, and how its last pass went — ADR-0039. */
export interface JobHeartbeat {
  label: string
  at: Date
  /** Tenants the last pass failed for. */
  failed: number
}

const heartbeats = new Map<string, JobHeartbeat>()

/** The recurring jobs' last passes, for the server status page. */
export function jobHeartbeats(): JobHeartbeat[] {
  return [...heartbeats.values()].toSorted((a, b) => a.label.localeCompare(b.label))
}

export async function forEachTenant(
  tenants: Tenants,
  label: string,
  pass: (ctx: PhiloTenantContext) => Promise<unknown>,
): Promise<void> {
  let failed = 0
  for (const ctx of tenants.tenants()) {
    try {
      await pass(ctx)
    } catch (error: unknown) {
      failed += 1
      console.error(`${label}: failed for tenant ${ctx.tenantId}`, error)
    }
  }
  heartbeats.set(label, { label, at: new Date(), failed })
}

/**
 * A recurring job: one timer per process, run at boot and every `intervalMs`,
 * walking every tenant on each tick — ADR-0029. `unref`'d, so it never holds
 * the process open, and a slow tick is never overlapped by the next one.
 * Returns the stop.
 */
export function startTenantJob(
  tenants: Tenants,
  label: string,
  pass: (ctx: PhiloTenantContext) => Promise<unknown>,
  intervalMs: number,
): () => void {
  let running = false
  const run = () => {
    if (running) return
    running = true
    void forEachTenant(tenants, label, pass).finally(() => {
      running = false
    })
  }
  const first = setTimeout(run, 0)
  first.unref()
  const timer = setInterval(run, intervalMs)
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
