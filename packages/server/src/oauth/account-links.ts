import { and, eq, gt, isNull } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { csrf } from 'hono/csrf'
import { validatePassword } from '../auth/credentials.ts'
import { hashPassword } from '../auth/password.ts'
import { waitOut } from '../auth/rate-limit.ts'
import type { AuthGuards } from '../auth/routes.ts'
import { clientKey } from '../client-key.ts'
import { transaction } from '../db/transaction.ts'
import { accountLinks, users } from '../db/schema.ts'
import { findUsableLink, voidLinks } from '../users/links.ts'
import { MAX_NAME_LENGTH } from '../users/routes.ts'
import { forgetDevices, revokeGrants } from '../users/service.ts'
import { renderLinkGone, renderLinkPage } from './consent.ts'
import { refuseFraming } from './framing.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { translator } from '../i18n/catalog.ts'
import { isLanguage, pickLanguage, type Language } from '../i18n/languages.ts'

export interface AccountLinkDeps {
  tenant: PhiloTenantContext
  trustProxy: boolean
  guards: AuthGuards
}

/**
 * Invite and reset links — ADR-0012, mounted at `/oauth/link` with the rest
 * of the built-in IdP. A GET only shows the form, so a mail scanner that
 * fetches the link spends nothing.
 */
/** The person's own language if they chose one, else their browser's — ADR-0040. */
function languageOf(c: Context, chosen?: Language): Language {
  return chosen ?? pickLanguage(c.req.header('accept-language'))
}

export function createAccountLinkRoutes(deps: AccountLinkDeps): Hono {
  const routes = new Hono()

  routes.use('/*', refuseFraming)

  // The token is in the path: keep it out of every Referer this page could
  // send, and out of shared and back-forward caches.
  routes.use('/*', async (c, next) => {
    await next()
    c.res.headers.set('Referrer-Policy', 'no-referrer')
    c.res.headers.set('Cache-Control', 'no-store')
  })
  routes.use('/*', bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.html(renderLinkGone(languageOf(c)), 400) }))
  routes.use('/*', csrf({ origin: new URL(deps.tenant.urls.publicBaseUrl).origin }))

  const usable = async (token: string) => {
    const link = await findUsableLink(deps.tenant.db, token)
    if (link === undefined) return undefined
    const [account] = await deps.tenant.db
      .select({ disabledAt: users.disabledAt, language: users.language })
      .from(users)
      .where(eq(users.id, link.userId))
    if (account === undefined || account.disabledAt !== null) return undefined
    return { ...link, language: isLanguage(account.language) ? account.language : undefined }
  }

  routes.get('/:token', async (c) => {
    const link = await usable(c.req.param('token'))
    if (link === undefined) return c.html(renderLinkGone(languageOf(c)), 410)
    return c.html(renderLinkPage({ purpose: link.purpose, language: languageOf(c, link.language) }))
  })

  routes.post('/:token', async (c) => {
    const token = c.req.param('token')
    // Tokens cannot be guessed; the throttle bounds what a stranger can make
    // this server hash.
    const key = `link:${clientKey(c, deps.trustProxy)}`
    if (!(await waitOut(deps.guards.throttle.recordAttempt(key), c.req.raw.signal))) {
      return c.html(renderLinkGone(languageOf(c)), 400)
    }

    const link = await usable(token)
    if (link === undefined) return c.html(renderLinkGone(languageOf(c)), 410)
    const language = languageOf(c, link.language)
    const t = translator(language)
    const body = await c.req.parseBody()
    const password = validatePassword(body['password'])
    if (password === undefined) {
      return c.html(renderLinkPage({ purpose: link.purpose, error: t('signIn', 'longerPassword'), language }), 400)
    }
    if (!deps.guards.hashGate.tryAcquire()) {
      c.header('Retry-After', '1')
      return c.html(renderLinkPage({ purpose: link.purpose, error: t('signIn', 'busy'), language }), 429)
    }
    let passwordHash: string
    try {
      passwordHash = await hashPassword(password)
    } finally {
      deps.guards.hashGate.release()
    }
    const rawName = typeof body['name'] === 'string' ? body['name'].trim().slice(0, MAX_NAME_LENGTH) : ''

    const now = new Date()
    const used = await refusedOnRollback(() =>
      transaction(deps.tenant, async (tx) => {
        // Claimed in the same write that checks it, so two posts of one link cannot both win.
        const [claimed] = await tx
          .update(accountLinks)
          .set({ usedAt: now })
          .where(and(eq(accountLinks.id, link.id), isNull(accountLinks.usedAt), gt(accountLinks.expiresAt, now)))
          .returning({ userId: accountLinks.userId })
        if (claimed === undefined) return false
        const [account] = await tx
          .select({ disabledAt: users.disabledAt })
          .from(users)
          .where(eq(users.id, claimed.userId))
        if (account === undefined || account.disabledAt !== null) {
          // Deactivated since the page checked: undo the claim, so the link is refused, not spent.
          throw new Refused()
        }
        await voidLinks(tx, claimed.userId, now)
        await tx
          .update(users)
          .set({ passwordHash, ...(link.purpose === 'invite' && rawName !== '' ? { name: rawName } : {}) })
          .where(eq(users.id, claimed.userId))
        // Whoever held the old password may hold its sessions too.
        if (link.purpose === 'reset') {
          await revokeGrants(tx, claimed.userId)
          await forgetDevices(tx, claimed.userId)
        }
        return true
      }),
    )
    if (!used) return c.html(renderLinkGone(language), 410)
    deps.guards.throttle.reset(key)
    return c.redirect(deps.tenant.urls.appUrl, 302)
  })

  return routes
}

/** Thrown inside the transaction to roll it back as a refusal. */
class Refused extends Error {}

/** Runs a transaction that refuses by rolling back, reporting that refusal as `false`. */
async function refusedOnRollback(run: () => Promise<boolean>): Promise<boolean> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Refused) return false
    throw error
  }
}
