import { openConfiguredBlobStore } from '../blobs/open.ts'
import { SingleTenantProvider } from '../tenancy/single-tenant.ts'
import { eq } from 'drizzle-orm'
import { accessPolicyOf } from '../auth/access.ts'
import { normalizeEmail } from '../auth/credentials.ts'
import { loadConfig, tenantUrlsOf } from '../config.ts'
import { closeDatabase, openConfiguredDatabase } from '../db/index.ts'
import { users } from '../db/schema.ts'
import { linkUrl } from '../users/links.ts'
import { issueResetLink } from '../users/service.ts'

import type { CliIo } from './main.ts'

/**
 * `philo reset-link <email>` — ADR-0012. Prints a password reset link, for an
 * admin who is the only one and has lost their password. Whoever can run it
 * where the data directory is can already read the database, so it asks for
 * nothing else. Returns the exit code.
 */
export async function runResetLink(address: string, env: NodeJS.ProcessEnv, io: CliIo): Promise<number> {
  const config = loadConfig(env)
  if (config.externalIdp !== undefined) {
    io.err('Passwords are managed by the identity provider this instance signs in with; reset it there.')
    return 1
  }
  const email = normalizeEmail(address)
  if (email === undefined) {
    io.err(`Not an email address: ${address}`)
    return 2
  }
  const db = await openConfiguredDatabase(config)
  const tenant = (await SingleTenantProvider.open(db, openConfiguredBlobStore(config), {
    dataDir: config.dataDir,
    urls: tenantUrlsOf(config),
  })).resolve()
  try {
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    if (row === undefined) {
      io.err(`No account has the address ${email}.`)
      return 1
    }
    const mode = { policy: accessPolicyOf(undefined), builtIn: true }
    const result = await issueResetLink(tenant, mode, row.id, null)
    if (!result.ok) {
      io.err(result.error === 'account_disabled' ? `${email} is deactivated; an admin can reactivate it.` : result.error)
      return 1
    }
    io.out(linkUrl(tenant.urls.publicBaseUrl, result.value.token))
    io.err(`Valid until ${result.value.expiresAt.toISOString()}, once.`)
    return 0
  } finally {
    await closeDatabase(db)
  }
}
