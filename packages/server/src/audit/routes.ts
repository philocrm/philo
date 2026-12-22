import { Hono } from 'hono'
import type { AuthEnv } from '../auth/middleware.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { listAudit } from './service.ts'

/** The audit log, read-only and admin-only (not a user route) — ADR-0039. */
export function createAuditRoutes(deps: { tenant: PhiloTenantContext }): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>()
  app.get('/', async (c) => {
    const before = Number(c.req.query('before'))
    const userId = Number(c.req.query('userId'))
    const entries = await listAudit(deps.tenant.db, {
      before: Number.isInteger(before) && before > 0 ? before : undefined,
      userId: Number.isInteger(userId) && userId > 0 ? userId : undefined,
    })
    return c.json({ entries })
  })
  return app
}
