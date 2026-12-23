import { join, resolve } from 'node:path'
import { awsS3Endpoint, customerKeyHeaders, type S3StoreConfig } from './blobs/s3-store.ts'
import { DEFAULT_ATTACHMENT_QUOTA, type AttachmentQuota } from './leads/attachments.ts'

export interface Config {
  /** Port the HTTP server listens on. */
  port: number
  /** Directory holding all persistent state: the SQLite file and generated secrets. */
  dataDir: string
  /**
   * `PHILO_DB` and `PHILO_DATABASE_URL` — ADR-0027: the SQLite file in
   * `dataDir` (the default), or a Postgres database. Files and generated
   * secrets stay in `dataDir` either way.
   */
  database: DatabaseConfig
  /**
   * `PHILO_STORAGE` and `PHILO_S3_*` — ADR-0027: attachment bytes under
   * `dataDir/files` (the default), or in an S3 bucket.
   */
  storage: StorageConfig
  /**
   * `PHILO_BACKUP_TARGET` and `PHILO_BACKUP_DIR` — ADR-0039: where backups go,
   * a directory (default `dataDir/backups`) or the file store's bucket.
   */
  backup: BackupConfig
  /** `PHILO_UPDATE_CHECK` — ADR-0039: ask GitHub daily whether a newer release is out. On unless `off`. */
  updateCheck: boolean
  /**
   * `PHILO_AI` — ADR-0033: `off` locks Philo's own AI off for this deployment,
   * whatever the AI settings say. On, the default, leaves it to an admin.
   */
  aiLocked: boolean
  /** Externally reachable origin, used to build absolute links. No trailing slash. */
  publicBaseUrl: string
  /**
   * Whether a reverse proxy sits in front of this process, so `X-Forwarded-For`
   * may be believed. False — the default — means the socket's peer address is the
   * caller. See `resolveClientAddress` for exactly how far the trust extends.
   */
  trustProxy: boolean
  /**
   * Where the PWA is served. The first-party client's redirect URI and every
   * link an email or a push notification carries are built from it. Defaults to
   * the public base URL, which is the single-container deployment.
   */
  appUrl: string
  /** Where the MCP app is served — a resource tokens may be issued for. */
  mcpUrl: string
  /** Set when an external IdP replaces the built-in one — ADR-0006. */
  externalIdp: ExternalIdpConfig | undefined
  /**
   * Extra origins the PWA may `fetch` from, added to its Content-Security-Policy
   * `connect-src` — for a provider whose token or revocation endpoint is on
   * another origin than its issuer. Bare origins, empty by default.
   */
  webConnectOrigins: string[]
  /** The operator host script the PWA loads after sign-in — ADR-0013. Off by default. */
  webHost: WebHostConfig
  /**
   * `PHILO_WEB_ASSET_ORIGINS` — ADR-0013: where the host script's own
   * assets come from, added to `script-src`, `style-src` and `font-src` as
   * given and to `img-src` by origin. Each an origin, or an origin and a path
   * prefix ending in `/`. Empty by default.
   */
  webAssetOrigins: string[]
  /**
   * `PHILO_ATTACHMENT_LEAD_LIMIT_MB` and `PHILO_ATTACHMENT_TOTAL_LIMIT_MB`:
   * how many file bytes one lead, and the whole instance, may hold.
   */
  attachmentQuota: AttachmentQuota
  /**
   * `PHILO_SMTP_LISTEN` (`host:port`) — ADR-0020: Philo's own receiver for
   * replies. Undefined, the default, means no listener.
   */
  smtpReceiver: SmtpReceiverConfig | undefined
}

export interface SmtpReceiverConfig {
  host: string
  port: number
  /** `PHILO_SMTP_TLS_CERT` / `PHILO_SMTP_TLS_KEY`: PEM paths for STARTTLS, set together. */
  tlsCert: string | undefined
  tlsKey: string | undefined
  /** `PHILO_SMTP_MAX_CLIENTS`, default 10. */
  maxClients: number | undefined
  /** `PHILO_SMTP_SENDER_HOURLY`: messages per connecting address (IPv6 /64) per hour, default 30. */
  senderHourly: number | undefined
}

/** ADR-0013. Environment only: a script URL is code execution in every person's browser. */
export interface WebHostConfig {
  /**
   * `PHILO_WEB_HOST_SCRIPT_URL`: an absolute `https:` URL (plain `http:` only
   * for localhost and 127.0.0.1), or a path on the PWA's own origin. Unset
   * means no script, and the PWA's policy stays `'self'`.
   */
  scriptUrl: string | undefined
  /** `PHILO_WEB_HOST_CONFIG`: handed to the script verbatim. Public, so no secrets. */
  config: Record<string, unknown>
  /**
   * `PHILO_WEB_HOST_TOKEN_RESOURCES`: the RFC 8707 resources the script may
   * ask the IdP for a token for. Never Philo's own audience.
   */
  tokenResources: string[]
}

