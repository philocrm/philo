import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
} from '@modelcontextprotocol/server'
import { EVENTS_STREAM_METHOD } from '@modelcontextprotocol/server/ext/events'
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import {
  ApiError,
  createPhiloClient,
  isUnauthorized,
  MAX_ATTACHMENT_BYTES,
  type FetchLike,
  type Principal,
  type Role,
} from '@philo/sdk'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { createServerCardRoutes } from './server-card.ts'
import { shippedSkills, skillsFailed } from './skills.ts'
import { EventStreams, streamed } from './streams.ts'
import { createMcpServer, type Serving } from './tools.ts'

export { AI_CATALOG_PATH } from './server-card.ts'
export { shippedSkills } from './skills.ts'

/**
 * Ceiling on a request body: one attachment at the API's own limit, base64'd
 * for `add_lead_attachment`, plus room for the JSON-RPC around it. Only an
 * authenticated caller gets this far — the token is checked before the body is
 * read — so an anonymous one cannot make the server buffer it.
 */
export const MAX_MCP_BODY_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 64 * 1024

/**
 * Large request bodies buffered at once. Any tool call may carry an
 * attachment, and which one it is is only known once the body has been read,
 * so a body claims a slot as soon as it is known to be large, and keeps it
 * until its call is answered.
 */
export const MAX_CONCURRENT_MCP_BODIES = 2

/**
 * Up to this much of a body is read without a slot — the limit the rest of
 * the API reads every body under, ungated. So an agent's parallel tool calls,
 * which are small, never refuse each other, however closely they arrive.
 */
export const SMALL_MCP_BODY_BYTES = 64 * 1024

export const MCP_PATH = '/mcp'

interface McpEnv {
  Variables: { principal: Principal }
}

/** RFC 9728 §3.1: the resource's path, appended to the well-known prefix. */
export const PROTECTED_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`

export interface McpAppOptions {
  /** Where the API is, e.g. `https://philo.example.com`. */
  apiBaseUrl: string
  /**
   * This endpoint's externally reachable URL — the RFC 8707 resource a
   * connector's token is issued for, and what its metadata names.
   */
  publicUrl: string
  /**
   * How the SDK reaches the API. Unset means the network; apps/standalone
   * passes the server's own `fetch`, so the call stays in-process while going
   * through exactly the HTTP handling a remote one would.
   */
  fetch?: FetchLike | undefined
  /**
   * The skills to serve (ADR-0025). Unset means the ones in `skills/`,
   * read once; null serves none.
   */
  skills?: SkillsExtension | Promise<SkillsExtension> | null | undefined
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  // The scheme is case-insensitive per RFC 7235; the credential is not.
  return /^bearer\s+(\S+)$/i.exec(header.trim())?.[1]
}

/** Content-Length, when it is what frames the body. */
function declaredLength(c: Context): number | undefined {
  if (c.req.header('transfer-encoding') !== undefined) return undefined
  const raw = c.req.header('content-length')
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined
}

/**
 * The whole body, counted as it arrives rather than trusting Content-Length.
 * Once it passes `SMALL_MCP_BODY_BYTES` it needs a slot from `claim` to go on;
 * without one, or past `MAX_MCP_BODY_BYTES`, reading stops at that chunk.
 * Bytes land in one growing buffer so a chunked body under the cap cannot pin a
 * separate heap object per chunk until the stream ends.
 */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  claim: () => boolean,
): Promise<Uint8Array | 'busy' | 'too_large'> {
  if (body === null) return new Uint8Array(0)
  const reader = body.getReader()
  let buf = Buffer.alloc(0)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const next = size + value.byteLength
    if (next > MAX_MCP_BODY_BYTES) return 'too_large'
    if (next > SMALL_MCP_BODY_BYTES && !claim()) return 'busy'
    if (buf.byteLength < next) {
      const grown = Buffer.allocUnsafe(
        Math.min(MAX_MCP_BODY_BYTES, Math.max(next, buf.byteLength * 2 || next)),
      )
      if (size > 0) buf.copy(grown, 0, 0, size)
      buf = grown
    }
    buf.set(value, size)
    size = next
  }
  return size === buf.byteLength ? buf : buf.subarray(0, size)
}

/** Declared larger than may be read without a slot. */
function declaredLarge(c: Context): boolean {
  const declared = declaredLength(c)
  return declared !== undefined && declared > SMALL_MCP_BODY_BYTES
}

/**
 * For a refusal sent before the body is read. A socket's body is left for
 * `@hono/node-server` to drain once the answer is out — cancelling it would
 * close the connection first — and any other stream is cancelled.
 */
