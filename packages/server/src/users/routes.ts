import { eq } from 'drizzle-orm'
import { isLanguage } from '../i18n/languages.ts'
import { Hono, type Context } from 'hono'
import { normalizeEmail, validatePassword } from '../auth/credentials.ts'
import { bearerToken, currentUser, principalRole, type AuthEnv } from '../auth/middleware.ts'
import { hashPassword, verifyPassword } from '../auth/password.ts'
import {
  addPasskey,
  hasPasskeys,
  listPasskeys,
  registrationOptions,
  removePasskey,
} from '../auth/passkeys.ts'
import { waitOut } from '../auth/rate-limit.ts'
import type { RegistrationAnswer } from '../auth/webauthn.ts'
import {
  confirmTotp,
  regenerateRecoveryCodes,
  recoveryCodesIfNone,
  removeSecondFactor,
  removeTotp,
  secondFactorRequired,
  secondFactorStatus,
  secondFactorUserIds,
  startTotp,
  verifySecondFactor,
} from '../auth/second-factor.ts'
import type { AuthGuards } from '../auth/routes.ts'
import type { Role } from '../auth/session.ts'
import { transaction } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { users } from '../db/schema.ts'
import { readJsonBody } from '../json-body.ts'
import { hashAccessToken } from '../oauth/tokens.ts'
import { linkUrl } from './links.ts'
import {
  changePassword,
  invitePerson,
  issueResetLink,
  listPeople,
  reinvitePerson,
  updatePerson,
  type PeopleMode,
  type PersonPatch,
} from './service.ts'

/** Bounds a display name, as the setup dialog does. */
export const MAX_NAME_LENGTH = 200

export interface UserRoutesDeps {
  tenant: PhiloTenantContext
  mode: PeopleMode
  /** The built-in IdP's password budget. Undefined with an external IdP, which has no passwords. */
  guards: AuthGuards | undefined
}

function parseId(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function parseRole(raw: unknown): Role | undefined {
  return raw === 'user' || raw === 'admin' ? raw : undefined
}

/** `undefined`: not given; `null`: cleared; a string: the trimmed, bounded name. Errors are `false`. */
function parseName(raw: unknown): string | null | undefined | false {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length > MAX_NAME_LENGTH) return false
  return trimmed === '' ? null : trimmed
}

const STATUS: Record<string, 400 | 404 | 409> = {
  not_found: 404,
  cannot_change_self: 409,
  last_admin: 409,
  role_managed_by_idp: 409,
  not_invited: 409,
  account_disabled: 409,
  email_taken: 409,
}

function fail(c: Context, error: string) {
  return c.json({ error }, STATUS[error] ?? 400)
}

/**
 * People — ADR-0012. Every user may list them, so the timeline can name a
 * colleague; every change is admin-only, which app.ts's role guard enforces.
 */
export function createUserRoutes(deps: UserRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const { tenant, mode } = deps

  routes.get('/', async (c) =>
    c.json({
      users: await listPeople(tenant, mode),
      invites: mode.builtIn,
      rolesManagedByIdp: mode.policy.rolesFromIdp,
      // Who has two-step sign-in on — ADR-0039 — so an admin can reset it.
      secondFactorIds: await secondFactorUserIds(tenant.db),
    }),
  )

  routes.post('/', async (c) => {
    if (!mode.builtIn) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const email = normalizeEmail(body['email'])
    if (email === undefined) return c.json({ error: 'invalid_email' }, 400)
    const role = parseRole(body['role'])
    if (role === undefined) return c.json({ error: 'invalid_role' }, 400)
    const name = parseName(body['name'])
    if (name === false) return c.json({ error: 'invalid_name' }, 400)

    const result = await invitePerson(tenant, mode, { email, role, name: name ?? null }, currentUser(c).id)
    if (!result.ok) return fail(c, result.error)
    const { person, link } = result.value
    return c.json(
      { user: person, inviteUrl: linkUrl(deps.tenant.urls.publicBaseUrl, link.token), expiresAt: link.expiresAt.toISOString() },
      201,
    )
  })

  routes.patch('/:id', async (c) => {
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const patch: PersonPatch = {}
    if (body['role'] !== undefined) {
      const role = parseRole(body['role'])
      if (role === undefined) return c.json({ error: 'invalid_role' }, 400)
      patch.role = role
    }
    if (body['disabled'] !== undefined) {
      if (typeof body['disabled'] !== 'boolean') return c.json({ error: 'invalid_request' }, 400)
      patch.disabled = body['disabled']
    }
    const result = await updatePerson(tenant, mode, currentUser(c).id, id, patch)
    return result.ok ? c.json({ user: result.value }) : fail(c, result.error)
  })

  routes.post('/:id/invite', async (c) => {
    if (!mode.builtIn) return c.json({ error: 'managed_by_idp' }, 409)
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await reinvitePerson(tenant, mode, id, currentUser(c).id)
    if (!result.ok) return fail(c, result.error)
    const { person, link } = result.value
    return c.json({ user: person, inviteUrl: linkUrl(deps.tenant.urls.publicBaseUrl, link.token), expiresAt: link.expiresAt.toISOString() })
  })

  routes.post('/:id/reset-link', async (c) => {
    if (!mode.builtIn) return c.json({ error: 'managed_by_idp' }, 409)
    const id = parseId(c.req.param('id'))
    if (id === undefined) return c.json({ error: 'invalid_request' }, 400)
    const result = await issueResetLink(tenant, mode, id, currentUser(c).id)
    if (!result.ok) return fail(c, result.error)
    return c.json({ resetUrl: linkUrl(deps.tenant.urls.publicBaseUrl, result.value.token), expiresAt: result.value.expiresAt.toISOString() })
  })

  // An admin turns a person's second factor off when their phone and codes are lost — ADR-0039.
  routes.delete('/:id/second-factor', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404)
    if (!(await removeSecondFactor(tenant, id))) return c.json({ error: 'not_found' }, 404)
    return c.body(null, 204)
  })
  return routes
}

