import { and, desc, eq, lt } from 'drizzle-orm'
import type { MiddlewareHandler } from 'hono'
import type { AuthEnv } from '../auth/middleware.ts'
import { auditEvents } from '../db/schema.ts'
import type { Db } from '../db/index.ts'
import { startTenantJob, type Tenants } from '../tenancy/jobs.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/*
 * The audit log — ADR-0039, roadmap 18.4. Every successful change an admin
 * route makes, plus a person's own API keys and lead exports, is recorded
 * with who, when, the route and the names of the fields sent. Values are
 * never kept: a setting's new value can be a secret, and lead details stay on
 * the lead. Read-only; rows older than a year are removed.
 */

export const AUDIT_RETENTION_DAYS = 365
const MAX_FIELDS = 50
const PAGE = 100

/** Routes any user may call that still belong in the log. */
const AUDITED_USER_ROUTES: readonly [string, RegExp][] = [
  ['POST', /^\/api-keys$/],
  ['DELETE', /^\/api-keys\/[^/]+$/],
  ['GET', /^\/leads\/export$/],
  ['POST', /^\/account\/password$/],
  ['POST', /^\/account\/second-factor\/(totp\/confirm|recovery-codes|remove)$/],
  ['POST', /^\/account\/passkeys$/],
  ['DELETE', /^\/account\/passkeys\/[^/]+$/],
]

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface AuditEntry {
  id: number
  at: string
  userId: number | null
  userName: string
  actor: string
  action: string
  target: string | null
  fields: string[]
}

/** `/stages/4/sequence` reads as `/stages/:id/sequence`, on `stages 4`. */
export function describeRoute(path: string): { route: string; target: string | null } {
  const parts = path.split('/').filter((part) => part !== '')
  let target: string | null = null
  const route = parts.map((part, index) => {
    if (/^\d+$/.test(part)) {
      target = `${parts[index - 1] ?? 'record'} ${part}`
      return ':id'
    }
    // Long opaque values (keys, tokens) never land in the log.
    return part.length > 40 ? ':key' : part
  })
  return { route: `/${route.join('/')}`, target }
}

/** Top-level field names of a JSON body, sorted; nothing else from it. */
function fieldNames(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return []
  return Object.keys(body)
    .filter((key) => /^[A-Za-z0-9_.-]{1,60}$/.test(key))
    .toSorted()
    .slice(0, MAX_FIELDS)
}

/**
 * Records what passes through: put after the auth and role guards, so the
 * principal is known. `apiPrefix` is stripped from the route it records, and
 * `isUserRoute` tells admin routes from the rest.
 */
export function auditMiddleware(
  ctx: PhiloTenantContext,
  apiPrefix: string,
  isUserRoute: (method: string, path: string) => boolean,
): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const { method } = c.req
    const path = c.req.path.slice(apiPrefix.length)
    const audited =
      (WRITES.has(method) && !isUserRoute(method, c.req.path)) ||
      AUDITED_USER_ROUTES.some(([routeMethod, pattern]) => routeMethod === method && pattern.test(path))
    if (!audited) return next()
    let fields: string[] = []
    if ((c.req.header('content-type') ?? '').includes('application/json')) {
      fields = fieldNames(
        await c.req.raw
          .clone()
          .json()
          .catch(() => undefined),
      )
    }
    await next()
    const principal = c.get('principal')
    if (principal === undefined || c.res.status < 200 || c.res.status >= 300) return
    const { route, target } = describeRoute(path)
    try {
      await ctx.db.insert(auditEvents).values({
        userId: principal.user.id,
        userName: principal.user.name ?? principal.user.email,
        actor: principal.actor,
        action: `${method} ${route}`,
        target,
        fields: JSON.stringify(fields),
      })
    } catch (error: unknown) {
      // The change is made; a lost log line must not turn it into an error.
      console.error('audit: could not record', `${method} ${route}`, error)
    }
  }
}

/** Something done outside a request, such as from the command line. */
export async function recordAudit(
  db: Db,
  entry: { userName: string; actor: string; action: string; target?: string | null; fields?: string[] },
): Promise<void> {
  await db.insert(auditEvents).values({
    userId: null,
    userName: entry.userName,
    actor: entry.actor,
    action: entry.action,
    target: entry.target ?? null,
    fields: JSON.stringify(entry.fields ?? []),
  })
}

/** Newest first, a page at a time: `before` is the last id of the page before. */
export async function listAudit(
  db: Db,
  options: { before?: number | undefined; userId?: number | undefined } = {},
): Promise<AuditEntry[]> {
  const conditions = []
  if (options.before !== undefined) conditions.push(lt(auditEvents.id, options.before))
  if (options.userId !== undefined) conditions.push(eq(auditEvents.userId, options.userId))
  const rows = await db
    .select()
    .from(auditEvents)
    .where(conditions.length === 0 ? undefined : and(...conditions))
    .orderBy(desc(auditEvents.id))
    .limit(PAGE)
  return rows.map((row) => {
    let fields: string[] = []
    try {
      const parsed: unknown = JSON.parse(row.fields)
      if (Array.isArray(parsed)) fields = parsed.filter((one): one is string => typeof one === 'string')
    } catch {
      fields = []
    }
    return {
      id: row.id,
      at: row.createdAt.toISOString(),
      userId: row.userId,
      userName: row.userName,
      actor: row.actor,
      action: row.action,
      target: row.target,
      fields,
    }
  })
}

export async function pruneAudit(ctx: PhiloTenantContext, now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  await ctx.db.delete(auditEvents).where(lt(auditEvents.createdAt, cutoff))
}

export function startAuditUpkeep(tenants: Tenants): () => void {
  return startTenantJob(tenants, 'audit log: prune', (ctx) => pruneAudit(ctx), 24 * 60 * 60 * 1000)
}