function discardUnreadBody(c: Context): void {
  const env = c.env as { incoming?: unknown } | undefined
  if (env?.incoming !== undefined) return
  c.req.raw.body?.cancel().catch(() => {})
}

class BodySlots {
  readonly #limit: number
  #held = 0

  constructor(limit: number) {
    this.#limit = limit
  }

  get full(): boolean {
    return this.#held >= this.#limit
  }

  tryAcquire(): boolean {
    if (this.full) return false
    this.#held += 1
    return true
  }

  release(): void {
    this.#held = Math.max(0, this.#held - 1)
  }
}

function isEventStream(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'method' in body && body.method === EVENTS_STREAM_METHOD
}

function busy(c: Context) {
  discardUnreadBody(c)
  return c.json({ error: 'attachment_upload_busy' }, 429)
}

function tooLarge(c: Context) {
  discardUnreadBody(c)
  return c.json({ error: 'payload_too_large' }, 413)
}

/**
 * The agent UI — DESIGN.md (MCP surface), ADR-0006. An MCP server over
 * streamable HTTP that holds no credential and no data of its own: each
 * request's bearer token is forwarded to the API through the SDK, so the API
 * decides what the caller may do and records the caller on the timeline.
 *
 * Stateless: a server is built per request and closed with it. Both protocol
 * revisions are served — 2026-07-28 through the SDK's handler, 2025-11-25
 * through a transport with no session id — from the one factory, so the two
 * cannot drift apart. JSON responses rather than SSE, and `GET` refused:
 * the one thing that streams is `events/stream` (ADR-0043), a POST of its own.
 */
