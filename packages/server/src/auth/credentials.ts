import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { transaction, type Executor } from '../db/transaction.ts'
import { users } from '../db/schema.ts'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, hashPassword, verifyPassword } from './password.ts'
import { ACCOUNT_COLUMNS, ROLES_ON_ACCOUNTS, sessionUserOf } from './access.ts'
import type { SessionUser } from './session.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

/** RFC 5321's practical ceiling; also stops a giant string reaching the database. */
const MAX_EMAIL_LENGTH = 254

/**
 * Deliberately loose. The only real validation for an email address is sending to
 * it, and this MVP's guardrail is minimal PII rather than deliverability — so
 * this rejects the shapes that are certainly mistakes and nothing more.
 */
export function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  // Lowercased on the way in because SQLite's unique index is case-sensitive:
  // without this, Admin@example.com and admin@example.com are two accounts.
  const email = raw.trim().toLowerCase()
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return undefined
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return undefined
  return email
}

export function validatePassword(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length < MIN_PASSWORD_LENGTH || raw.length > MAX_PASSWORD_LENGTH) return undefined
  return raw
}

/**
 * The account behind an email and password, or undefined.
 *
 * The one place a password is checked — the authorize dialog — kept apart
 * from it so the check gets the same constant-time behaviour rather than
 * one of them growing a subtly cheaper version.
 *
 * Callers hold a `ConcurrencyGate` slot around this: argon2id is deliberately
 * expensive in memory, and both callers are reachable without credentials.
 */
export async function verifyCredentials(
  db: Executor,
  email: string,
  password: string,
): Promise<SessionUser | undefined> {
  const [found] = await db
    .select({ ...ACCOUNT_COLUMNS, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)

  // Verify even when there is no such account, against a hash that cannot
  // match, so a missing account and a wrong password take the same time.
  const ok = await verifyPassword(found?.passwordHash ?? (await unmatchableHash()), password)
  if (found === undefined || !ok) return undefined
  // A deactivated or no-access account is refused like a wrong password, so
  // the dialog says nothing about which accounts exist.
  // The built-in dialog only runs when roles live on the account.
  return sessionUserOf(found, ROLES_ON_ACCOUNTS)
}

let unmatchable: Promise<string> | undefined

/**
 * A real argon2id hash of a random value nobody can supply, so a login for an
 * address with no account spends the same work as one with a wrong password.
 * Computed once, on first use rather than at module load, and never checked in.
 */
function unmatchableHash(): Promise<string> {
  unmatchable ??= hashPassword(`no-such-account:${randomUUID()}`).catch((error: unknown) => {
    // Caching a rejection would break every later login, not just this one.
    unmatchable = undefined
    throw error
  })
  return unmatchable
}

export async function hasAnyUser(db: Executor): Promise<boolean> {
  return (await db.select({ id: users.id }).from(users).limit(1)).length > 0
}

/**
 * First-boot setup: the instance's first account, created only while there is
 * none, and an admin — ADR-0012. Hash before calling, so the transaction is not held open across the whole hash.
 *
 * The existence check and the insert share a transaction, so two racing setups
 * cannot both find an empty table and both create an account.
 *
 * Unauthenticated by design, per DESIGN.md (Auth and access) — whoever reaches
 * a fresh instance first becomes its operator, including a scanner that finds
 * it before the operator does. Accepted rather than overlooked: the window
 * closes at the first success and exists only while the instance holds no
 * data, so the worst case is deleting an empty database and starting over.
 */
export async function createFirstUser(
  ctx: PhiloTenantContext,
  account: { email: string; passwordHash: string; name: string | null },
): Promise<SessionUser | undefined> {
  return transaction(ctx, async (tx) => {
    if ((await tx.select({ id: users.id }).from(users).limit(1)).length > 0) return undefined
    const [user] = await tx
      .insert(users)
      .values({ ...account, role: 'admin', roleConfirmedAt: new Date() })
      .returning(ACCOUNT_COLUMNS)
    return sessionUserOf(user, ROLES_ON_ACCOUNTS)
  })
}