export interface ExternalIdpConfig {
  /** The issuer, exactly as its tokens' `iss` claim states it. */
  issuer: string
  /**
   * The `aud` values access tokens may carry, when the IdP sets one: a token
   * naming any of them is accepted. A list because one resource can have
   * several identifiers (the API and the MCP endpoint, RFC 8707), and the MCP
   * app forwards its token to the API.
   */
  audience: string[] | undefined
  /** The PWA's client id at that IdP: tokens it holds are the person themself. */
  clientId: string
  /**
   * Other clients at that IdP allowed in as agents. Empty by default: an IdP
   * issues tokens to every application registered with it, and only the ones
   * named here are this CRM's agents. Everything else is refused.
   *
   * `'*'` admits any client as an agent — ADR-0012 — for MCP clients that
   * register themselves (RFC 7591) and so cannot be listed ahead of time.
   * Only with the audience and both role scopes set, which then do the
   * allow-list's job.
   */
  agentClientIds: string[] | '*'
  /** What the PWA asks the IdP for. Always holds `openid`. */
  scope: string
  /**
   * RFC 8707 resource indicators the PWA sends with its sign-in, for an IdP
   * that picks the access token's audience from them. Empty by default.
   */
  resource: string[]
  /**
   * The two scopes that admit a person and name their role — ADR-0012. Set
   * means the accounts are externally managed: one per subject, each with the
   * role its token's scopes name. Unset, an external IdP keeps one account.
   */
  roles?: RoleScopes | undefined
  /**
   * What an agent should ask the IdP for, advertised by the MCP endpoint's
   * protected-resource metadata. Defaults to the user scope plus
   * `offline_access` when the role scopes are set; otherwise unset.
   */
  agentScope?: string | undefined
}

export interface RoleScopes {
  /** Holding it admits a person as a user. */
  userScope: string
  /** Holding it makes them an admin, and admits them on its own. */
  adminScope: string
}

const DEFAULT_PORT = 3000
/** What the PWA asked an external IdP for before the scope was configurable. */
const DEFAULT_OIDC_SCOPE = 'openid email profile'
const DEFAULT_DATA_DIR = 'data'

class ConfigError extends Error {}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`PHILO_PORT must be an integer between 1 and 65535, got ${JSON.stringify(raw)}`)
  }
  return port
}

function parseUrl(name: string, raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`${name} must be an absolute URL, got ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${name} must be http or https, got ${JSON.stringify(raw)}`)
  }
  return url.origin + url.pathname.replace(/\/$/, '')
}

function parsePublicBaseUrl(raw: string | undefined, port: number): string {
  if (raw === undefined || raw === '') return `http://localhost:${port}`
  return parseUrl('PHILO_PUBLIC_BASE_URL', raw)
}

function parseOptionalUrl(name: string, raw: string | undefined, fallback: string): string {
  return raw === undefined || raw === '' ? fallback : parseUrl(name, raw)
}

function parseOidcScope(raw: string | undefined, roles: RoleScopes | undefined): string {
  // The PWA's token is the IdP's whole answer for the person, so by default
  // it asks for both role scopes — ADR-0012.
  if (raw === undefined || raw.trim() === '') {
    return roles === undefined ? DEFAULT_OIDC_SCOPE : `${DEFAULT_OIDC_SCOPE} ${roles.userScope} ${roles.adminScope}`
  }
  const scopes = raw.trim().split(/\s+/)
  if (!scopes.includes('openid')) {
    throw new ConfigError(`PHILO_OIDC_SCOPE must include openid, got ${JSON.stringify(raw)}`)
  }
  // Asking for neither would get the PWA only tokens this server refuses.
  if (roles !== undefined && !scopes.includes(roles.userScope) && !scopes.includes(roles.adminScope)) {
    throw new ConfigError(
      `PHILO_OIDC_SCOPE must include ${roles.userScope} or ${roles.adminScope} (normally both), got ${JSON.stringify(raw)}`,
    )
  }
  return scopes.join(' ')
}

/**
 * RFC 6749 §3.3 scope-token: printable ASCII without space, `"` or `\`. The
 * value is also quoted into a `WWW-Authenticate` challenge, which is what the
 * two excluded characters would break.
 */
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/

function parseScopeToken(name: string, raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim()
  if (value === '') return undefined
  if (!SCOPE_TOKEN.test(value)) {
    throw new ConfigError(`${name} must be a single scope, without spaces or quotes, got ${JSON.stringify(raw)}`)
  }
  return value
}

/**
 * Both or neither — ADR-0012: an instance whose IdP can name nobody an admin
 * cannot be configured, and one that admits everyone as a user lets in every
 * person able to sign in to anything at that IdP.
 */
