import { eq } from 'drizzle-orm'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/credentials.ts'
import { removeSecondFactor } from '../auth/second-factor.ts'
import { openConfiguredBlobStore } from '../blobs/open.ts'
import { loadConfig, tenantUrlsOf } from '../config.ts'
import { closeDatabase, openConfiguredDatabase } from '../db/index.ts'
import { users } from '../db/schema.ts'
import { SingleTenantProvider } from '../tenancy/single-tenant.ts'
import type { CliIo } from './main.ts'

/**
 * `philo reset-two-step <email>` — ADR-0039. Turns off an account's two-step
 * sign-in, for the only admin who has lost both phone and recovery codes. As
 * with `philo reset-link`, whoever can run it can already read the database.
 * Recorded in the audit log. Returns the exit code.
 */
export async function runResetTwoStep(address: string, env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const config = loadConfig(env)
  if (config.externalIdp !== undefined) {
    io.err('Sign-in is handled by the identity provider this instance uses; reset it there.')
    return 1
  }
  const email = normalizeEmail(address)
  if (email === undefined) {
    io.err(`Not an email address: ${address}`)
    return 2
  }
  const db = await openConfiguredDatabase(config)
  const tenant = (
    await SingleTenantProvider.open(db, openConfiguredBlobStore(config), {
      dataDir: config.dataDir,
      urls: tenantUrlsOf(config),
    })
  ).resolve()
  try {
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    if (row === undefined) {
      io.err(`No account has the address ${email}.`)
      return 1
    }
    if (!(await removeSecondFactor(tenant, row.id))) {
      io.err(`${email} has no two-step sign-in to turn off.`)
      return 1
    }
    await recordAudit(db, {
      userName: 'command line',
      actor: 'cli',
      action: 'philo reset-two-step',
      target: `users ${row.id}`,
    })
    io.out(`Two-step sign-in is off for ${email}. They can sign in with their password and set it up again.`)
    return 0
  } finally {
    await closeDatabase(db)
  }
}
