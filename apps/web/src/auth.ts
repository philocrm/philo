import { wordsFor } from './errors.ts'
import { translate } from './i18n/index.ts'
import {
  createAuthorizationRequest,
  discover,
  endSessionUrl,
  exchangeCode,
  isAccessDenied,
  OidcError,
  randomToken,
  TokenSession,
  type AuthConfig,
  type OidcMetadata,
  type PendingAuthorization,
  type RefreshLock,
  type RefreshTokenStore,
  type User,
} from '@philo/sdk'
import { philo, setAccessTokenSource } from './client.ts'
import { ApiError } from './http.ts'

export type { User }

/**
 * Sign-in is the IdP's job (ADR-0006): the PWA sends the browser to its
 * authorize page, which handles first-boot setup as well as the password, and
 * finishes the authorization code + PKCE exchange when it comes back here.
 */

/** Must match FIRST_PARTY_CALLBACK_PATH on the server, which builds the registered redirect URI from it. */
export const CALLBACK_PATH = '/auth/callback'

export const REFRESH_TOKEN_KEY = 'philo.refresh-token'
const PENDING_KEY = 'philo.pending-authorization'
/** The `state` an end-session request carried, for the landing page to recognise on the way back. */
export const SIGN_OUT_STATE_KEY = 'philo.pending-sign-out'

/** Everything a signed-in or signing-in page needs, built once per load. */
export interface Auth {
  config: AuthConfig
  metadata: OidcMetadata
  session: TokenSession
}

interface StoredPending extends PendingAuthorization {
  /** Where to land after the round trip, so a 401 on /spam signs back in to /spam. */
  returnTo: string
}

/** Storage can throw (Safari private mode, disabled cookies); that costs staying signed in across loads, nothing more. */
const refreshTokenStore: RefreshTokenStore = {
  load() {
    try {
      return window.localStorage.getItem(REFRESH_TOKEN_KEY) ?? undefined
    } catch {
      return undefined
    }
  },
  save(token) {
    try {
      if (token === undefined) window.localStorage.removeItem(REFRESH_TOKEN_KEY)
      else window.localStorage.setItem(REFRESH_TOKEN_KEY, token)
    } catch {
      // The session still holds the token in memory for this load.
    }
  },
}

/**
 * Every tab reads the one refresh token above. With rotation, two tabs that
 * refresh at once would spend it twice, and an IdP with reuse detection then
 * revokes the grant and signs out every tab. A Web Lock makes them take turns;
 * a browser without the API refreshes unguarded, as before.
 */
function refreshLock(): RefreshLock | undefined {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks === undefined) return undefined
  return (name, fn) => locks.request(name, () => fn())
}

/**
 * The one way this module leaves the page. An object rather than a bare call so
 * tests can watch the redirect: jsdom cannot navigate, and `window.location`'s
 * own methods cannot be replaced.
 */
export const browser = {
  assign(url: string): void {
    window.location.assign(url)
  },
}

/** Learns where to sign in and wires the resulting session into the API client. */
export async function loadAuth(): Promise<Auth> {
  const config = await philo.auth.config()
  const metadata = await discover(config.issuer)
  const session = new TokenSession({
    metadata,
    clientId: config.clientId,
    store: refreshTokenStore,
    resource: config.resource,
    lock: refreshLock(),
  })
  setAccessTokenSource(session.accessToken)
  return { config, metadata, session }
}

function redirectUri(): string {
  return `${window.location.origin}${CALLBACK_PATH}`
}

function currentLocation(): string {
  const { pathname, search } = window.location
  return pathname === CALLBACK_PATH ? '/' : `${pathname}${search}`
}

export async function beginSignIn(auth: Auth): Promise<void> {
  const pending = await createAuthorizationRequest({
    metadata: auth.metadata,
    clientId: auth.config.clientId,
    redirectUri: redirectUri(),
    scope: auth.config.scope,
    resource: auth.config.resource,
  })
  const stored: StoredPending = { ...pending, returnTo: currentLocation() }
  try {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(stored))
  } catch {
    // Carry on: the callback will say it has nothing to match, which is the
    // truth, rather than leaving a button that silently does nothing.
  }
  browser.assign(pending.url)
}