/**
 * The current password, checked under the built-in IdP's shared throttle and
 * hashing budget — a stolen token must not make guessing it free.
 */
async function currentPasswordMatches(
  c: Context<AuthEnv>,
  deps: UserRoutesDeps,
  guards: AuthGuards,
  userId: number,
  given: unknown,
): Promise<boolean | 'busy'> {
  if (typeof given !== 'string' || given === '') return false
  const key = `account:${userId}`
  if (!(await waitOut(guards.throttle.recordAttempt(key), c.req.raw.signal))) return false
  const [row] = await deps.tenant.db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (row === undefined) return false
  if (!guards.hashGate.tryAcquire()) return 'busy'
  try {
    const ok = await verifyPassword(row.passwordHash, given)
    if (ok) guards.throttle.reset(key)
    return ok
  } finally {
    guards.hashGate.release()
  }
}

/** A person's own account — ADR-0012. Open to every user. */
export function createAccountRoutes(deps: UserRoutesDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>()
  const { tenant, guards } = deps

  const account = async (c: Context<AuthEnv>) => {
    const user = currentUser(c)
    const [row] = await tenant.db
      .select({
        name: users.name,
        email: users.email,
        followUpDigest: users.followUpDigest,
        language: users.language,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1)
    return {
      account: {
        id: user.id,
        name: row?.name ?? user.name,
        email: row?.email ?? user.email,
        role: principalRole(c),
        managedByIdp: guards === undefined,
        // ADR-0017: the daily follow-up digest, each person's own choice.
        followUpDigest: row?.followUpDigest ?? true,
        // ADR-0040: null follows the browser.
        language: isLanguage(row?.language) ? row.language : null,
      },
    }
  }

  routes.get('/', async (c) => c.json(await account(c)))

  routes.patch('/', async (c) => {
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const userId = currentUser(c).id
    const name = parseName(body['name'])
    if (name === false) return c.json({ error: 'invalid_name' }, 400)
    const followUpDigest = body['followUpDigest']
    if (followUpDigest !== undefined && typeof followUpDigest !== 'boolean') {
      return c.json({ error: 'invalid_follow_up_digest' }, 400)
    }
    const language = body['language']
    if (language !== undefined && language !== null && !isLanguage(language)) {
      return c.json({ error: 'invalid_language' }, 400)
    }
    let email: string | undefined
    if (body['email'] !== undefined) {
      if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
      email = normalizeEmail(body['email'])
      if (email === undefined) return c.json({ error: 'invalid_email' }, 400)
      const matches = await currentPasswordMatches(c, deps, guards, userId, body['currentPassword'])
      if (matches === 'busy') return c.json({ error: 'busy' }, 429)
      if (!matches) return c.json({ error: 'wrong_password' }, 400)
    }
    const changed = await transaction(tenant, async (tx) => {
      if (email !== undefined) {
        const [holder] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
        if (holder !== undefined && holder.id !== userId) return false
      }
      const set = {
        ...(name === undefined ? {} : { name }),
        ...(email === undefined ? {} : { email }),
        ...(followUpDigest === undefined ? {} : { followUpDigest }),
        ...(language === undefined ? {} : { language }),
      }
      if (Object.keys(set).length > 0) await tx.update(users).set(set).where(eq(users.id, userId))
      return true
    })
    if (!changed) return c.json({ error: 'email_taken' }, 409)
    return c.json(await account(c))
  })

  routes.post('/password', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const userId = currentUser(c).id
    const matches = await currentPasswordMatches(c, deps, guards, userId, body['currentPassword'])
    if (matches === 'busy') return c.json({ error: 'busy' }, 429)
    if (!matches) return c.json({ error: 'wrong_password' }, 400)
    const password = validatePassword(body['newPassword'])
    if (password === undefined) return c.json({ error: 'invalid_password' }, 400)
    if (!guards.hashGate.tryAcquire()) return c.json({ error: 'busy' }, 429)
    let passwordHash: string
    try {
      passwordHash = await hashPassword(password)
    } finally {
      guards.hashGate.release()
    }
    const token = bearerToken(c.req.header('authorization'))
    await changePassword(tenant, userId, passwordHash, token === undefined ? undefined : hashAccessToken(token))
    return c.body(null, 204)
  })

  // Two-step sign-in — ADR-0039, roadmap 18.3. Only for accounts that sign in
  // with Philo's own dialog; the operator's identity provider runs its own.
  routes.get('/second-factor', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const userId = currentUser(c).id
    return c.json({
      secondFactor: { ...(await secondFactorStatus(tenant.db, userId)), required: await secondFactorRequired(tenant.db) },
    })
  })

  // The password, because turning this on with only a stolen token would lock the owner out.
  routes.post('/second-factor/totp', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const user = currentUser(c)
    const matches = await currentPasswordMatches(c, deps, guards, user.id, body['currentPassword'])
    if (matches === 'busy') return c.json({ error: 'busy' }, 429)
    if (!matches) return c.json({ error: 'wrong_password' }, 400)
    const started = await startTotp(tenant, user, 'Philo')
    if (!started.ok) return c.json({ error: started.error }, 409)
    return c.json({ totp: started.value }, 201)
  })

  routes.post('/second-factor/totp/confirm', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    const code = body?.['code']
    if (typeof code !== 'string') return c.json({ error: 'invalid_request' }, 400)
    const userId = currentUser(c).id
    if (!(await waitOut(guards.throttle.recordAttempt(`second:${userId}`), c.req.raw.signal))) {
      return c.json({ error: 'wrong_code' }, 400)
    }
    const confirmed = await confirmTotp(tenant, userId, code)
    if (!confirmed.ok) return c.json({ error: confirmed.error }, confirmed.error === 'wrong_code' ? 400 : 409)
    guards.throttle.reset(`second:${userId}`)
    return c.json({ recoveryCodes: confirmed.value })
  })

  /** A code from the app or a recovery code proves the person still holds the factor. */
  const holdsFactor = async (c: Context<AuthEnv>, code: unknown): Promise<boolean> => {
    if (guards === undefined || typeof code !== 'string') return false
    const userId = currentUser(c).id
    if (!(await waitOut(guards.throttle.recordAttempt(`second:${userId}`), c.req.raw.signal))) return false
    const used = await verifySecondFactor(tenant.db, userId, code)
    if (used !== undefined) guards.throttle.reset(`second:${userId}`)
    return used !== undefined
  }

  routes.post('/second-factor/recovery-codes', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    if (!(await holdsFactor(c, body?.['code']))) return c.json({ error: 'wrong_code' }, 400)
    const codes = await regenerateRecoveryCodes(tenant, currentUser(c).id)
    if (!codes.ok) return c.json({ error: codes.error }, 409)
    return c.json({ recoveryCodes: codes.value })
  })

  // Turns the app off; passkeys are removed one by one below.
  routes.post('/second-factor/remove', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const userId = currentUser(c).id
    if ((await secondFactorRequired(tenant.db)) && !(await hasPasskeys(tenant.db, userId))) {
      return c.json({ error: 'required' }, 409)
    }
    const body = await readJsonBody(c)
    if (!(await holdsFactor(c, body?.['code']))) return c.json({ error: 'wrong_code' }, 400)
    await removeTotp(tenant, userId)
    return c.body(null, 204)
  })

  // Passkeys — ADR-0039, roadmap 18.3. Added from this app; used in the sign-in dialog.
  routes.get('/passkeys', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    return c.json({ passkeys: await listPasskeys(tenant.db, currentUser(c).id) })
  })

  // The password, for the same reason as turning the app on.
  routes.post('/passkeys/options', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    if (body === undefined) return c.json({ error: 'invalid_request' }, 400)
    const user = currentUser(c)
    const matches = await currentPasswordMatches(c, deps, guards, user.id, body['currentPassword'])
    if (matches === 'busy') return c.json({ error: 'busy' }, 429)
    if (!matches) return c.json({ error: 'wrong_password' }, 400)
    return c.json({ options: await registrationOptions(tenant, user) })
  })

  routes.post('/passkeys', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const body = await readJsonBody(c)
    const response = body?.['response']
    const rawName = body?.['name']
    if (typeof response !== 'object' || response === null) return c.json({ error: 'invalid_request' }, 400)
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim().slice(0, 60) : 'Passkey'
    const userId = currentUser(c).id
    const added = await addPasskey(tenant, userId, response as RegistrationAnswer, name)
    if (!added.ok) return c.json({ error: added.error }, added.error === 'too_many' ? 409 : 400)
    return c.json({ passkey: added.value, recoveryCodes: (await recoveryCodesIfNone(tenant, userId)) ?? null }, 201)
  })

  routes.delete('/passkeys/:id', async (c) => {
    if (guards === undefined) return c.json({ error: 'managed_by_idp' }, 409)
    const userId = currentUser(c).id
    const id = Number(c.req.param('id'))
    const status = await secondFactorStatus(tenant.db, userId)
    if ((await secondFactorRequired(tenant.db)) && !status.totp && status.passkeys <= 1) {
      return c.json({ error: 'required' }, 409)
    }
    if (!Number.isInteger(id) || !(await removePasskey(tenant.db, userId, id))) {
      return c.json({ error: 'not_found' }, 404)
    }
    return c.body(null, 204)
  })

  return routes
}