function parseRoleScopes(env: NodeJS.ProcessEnv): RoleScopes | undefined {
  const userScope = parseScopeToken('PHILO_OIDC_USER_SCOPE', env['PHILO_OIDC_USER_SCOPE'])
  const adminScope = parseScopeToken('PHILO_OIDC_ADMIN_SCOPE', env['PHILO_OIDC_ADMIN_SCOPE'])
  if (userScope === undefined && adminScope === undefined) return undefined
  if (userScope === undefined || adminScope === undefined) {
    throw new ConfigError('PHILO_OIDC_USER_SCOPE and PHILO_OIDC_ADMIN_SCOPE must be set together, or neither')
  }
  if (userScope === adminScope) {
    throw new ConfigError(`PHILO_OIDC_USER_SCOPE and PHILO_OIDC_ADMIN_SCOPE must differ, both are ${JSON.stringify(userScope)}`)
  }
  return { userScope, adminScope }
}

function parseAgentScope(raw: string | undefined, roles: RoleScopes | undefined): string | undefined {
  const scopes = (raw ?? '').trim().split(/\s+/).filter((scope) => scope !== '')
  if (scopes.length === 0) return roles === undefined ? undefined : `${roles.userScope} offline_access`
  const bad = scopes.find((scope) => !SCOPE_TOKEN.test(scope))
  if (bad !== undefined) throw new ConfigError(`PHILO_OIDC_AGENT_SCOPE holds an invalid scope ${JSON.stringify(bad)}`)
  return scopes.join(' ')
}

/**
 * RFC 8707 §2: an absolute URI without a fragment. Kept exactly as written,
 * since the IdP matches it against its own registration as a string.
 */
function parseOidcResource(raw: string | undefined): string[] {
  const values = (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  for (const value of values) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new ConfigError(`PHILO_OIDC_RESOURCE values must be absolute URLs, got ${JSON.stringify(value)}`)
    }
    if (value.includes('#') || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new ConfigError(`PHILO_OIDC_RESOURCE values must be http or https URLs without a fragment, got ${JSON.stringify(value)}`)
    }
  }
  return values
}

/**
 * A list of client ids, or `*` alone — ADR-0012. A valid signature says only
 * that the IdP issued the token to one of its clients; the wildcard drops the
 * check on which, so it needs the audience (the IdP minted the token for this
 * instance) and the role scopes (the IdP's policy let this person in) to say
 * what the allow-list said.
 */