export function createMcpApp(options: McpAppOptions): Hono<McpEnv> {
  const app = new Hono<McpEnv>()
  const bodySlots = new BodySlots(MAX_CONCURRENT_MCP_BODIES)
  const streams = new EventStreams()
  const resourceMetadataUrl = `${new URL(options.publicUrl).origin}${PROTECTED_RESOURCE_METADATA_PATH}`
  const client = (token?: string) =>
    createPhiloClient({ baseUrl: options.apiBaseUrl, fetch: options.fetch, accessToken: () => token })

  /** RFC 6750 §3 with the RFC 9728 §5.1 hint that sends a client to discovery. */
  const challenge = (invalidToken: boolean) =>
    [
      'Bearer realm="philo"',
      ...(invalidToken ? ['error="invalid_token"'] : []),
      `resource_metadata="${resourceMetadataUrl}"`,
    ].join(', ')

  // Read by clients with no credential yet. The authorization server is
  // whatever issues the API's tokens — the built-in IdP or an external one —
  // so it is asked of the API rather than configured twice.
  app.use(PROTECTED_RESOURCE_METADATA_PATH, cors())
  app.get(PROTECTED_RESOURCE_METADATA_PATH, async (c) => {
    const { issuer, agentScope } = await client().auth.config()
    return c.json({
      resource: options.publicUrl,
      authorization_servers: [issuer],
      // What the API says agents ask for — ADR-0012's user scope with an
      // external IdP — and the built-in IdP's `mcp` when it says nothing.
      scopes_supported: agentScope === undefined ? ['mcp'] : agentScope.split(' '),
      bearer_methods_supported: ['header'],
      resource_name: 'Philo',
    })
  })

  app.route('/', createServerCardRoutes(options.publicUrl, MCP_PATH))

  // Tool results carry lead data, so they must not sit in a shared cache — and
  // the 401 must not either, or a rotated key's refusal outlives the rotation.
  app.use(MCP_PATH, async (c, next) => {
    await next()
    c.res.headers.set('Cache-Control', 'no-store')
  })

  /**
   * Checked before any MCP handling, so a dead token is an HTTP 401 the
   * client's OAuth machinery acts on — not a tool error inside a 200 — and
   * before the body limit, so nothing is read for a caller without one.
   */
  const authenticate: MiddlewareHandler<McpEnv> = async (c, next) => {
    const token = bearerToken(c.req.header('authorization'))
    if (token === undefined) {
      c.header('WWW-Authenticate', challenge(false))
      return c.json({ error: 'unauthorized' }, 401)
    }
    // A body declared large is refused before the token round trip, the
    // first thing here that waits, so none of it is taken in while every slot
    // is held. The slot itself is claimed only once the token checks out.
    if (bodySlots.full && declaredLarge(c)) return busy(c)
    let principal: Principal
    try {
      principal = await client(token).auth.principal()
    } catch (error) {
      if (isUnauthorized(error)) {
        c.header('WWW-Authenticate', challenge(true))
        return c.json({ error: 'unauthorized' }, 401)
      }
      // A token the API knows but will not serve at all — passed through as
      // the API said it, so a client can see why. A challenge naming the
      // scope it lacks keeps its header, with the hint to discovery added.
      if (error instanceof ApiError && error.status === 403) {
        if (error.challenge !== undefined) {
          c.header('WWW-Authenticate', `${error.challenge}, resource_metadata="${resourceMetadataUrl}"`)
        }
        return c.json({ error: error.code === '' ? 'forbidden' : error.code }, 403)
      }
      throw error
    }
    c.set('principal', principal)
    return next()
  }

  const skills: Promise<SkillsExtension | undefined> =
    options.skills === undefined ? shippedSkills() : Promise.resolve(options.skills ?? undefined).catch(skillsFailed)

  /** One server per request, bound to the caller's token and the role the API reported for it. */
  const serverFor = async (auth: AuthInfo | undefined, revision: Serving['revision']) => {
    const role = auth?.extra?.['role'] as Role | undefined
    if (auth === undefined || role === undefined) throw new Error('an MCP server needs an authenticated caller')
    const onCredentialEnded = auth.extra?.['endStream'] as (() => void) | undefined
    const appUrl = auth.extra?.['appUrl'] as string | undefined
    return createMcpServer(client(auth.token), role, await skills, { revision, onCredentialEnded, appUrl })
  }

  // 2026-07-28 traffic. Every answer is one JSON body but an event stream's.
  // Its own body limit is ours: the body has been read and bounded by then.
  const modern = createMcpHandler(({ authInfo }) => serverFor(authInfo, 'modern'), {
    legacy: 'reject',
    responseMode: 'json',
    maxRequestBodySize: MAX_MCP_BODY_BYTES,
  })

  /**
   * 2025-era traffic, served as before the SDK knew the later revision: a
   * server and a transport per request, closed with it. No
   * `sessionIdGenerator`, which is what puts the transport in stateless mode.
   */
  const legacy = async (request: Request, auth: AuthInfo, parsedBody: unknown) => {
    const server = await serverFor(auth, 'legacy')
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    await server.connect(transport)
    try {
      return await transport.handleRequest(request, parsedBody === undefined ? {} : { parsedBody })
    } finally {
      await server.close()
    }
  }

  app.post(MCP_PATH, authenticate, async (c) => {
    const declared = declaredLength(c)
    if (declared !== undefined && declared > MAX_MCP_BODY_BYTES) return tooLarge(c)
    let holding = false
    const claim = () => {
      if (!holding) holding = bodySlots.tryAcquire()
      return holding
    }
    try {
      if (declaredLarge(c) && !claim()) return busy(c)
      const body = await readBody(c.req.raw.body, claim)
      if (body === 'too_large') return c.json({ error: 'payload_too_large' }, 413)
      if (body === 'busy') return c.json({ error: 'attachment_upload_busy' }, 429)
      const request = new Request(c.req.raw, { body, duplex: 'half' } as RequestInit)
      // Checked by `authenticate`; the role is what the API reported for the
      // token, and what tools/list shows.
      const auth: AuthInfo = {
        token: bearerToken(c.req.header('authorization')) ?? '',
        clientId: '',
        scopes: [],
        extra: { role: c.get('principal').role, appUrl: c.get('principal').appUrl },
      }
      // Parsed once here for both the routing and the leg that answers. A body
      // that is not JSON is 2025-era by the SDK's own routing, and that leg
      // answers it with the parse error.
      let parsedBody: unknown
      try {
        parsedBody = JSON.parse(new TextDecoder().decode(body))
      } catch {
        return await legacy(request, auth, undefined)
      }
      if (await isLegacyRequest(request, parsedBody, { maxRequestBodySize: MAX_MCP_BODY_BYTES })) {
        return await legacy(request, auth, parsedBody)
      }
      if (!isEventStream(parsedBody)) return await modern.fetch(request, { authInfo: auth, parsedBody })
      const release = streams.acquire(c.get('principal').user.id)
      if (release === undefined) return c.json({ error: 'too_many_requests' }, 429)
      const ended = new AbortController()
      const extra = { ...auth.extra, endStream: () => ended.abort() }
      return await streamed(() => modern.fetch(request, { authInfo: { ...auth, extra }, parsedBody }), ended.signal, release)
    } finally {
      if (holding) bodySlots.release()
    }
  })

  app.all(MCP_PATH, (c) => {
    c.header('Allow', 'POST')
    return c.json({ error: 'method_not_allowed' }, 405)
  })

  return app
}