function takePending(): StoredPending | undefined {
  try {
    const raw = window.sessionStorage.getItem(PENDING_KEY)
    // Removed on the way out: a pending request is good for one callback, and
    // a reload of the callback URL must not try to spend the code twice.
    window.sessionStorage.removeItem(PENDING_KEY)
    return raw === null ? undefined : (JSON.parse(raw) as StoredPending)
  } catch {
    return undefined
  }
}

/** Finishes the round trip and answers with where to go next. */
export async function completeSignIn(auth: Auth): Promise<string> {
  const pending = takePending()
  if (pending === undefined) {
    throw new OidcError('no_pending_authorization', 'This browser has no sign-in waiting to be finished.')
  }
  const tokens = await exchangeCode({
    metadata: auth.metadata,
    clientId: auth.config.clientId,
    pending,
    callbackUrl: window.location.href,
  })
  auth.session.set(tokens)
  return pending.returnTo
}

/**
 * Revokes the grant and forgets it — which every other tab follows, since they
 * share the store — then, when the provider names an end-session endpoint (OIDC
 * RP-Initiated Logout), sends the browser there so its own session ends too and
 * the next "Sign in" asks again. The built-in IdP names none and stays put.
 * Answers whether it sent the browser away.
 */
export async function signOut(auth: Auth): Promise<boolean> {
  // Read first: the session forgets it on sign-out.
  const idToken = auth.session.idToken
  await auth.session.signOut()
  const state = randomToken()
  const url = endSessionUrl({
    metadata: auth.metadata,
    clientId: auth.config.clientId,
    idToken,
    postLogoutRedirectUri: `${window.location.origin}/`,
    state,
  })
  if (url === undefined) return false
  try {
    window.sessionStorage.setItem(SIGN_OUT_STATE_KEY, state)
  } catch {
    // The landing page then leaves the state in the address bar; nothing worse.
  }
  browser.assign(url)
  return true
}

/**
 * The provider's redirect back from an end-session request lands on `/` with
 * the `state` it was sent. A match is ours: drop it from storage and the
 * address bar. Any other `state` is not ours to act on and is left alone.
 */
export function finishSignOut(): void {
  const params = new URLSearchParams(window.location.search)
  const state = params.get('state')
  if (window.location.pathname !== '/' || state === null) return
  try {
    if (window.sessionStorage.getItem(SIGN_OUT_STATE_KEY) !== state) return
    window.sessionStorage.removeItem(SIGN_OUT_STATE_KEY)
  } catch {
    return
  }
  params.delete('state')
  const rest = params.toString()
  window.history.replaceState(null, '', rest === '' ? '/' : `/?${rest}`)
}

/** Resolves to undefined when the session is gone, rather than throwing. */
export async function fetchCurrentUser(auth: Auth): Promise<User | undefined> {
  if (!auth.session.hasCredentials) return undefined
  try {
    return await philo.auth.session()
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error
    auth.session.clear()
    return undefined
  }
}

/**
 * Why a token that signed in fine still lets its person nowhere — ADR-0012:
 * an external IdP that did not grant the scope, or an account an admin
 * deactivated. Undefined for any other failure.
 */
export function accessRefusedMessage(error: unknown): string | undefined {
  if (!isAccessDenied(error)) return undefined
  return (error as ApiError).code === 'account_disabled'
    ? translate('failures', 'deactivated')
    : translate('failures', 'noAccess')
}

/**
 * What the signed-out screen shows after a failed round trip. Anything that is
 * not an answer from the IdP — a dropped connection — is a connection problem
 * and must not read as a refusal.
 */
export function signInErrorMessage(error: unknown): string {
  if (!(error instanceof OidcError)) return translate('failures', 'unreachable')
  return wordsFor('signInErrors', error.code) ?? translate('failures', 'signIn', { code: error.code })
}