function parseAgentClientIds(
  raw: string | undefined,
  clientId: string,
  audience: string[],
  roles: RoleScopes | undefined,
): string[] | '*' {
  const ids = (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
  if (!ids.includes('*')) return ids.filter((id) => id !== clientId)
  if (ids.length > 1) {
    throw new ConfigError(`PHILO_OIDC_AGENT_CLIENT_IDS takes * alone or a list of client ids, got ${JSON.stringify(raw)}`)
  }
  if (audience.length === 0) {
    throw new ConfigError(
      'PHILO_OIDC_AGENT_CLIENT_IDS=* needs PHILO_OIDC_AUDIENCE: without it, a token any client at the IdP holds would be admitted',
    )
  }
  if (roles === undefined) {
    throw new ConfigError(
      'PHILO_OIDC_AGENT_CLIENT_IDS=* needs PHILO_OIDC_USER_SCOPE and PHILO_OIDC_ADMIN_SCOPE: without them, any client at the IdP acts for its person unchecked',
    )
  }
  return '*'
}

/** Settings that only mean something when an external issuer is set. */
const EXTERNAL_ONLY = [
  'PHILO_OIDC_SCOPE',
  'PHILO_OIDC_RESOURCE',
  'PHILO_OIDC_USER_SCOPE',
  'PHILO_OIDC_ADMIN_SCOPE',
  'PHILO_OIDC_AGENT_SCOPE',
] as const

/**
 * All or nothing: an issuer without the PWA's client id would leave the app
 * itself with no client it accepts tokens from, which looks like a working
 * setup until the first sign-in.
 */
function parseExternalIdp(env: NodeJS.ProcessEnv): ExternalIdpConfig | undefined {
  const issuer = env['PHILO_OIDC_ISSUER']
  if (issuer === undefined || issuer === '') {
    // The built-in IdP's scope and resources are its own; a setting that
    // would silently do nothing is refused rather than ignored.
    const stray = EXTERNAL_ONLY.find((name) => (env[name] ?? '').trim() !== '')
    if (stray !== undefined) throw new ConfigError(`${stray} needs PHILO_OIDC_ISSUER: it applies only to an external IdP`)
    return undefined
  }
  const clientId = env['PHILO_OIDC_CLIENT_ID']
  if (clientId === undefined || clientId === '') {
    throw new ConfigError('PHILO_OIDC_CLIENT_ID is required when PHILO_OIDC_ISSUER is set')
  }
  // The issuer is compared to `iss` byte for byte, so it is kept as written
  // apart from the validation.
  parseUrl('PHILO_OIDC_ISSUER', issuer)
  // Unset or empty means no audience check. Set but naming nothing (`' '`,
  // `','`) is a mistake, and treating it as unset would fail open.
  const rawAudience = env['PHILO_OIDC_AUDIENCE'] ?? ''
  const audience = rawAudience
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  if (rawAudience !== '' && audience.length === 0) {
    throw new ConfigError('PHILO_OIDC_AUDIENCE lists no audience; leave it unset to skip the audience check')
  }
  const roles = parseRoleScopes(env)
  const agentClientIds = parseAgentClientIds(env['PHILO_OIDC_AGENT_CLIENT_IDS'], clientId, audience, roles)
  return {
    issuer,
    clientId,
    audience: audience.length === 0 ? undefined : audience,
    agentClientIds,
    scope: parseOidcScope(env['PHILO_OIDC_SCOPE'], roles),
    resource: parseOidcResource(env['PHILO_OIDC_RESOURCE']),
    roles,
    agentScope: parseAgentScope(env['PHILO_OIDC_AGENT_SCOPE'], roles),
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1'])

/**
 * Each entry lands verbatim in a CSP directive, so it is held to a bare origin:
 * `https:` (plain `http:` only for local development), a plain host name or
 * IPv4 address and an optional port. A path, a wildcard, a scheme-only source or
 * a keyword (`'unsafe-inline'`, `*`, `data:`) would widen the policy past one
 * origin, so it stops the process instead.
 */
function parseOriginList(name: string, raw: string | undefined): string[] {
  const origins: string[] = []
  for (const entry of (raw ?? '').split(',').map((e) => e.trim())) {
    if (entry === '') continue
    const refuse = (why: string) =>
      new ConfigError(`${name} entries must be bare https origins (${why}), got ${JSON.stringify(entry)}`)
    let url: URL
    try {
      url = new URL(entry)
    } catch {
      throw refuse('not an absolute URL')
    }
    if (!/^[a-z0-9.-]+$/.test(url.hostname)) throw refuse('not a plain host name')
    if (url.protocol === 'http:') {
      if (!LOCAL_HOSTS.has(url.hostname)) throw refuse('plain http only for localhost and 127.0.0.1')
    } else if (url.protocol !== 'https:') {
      throw refuse('https only')
    }
    if (url.username !== '' || url.password !== '' || /[?#@]/.test(entry)) throw refuse('no credentials, query or fragment')
    if (url.pathname !== '/') throw refuse('no path')
    if (!origins.includes(url.origin)) origins.push(url.origin)
  }
  return origins
}

/**
 * The characters a host script URL's path may hold. It lands in `script-src`
 * as an exact URL, so nothing that ends a source (whitespace, `,`, `;`) or
 * reads as a keyword's quote may get there; `URL` percent-encodes whitespace
 * but leaves the rest alone. It must not end in `/`, which CSP reads as a
 * prefix rather than that exact URL, and holds no `%`: a server may decode
 * `%2F` or `%5C` before routing, as with the asset prefixes.
 */
const SAFE_URL_PATH = /^\/[A-Za-z0-9._~/-]*[A-Za-z0-9._~-]$/

/** A dot segment, plain or percent-encoded: refused rather than left to whoever resolves it. */
const DOT_SEGMENT = /(^|\/)(\.|%2e){1,2}(\/|$)/i

function parseHostScriptUrl(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim()
  if (value === '') return undefined
  const refuse = (why: string) =>
    new ConfigError(
      `PHILO_WEB_HOST_SCRIPT_URL must be an absolute https URL or a path on the app's origin (${why}), got ${JSON.stringify(value)}`,
    )
  if (value.includes('#')) throw refuse('no fragment')
  const [path = '', query] = splitQuery(value)
  if (value.startsWith('/')) {
    // `//host` and `/\host` are other origins to a browser.
    if (!SAFE_URL_PATH.test(path) || path.startsWith('//')) throw refuse('a plain path')
    if (DOT_SEGMENT.test(path)) throw refuse('no dot segments')
    if (query !== undefined && /\s/.test(query)) throw refuse('no whitespace')
    return value
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw refuse('not an absolute URL')
  }
  if (!/^[a-z0-9.-]+$/.test(url.hostname)) throw refuse('not a plain host name')
  if (url.protocol === 'http:') {
    if (!LOCAL_HOSTS.has(url.hostname)) throw refuse('plain http only for localhost and 127.0.0.1')
  } else if (url.protocol !== 'https:') {
    throw refuse('https only')
  }
  if (url.username !== '' || url.password !== '' || value.slice(0, value.indexOf(url.host)).includes('@')) {
    throw refuse('no credentials')
  }
  // As written, so the URL in the policy is the one the PWA loads.
  const rawPath = path.slice(path.indexOf('//') + 2).replace(/^[^/]*/, '')
  if (rawPath !== url.pathname || !SAFE_URL_PATH.test(url.pathname) || DOT_SEGMENT.test(url.pathname)) {
    throw refuse('a plain path')
  }
  if (query !== undefined && /\s/.test(query)) throw refuse('no whitespace')
  return url.href
}

function splitQuery(value: string): [string, string | undefined] {
  const at = value.indexOf('?')
  return at === -1 ? [value, undefined] : [value.slice(0, at), value.slice(at + 1)]
}

function parseHostConfig(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ConfigError(`PHILO_WEB_HOST_CONFIG must be a JSON object, got ${JSON.stringify(raw)}`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(`PHILO_WEB_HOST_CONFIG must be a JSON object, got ${JSON.stringify(raw)}`)
  }
  return value as Record<string, unknown>
}

/**
 * Compared as parsed URLs, so the case of the scheme and host and a default
 * port don't matter, and without a trailing slash: an IdP treats `…/api` and
 * `…/api/` as one audience often enough. A value that doesn't parse is
 * compared as written.
 */
function sameResource(a: string, b: string): boolean {
  return normalResource(a) === normalResource(b)
}

function normalResource(value: string): string {
  let href = value
  try {
    href = new URL(value).href
  } catch {
    // As written.
  }
  // A loop, not `/\/+$/`: that regex is quadratic on a long run of `/`
  // followed by anything else.
  let end = href.length
  while (end > 0 && href[end - 1] === '/') end -= 1
  return href.slice(0, end)
}

/**
 * RFC 8707 resources, as `PHILO_OIDC_RESOURCE`. `own` is everything a token
 * for Philo itself is for: a host script must never be able to mint one.
 */
function parseHostTokenResources(raw: string | undefined, own: readonly string[]): string[] {
  const values = (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  for (const value of values) {
    let url: URL | undefined
    try {
      url = new URL(value)
    } catch {
      url = undefined
    }
    if (url === undefined || value.includes('#') || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new ConfigError(
        `PHILO_WEB_HOST_TOKEN_RESOURCES values must be http or https URLs without a fragment, got ${JSON.stringify(value)}`,
      )
    }
    if (own.some((mine) => sameResource(mine, value))) {
      throw new ConfigError(
        `PHILO_WEB_HOST_TOKEN_RESOURCES must not name Philo's own audience, got ${JSON.stringify(value)}`,
      )
    }
  }
  return values
}

/** A path prefix's segments: nothing a CSP reads specially, and no `%`, which a server may decode before routing. */
const SAFE_PATH_PREFIX = /^(\/[A-Za-z0-9._~-]+)*\/$/

/**
 * Each entry lands verbatim in `script-src`, so it is held to an origin
 * (`https:`, plain `http:` only for local development), optionally with a
 * path prefix ending in `/`. A wildcard, a scheme-only source, a keyword, a
 * nonce or hash, a query, a fragment or a dot segment stops the process
 * instead. ADR-0013 says why a path is defense in depth, not a boundary.
 */
function parseAssetOrigins(raw: string | undefined): string[] {
  const name = 'PHILO_WEB_ASSET_ORIGINS'
  const sources: string[] = []
  for (const entry of (raw ?? '').split(',').map((e) => e.trim())) {
    if (entry === '') continue
    const refuse = (why: string) =>
      new ConfigError(
        `${name} entries must be https origins, optionally with a path prefix ending in / (${why}), got ${JSON.stringify(entry)}`,
      )
    let url: URL
    try {
      url = new URL(entry)
    } catch {
      throw refuse('not an absolute URL')
    }
    if (!/^[a-z0-9.-]+$/.test(url.hostname)) throw refuse('not a plain host name')
    if (url.protocol === 'http:') {
      if (!LOCAL_HOSTS.has(url.hostname)) throw refuse('plain http only for localhost and 127.0.0.1')
    } else if (url.protocol !== 'https:') {
      throw refuse('https only')
    }
    if (url.username !== '' || url.password !== '' || /[?#@]/.test(entry)) throw refuse('no credentials, query or fragment')
    // The path as written, so a dot segment the parser would resolve away is
    // refused rather than quietly changed into a different prefix.
    const afterScheme = entry.slice(entry.indexOf('//') + 2)
    const slash = afterScheme.indexOf('/')
    const rawPath = slash === -1 ? '/' : afterScheme.slice(slash)
    if (rawPath !== url.pathname || !SAFE_PATH_PREFIX.test(rawPath) || /(^|\/)\.\.?\//.test(rawPath)) {
      throw refuse('a path prefix is plain segments ending in /')
    }
    const source = url.pathname === '/' ? url.origin : `${url.origin}${url.pathname}`
    if (!sources.includes(source)) sources.push(source)
  }
  return sources
}

/** Settings that only mean something beside a host script. */
const HOST_SCRIPT_ONLY = ['PHILO_WEB_HOST_CONFIG', 'PHILO_WEB_HOST_TOKEN_RESOURCES', 'PHILO_WEB_ASSET_ORIGINS'] as const

function parseWebHost(
  env: NodeJS.ProcessEnv,
  urls: { publicBaseUrl: string; mcpUrl: string },
  externalIdp: ExternalIdpConfig | undefined,
): WebHostConfig {
  const scriptUrl = parseHostScriptUrl(env['PHILO_WEB_HOST_SCRIPT_URL'])
  if (scriptUrl === undefined) {
    const stray = HOST_SCRIPT_ONLY.find((name) => (env[name] ?? '').trim() !== '')
    if (stray !== undefined) throw new ConfigError(`${stray} needs PHILO_WEB_HOST_SCRIPT_URL: it applies only to a host script`)
  }
  const own =
    externalIdp === undefined
      ? [urls.publicBaseUrl, urls.mcpUrl]
      : [...(externalIdp.audience ?? []), ...externalIdp.resource]
  const tokenResources = parseHostTokenResources(env['PHILO_WEB_HOST_TOKEN_RESOURCES'], own)
  // With no audience, Philo's API checks none: any token the issuer gives the
  // PWA's client would act there, whatever resource it was asked for.
  if (tokenResources.length > 0 && externalIdp !== undefined && externalIdp.audience === undefined) {
    throw new ConfigError(
      "PHILO_WEB_HOST_TOKEN_RESOURCES needs PHILO_OIDC_AUDIENCE: without it, a token the host script gets could act at Philo's API",
    )
  }
  return {
    scriptUrl,
    config: parseHostConfig(env['PHILO_WEB_HOST_CONFIG']),
    tokenResources,
  }
}

/**
 * Strict rather than truthy. `PHILO_TRUSTED_PROXY=flase` silently meaning "yes"
 * would decide a security question by typo, and this setting is only ever set on
 * purpose, so there is nothing to be lenient for.
 */
function parseTrustProxy(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return false
  const value = raw.trim().toLowerCase()
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw new ConfigError(`PHILO_TRUSTED_PROXY must be true or false, got ${JSON.stringify(raw)}`)
}

/**
 * Strict, like the proxy setting: a typo that left AI available would undo the
 * one thing the setting is for, without anyone noticing.
 */
function parseAiLocked(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === '' || value === 'on') return false
  if (value === 'off') return true
  throw new ConfigError(`PHILO_AI must be on or off, got ${JSON.stringify(raw)}`)
}

const MIB = 1024 * 1024
/** 1 TiB, far past any disk this runs on, and still a safe integer in bytes. */
const MAX_ATTACHMENT_LIMIT_MB = 1024 * 1024

function parseMegabytes(name: string, raw: string | undefined, fallbackBytes: number): number {
  if (raw === undefined || raw.trim() === '') return fallbackBytes
  const value = raw.trim()
  const mb = Number(value)
  if (!/^\d+$/.test(value) || mb < 1 || mb > MAX_ATTACHMENT_LIMIT_MB) {
    throw new ConfigError(`${name} must be a whole number of megabytes from 1 to ${MAX_ATTACHMENT_LIMIT_MB}, got ${JSON.stringify(raw)}`)
  }
  return mb * MIB
}

function parseAttachmentQuota(env: NodeJS.ProcessEnv): AttachmentQuota {
  return {
    leadBytes: parseMegabytes('PHILO_ATTACHMENT_LEAD_LIMIT_MB', env['PHILO_ATTACHMENT_LEAD_LIMIT_MB'], DEFAULT_ATTACHMENT_QUOTA.leadBytes),
    totalBytes: parseMegabytes('PHILO_ATTACHMENT_TOTAL_LIMIT_MB', env['PHILO_ATTACHMENT_TOTAL_LIMIT_MB'], DEFAULT_ATTACHMENT_QUOTA.totalBytes),
  }
}

function parseCount(name: string, raw: string | undefined, max: number): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < 1 || value > max) {
    throw new ConfigError(`${name} must be a whole number from 1 to ${max}, got ${JSON.stringify(raw)}`)
  }
  return value
}

/** ADR-0020. `host:port`, or `[v6]:port`; unset or empty means no receiver. */
export function parseSmtpReceiver(env: NodeJS.ProcessEnv): SmtpReceiverConfig | undefined {
  const raw = env['PHILO_SMTP_LISTEN']
  const cert = env['PHILO_SMTP_TLS_CERT'] || undefined
  const key = env['PHILO_SMTP_TLS_KEY'] || undefined
  if ((cert === undefined) !== (key === undefined)) {
    throw new ConfigError('PHILO_SMTP_TLS_CERT and PHILO_SMTP_TLS_KEY must be set together, or neither')
  }
  if (raw === undefined || raw === '') {
    if (cert !== undefined) throw new ConfigError('PHILO_SMTP_TLS_CERT needs PHILO_SMTP_LISTEN: it applies only to the receiver')
    return undefined
  }
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(raw)
  const port = match === null ? Number.NaN : Number(match[3])
  if (match === null || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`PHILO_SMTP_LISTEN must be host:port, such as 0.0.0.0:2525, got ${JSON.stringify(raw)}`)
  }
  return {
    host: match[1] ?? match[2] ?? '',
    port,
    tlsCert: cert,
    tlsKey: key,
    maxClients: parseCount('PHILO_SMTP_MAX_CLIENTS', env['PHILO_SMTP_MAX_CLIENTS'], 1000),
    senderHourly: parseCount('PHILO_SMTP_SENDER_HOURLY', env['PHILO_SMTP_SENDER_HOURLY'], 100_000),
  }
}

export type DatabaseConfig = { kind: 'sqlite' } | { kind: 'postgres'; url: string }

function parseDatabase(env: NodeJS.ProcessEnv): DatabaseConfig {
  const kind = env['PHILO_DB'] || 'sqlite'
  const url = env['PHILO_DATABASE_URL'] || undefined
  if (kind === 'sqlite') {
    // Set without PHILO_DB, the URL would be silently ignored and the data
    // written to a SQLite file instead of the database the operator named.
    if (url !== undefined) throw new ConfigError('PHILO_DATABASE_URL is set, so set PHILO_DB=postgres too (or unset the URL)')
    return { kind }
  }
  if (kind !== 'postgres') throw new ConfigError(`PHILO_DB must be sqlite or postgres, got ${JSON.stringify(kind)}`)
  if (url === undefined) throw new ConfigError('PHILO_DB=postgres needs PHILO_DATABASE_URL, such as postgres://philo@db.example.com/philo')
  if (!/^postgres(ql)?:\/\//.test(url)) throw new ConfigError('PHILO_DATABASE_URL must start with postgres:// or postgresql://')
  return { kind, url }
}

export type StorageConfig = { kind: 'fs' } | ({ kind: 's3' } & S3StoreConfig)

export type BackupConfig = { kind: 'disk'; dir: string } | { kind: 's3' }

function parseBackup(env: NodeJS.ProcessEnv, dataDir: string, storage: StorageConfig): BackupConfig {
  const kind = env['PHILO_BACKUP_TARGET']?.trim() || 'disk'
  if (kind === 'disk') return { kind, dir: resolve(env['PHILO_BACKUP_DIR']?.trim() || join(dataDir, 'backups')) }
  if (kind !== 's3') throw new ConfigError(`PHILO_BACKUP_TARGET must be disk or s3, got ${JSON.stringify(kind)}`)
  if (env['PHILO_BACKUP_DIR']) throw new ConfigError('PHILO_BACKUP_DIR only applies with PHILO_BACKUP_TARGET=disk')
  if (storage.kind !== 's3') throw new ConfigError('PHILO_BACKUP_TARGET=s3 keeps backups in the file bucket, so it needs PHILO_STORAGE=s3')
  return { kind }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (value === undefined || value === '') throw new ConfigError(`PHILO_STORAGE=s3 needs ${name}`)
  return value
}

/** `PHILO_S3_ENCRYPTION_KEY`: an SSE-C key, checked now so a wrong one fails the boot. */
function parseEncryptionKey(env: NodeJS.ProcessEnv): string | undefined {
  const key = env['PHILO_S3_ENCRYPTION_KEY']?.trim() || undefined
  if (key === undefined) return undefined
  try {
    customerKeyHeaders(key)
  } catch (error: unknown) {
    throw new ConfigError(`PHILO_S3_ENCRYPTION_KEY: ${error instanceof Error ? error.message : String(error)}`)
  }
  return key
}

function parseStorage(env: NodeJS.ProcessEnv): StorageConfig {
  const kind = env['PHILO_STORAGE'] || 'fs'
  if (kind === 'fs') {
    // Set without PHILO_STORAGE, the bucket would be silently ignored and
    // files written to the data dir instead.
    if (env['PHILO_S3_BUCKET']) throw new ConfigError('PHILO_S3_BUCKET is set, so set PHILO_STORAGE=s3 too (or unset it)')
    // Files on disk are not encrypted with it; set alone, it would promise what is not done.
    if (env['PHILO_S3_ENCRYPTION_KEY']) {
      throw new ConfigError('PHILO_S3_ENCRYPTION_KEY only applies with PHILO_STORAGE=s3')
    }
    return { kind }
  }
  if (kind !== 's3') throw new ConfigError(`PHILO_STORAGE must be fs or s3, got ${JSON.stringify(kind)}`)
  const bucket = required(env, 'PHILO_S3_BUCKET')
  const region = env['PHILO_S3_REGION']?.trim() || 'us-east-1'
  const rawEndpoint = env['PHILO_S3_ENDPOINT']?.trim() || undefined
  const endpoint = rawEndpoint === undefined ? awsS3Endpoint(region) : new URL(parseUrl('PHILO_S3_ENDPOINT', rawEndpoint)).origin
  const rawPathStyle = env['PHILO_S3_PATH_STYLE']?.trim().toLowerCase() || undefined
  let pathStyle: boolean
  if (rawPathStyle === undefined) pathStyle = rawEndpoint !== undefined
  else if (rawPathStyle === 'true' || rawPathStyle === '1') pathStyle = true
  else if (rawPathStyle === 'false' || rawPathStyle === '0') pathStyle = false
  else throw new ConfigError(`PHILO_S3_PATH_STYLE must be true or false, got ${JSON.stringify(env['PHILO_S3_PATH_STYLE'])}`)
  const rawPrefix = env['PHILO_S3_PREFIX']?.trim() ?? ''
  const trimmed = rawPrefix.replace(/^\/+/, '')
  const prefix = trimmed === '' || trimmed.endsWith('/') ? trimmed : `${trimmed}/`
  return {
    kind,
    bucket,
    region,
    endpoint,
    pathStyle,
    accessKeyId: required(env, 'PHILO_S3_ACCESS_KEY_ID'),
    secretAccessKey: required(env, 'PHILO_S3_SECRET_ACCESS_KEY'),
    prefix,
    encryptionKey: parseEncryptionKey(env),
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parsePort(env['PHILO_PORT'])
  // An empty value counts as unset — `-e PHILO_DATA_DIR=` or an unexpanded
  // compose variable must not silently park state in the working directory.
  const dataDir = env['PHILO_DATA_DIR'] || DEFAULT_DATA_DIR
  const publicBaseUrl = parsePublicBaseUrl(env['PHILO_PUBLIC_BASE_URL'], port)
  const mcpUrl = parseOptionalUrl('PHILO_MCP_URL', env['PHILO_MCP_URL'], `${publicBaseUrl}/mcp`)
  const externalIdp = parseExternalIdp(env)
  const storage = parseStorage(env)
  return {
    port,
    dataDir: resolve(dataDir),
    database: parseDatabase(env),
    storage,
    backup: parseBackup(env, resolve(dataDir), storage),
    updateCheck: (env['PHILO_UPDATE_CHECK'] ?? '').trim().toLowerCase() !== 'off',
    aiLocked: parseAiLocked(env['PHILO_AI']),
    publicBaseUrl,
    trustProxy: parseTrustProxy(env['PHILO_TRUSTED_PROXY']),
    appUrl: parseOptionalUrl('PHILO_APP_URL', env['PHILO_APP_URL'], publicBaseUrl),
    mcpUrl,
    externalIdp,
    webConnectOrigins: parseOriginList('PHILO_WEB_CONNECT_ORIGINS', env['PHILO_WEB_CONNECT_ORIGINS']),
    webHost: parseWebHost(env, { publicBaseUrl, mcpUrl }, externalIdp),
    webAssetOrigins: parseAssetOrigins(env['PHILO_WEB_ASSET_ORIGINS']),
    attachmentQuota: parseAttachmentQuota(env),
    smtpReceiver: parseSmtpReceiver(env),
  }
}

/**
 * Settings that load but are probably not what the operator meant, for boot
 * to print. Each is legal on purpose, so it warns rather than refusing.
 */
/** The operator's web addresses: the single tenant's, on a self-hosted instance — ADR-0029. */
export function tenantUrlsOf(config: Pick<Config, 'publicBaseUrl' | 'appUrl' | 'mcpUrl'>): {
  publicBaseUrl: string
  appUrl: string
  mcpUrl: string
} {
  return { publicBaseUrl: config.publicBaseUrl, appUrl: config.appUrl, mcpUrl: config.mcpUrl }
}

export function configWarnings(config: Pick<Config, 'externalIdp'>): string[] {
  const warnings: string[] = []
  const idp = config.externalIdp
  // Legal for an IdP that refuses the admin scope to the PWA's client — but
  // the PWA's token is the IdP's whole answer for the person (ADR-0012), so
  // every PWA sign-in then demotes its person to user.
  if (idp?.roles !== undefined && !idp.scope.split(' ').includes(idp.roles.adminScope)) {
    warnings.push(
      `PHILO_OIDC_SCOPE does not ask for ${idp.roles.adminScope}, so every PWA sign-in demotes its person to user ` +
        'and no admin survives one. Add it unless the provider refuses it to this client on purpose.',
    )
  }
  return warnings
}
