import type { ChannelDriver } from '@philo/contracts'
import type { ModelProvider } from '@philo/contracts'
import type { SQL } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { BLOB_DIRNAME, FsBlobStore } from '../../src/blobs/fs-store.ts'
import type { BlobStore } from '@philo/contracts'
import { SingleTenantProvider, type PhiloTenantContext } from '../../src/tenancy/single-tenant.ts'
import type { ConversionTuning } from '../../src/conversions/dispatch.ts'
import { serve, type ServerType } from '@hono/node-server'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../src/app.ts'
import type { WebHostConfig } from '../../src/config.ts'
import { createFirstUser } from '../../src/auth/credentials.ts'
import type { ExternalIdp } from '../../src/auth/external-idp.ts'
import { hashPassword } from '../../src/auth/password.ts'
import type { AuthTuning } from '../../src/auth/routes.ts'
import { closeDatabase, openDatabase, type Db } from '../../src/db/index.ts'
import { DB_KIND } from '../../src/db/kind.ts'
import { openPostgres, postgresBusy } from '../../src/db/pg/index.ts'
import { createTestDatabase, dropTestDatabases } from './postgres.ts'
import { intakeForms, users } from '../../src/db/schema.ts'
import {
  writeEmailSettings,
  DEFAULT_EMAIL_SETTINGS,
  type EmailSettings,
} from '../../src/email/settings.ts'
import type { RetryTuning } from '../../src/email/retry.ts'
import type { EmailSenderFactory, OutgoingEmail } from '../../src/email/transport.ts'
import type { ChangeFeed } from '../../src/events/feed.ts'
import type { DeliveryTuning } from '../../src/webhooks/deliver.ts'
import type { IntakeTuning } from '../../src/intake/routes.ts'
import type { CreatedLead } from '../../src/notify.ts'
import { FIRST_PARTY_CLIENT_ID } from '../../src/oauth/first-party.ts'
import type { SigningKey } from '../../src/oauth/signing-key.ts'
import { issueTokens, MCP_SCOPE } from '../../src/oauth/tokens.ts'
import type { LiveFeed, LiveTuning } from '../../src/push/live.ts'

export interface TestApp {
  app: ReturnType<typeof createApp>
  db: Db
  /** The file store: the filesystem one under `dataDir`, as boot makes it, unless a test passed its own. */
  blobs: BlobStore
  /** The one tenant, as converted services take it — ADR-0028. */
  tenant: PhiloTenantContext
  dataDir: string
  vapidPublicKey: string
  signingKey: SigningKey
  /** The form key seeded on first boot, read once the database opened. */
  defaultFormKey: string
  /** `PHILO_DATA_DIR` and, on Postgres, the database settings — for running Philo against this app's state. */
  env: Record<string, string>
}

const dataDirs: string[] = []
const openDbs: Db[] = []

/**
 * A fresh database for one test app: a SQLite file in `dataDir`, or — with
 * PHILO_DB=postgres — a Postgres database copied from the migrated template
 * (./postgres.ts).
 */
export async function openTestDatabase(dataDir: string): Promise<{ db: Db; env: Record<string, string> }> {
  const env = await testDatabaseEnv(dataDir)
  const url = env['PHILO_DATABASE_URL']
  const db = url === undefined ? openDatabase(dataDir) : await openPostgres(url)
  openDbs.push(db)
  return { db, env }
}

/**
 * Lets work a request started in the background — a send, a publish — run to
 * its end. On SQLite every query finishes in the tick it is made, so a few
 * turns of the event loop are enough. A Postgres query waits on the network,
 * so on Postgres this also waits until no query has been out for several
 * turns in a row (two seconds at most). Never uses timers, so it works under
 * fake ones.
 */
export async function settle(db?: Db): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
  if (DB_KIND !== 'postgres') return
  const dbs = db === undefined ? openDbs : [db]
  const deadline = process.hrtime.bigint() + 2_000_000_000n
  let quiet = 0
  while (quiet < 20 && process.hrtime.bigint() < deadline) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = dbs.some((open) => postgresBusy(open)) ? 0 : quiet + 1
  }
}

/** Rows of a hand-written query, on either database — for checks no table object can express. */
export async function rawRows<T>(db: Db, query: SQL): Promise<T[]> {
  if (DB_KIND === 'postgres') return (await (db as unknown as NodePgDatabase).execute(query)).rows as T[]
  return db.all<T>(query)
}

/**
 * The environment that points a process at a fresh database in `dataDir` —
 * for tests that boot or run Philo from its config. On Postgres the database
 * is a new copy of the template, dropped by `cleanupTestApps`.
 */
export async function testDatabaseEnv(dataDir: string): Promise<Record<string, string>> {
  // Tests never ask GitHub for releases — ADR-0039.
  const base = { PHILO_DATA_DIR: dataDir, PHILO_UPDATE_CHECK: 'off' }
  if (DB_KIND !== 'postgres') return base
  return { ...base, PHILO_DB: 'postgres', PHILO_DATABASE_URL: await createTestDatabase() }
}

/** Call from `afterEach`: closes databases and removes the temp directories. */
export async function cleanupTestApps(): Promise<void> {
  for (const db of openDbs.splice(0)) await closeDatabase(db)
  if (DB_KIND === 'postgres') await dropTestDatabases()
  for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/**
 * Throttle delays shrunk to ~nothing. The curve is unit-tested directly; making
 * the route tests sleep the production seconds would buy nothing.
 */
const FAST_THROTTLE = { baseDelayMs: 1, maxDelayMs: 2 }

/** The issuer and API origin in tests, mirroring the config default. */
export const TEST_PUBLIC_BASE_URL = 'http://localhost:3000'

/** What `{{lead_url}}` resolves against: where the PWA is served. */
export const TEST_APP_URL = 'http://localhost:3000'

export async function createTestApp(
  options: {
    publicBaseUrl?: string
    appUrl?: string
    mcpUrl?: string
    externalIdp?: ExternalIdp | undefined
    authTuning?: AuthTuning
    intakeTuning?: IntakeTuning | undefined
    onLeadCreated?: ((lead: CreatedLead) => void) | undefined
    createEmailSender?: EmailSenderFactory | undefined
    modelProvider?: ModelProvider | undefined
    modelFetch?: typeof fetch | undefined
    aiLocked?: boolean | undefined
    channels?: ReadonlyMap<string, ChannelDriver> | undefined
    channelFetch?: typeof fetch | undefined
    channelDelivery?: import('../../src/webhooks/deliver.ts').DeliveryTuning | undefined
    calendarTuning?: import('../../src/bookings/caldav.ts').CalendarTuning | undefined
    backupTarget?: import('../../src/backups/target.ts').BackupTarget | undefined
    trustProxy?: boolean
    liveFeed?: LiveFeed | undefined
    liveTuning?: LiveTuning | undefined
    changeFeed?: ChangeFeed | undefined
    webhookTuning?: DeliveryTuning | undefined
    agentEventTuning?: import('../../src/agent-events/subscriptions.ts').AgentEventTuning | undefined
    conversionTuning?: ConversionTuning | undefined
    webHost?: WebHostConfig | undefined
    emailRetry?: RetryTuning | undefined
    /** Overrides the filesystem store, e.g. with an S3 one. */
    blobStore?: BlobStore | undefined
  } = {},
): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'philo-app-'))
  dataDirs.push(dataDir)
  const { db, env } = await openTestDatabase(dataDir)
  const tuning = options.authTuning ?? {}
  const publicBaseUrl = options.publicBaseUrl ?? TEST_PUBLIC_BASE_URL
  const blobs = options.blobStore ?? new FsBlobStore(join(dataDir, BLOB_DIRNAME))
  const tenant = (await SingleTenantProvider.open(db, blobs, {
      dataDir,
      feed: options.changeFeed,
      live: options.liveFeed,
      urls: {
        publicBaseUrl,
        appUrl: options.appUrl ?? TEST_APP_URL,
        mcpUrl: options.mcpUrl ?? `${publicBaseUrl}/mcp`,
      },
    })).resolve()
  const vapidPublicKey = tenant.keys.vapid.keys.publicKey
  const signingKey = tenant.keys.signing
  const app = createApp({
    tenant,
    externalIdp: options.externalIdp,
    trustProxy: options.trustProxy ?? false,
    authTuning: { ...tuning, throttle: { ...FAST_THROTTLE, ...tuning.throttle } },
    intakeTuning: options.intakeTuning,
    onLeadCreated: options.onLeadCreated,
    createEmailSender: options.createEmailSender,
    modelProvider: options.modelProvider,
    modelFetch: options.modelFetch,
    aiLocked: options.aiLocked,
    channels: options.channels,
    channelFetch: options.channelFetch,
    channelDelivery: options.channelDelivery,
    calendarTuning: options.calendarTuning,
    backupTarget: options.backupTarget,
    liveTuning: options.liveTuning,
    webhookTuning: options.webhookTuning,
    agentEventTuning: options.agentEventTuning,
    conversionTuning: options.conversionTuning,
    webHost: options.webHost,
    emailRetry: options.emailRetry,
  })
  const [form] = await db.select({ formKey: intakeForms.formKey }).from(intakeForms).limit(1)
  if (form === undefined) throw new Error('no intake form was seeded')
  return { app, db, blobs, tenant, dataDir, vapidPublicKey, signingKey, defaultFormKey: form.formKey, env }
}

/** Enough stored settings for `isEmailConfigured` to be true. */
export const TEST_EMAIL_SETTINGS: EmailSettings = {
  ...DEFAULT_EMAIL_SETTINGS,
  smtpHost: 'smtp.example.com',
  smtpUsername: 'apikey',
  smtpPassword: 'secret-token',
  fromName: 'Example Co',
  fromAddress: 'no-reply@example.com',
  replyTo: 'hello@example.com',
  businessName: 'Example Co',
}

export async function configureEmail(testApp: TestApp, overrides: Partial<EmailSettings> = {}): Promise<EmailSettings> {
  const config = { ...TEST_EMAIL_SETTINGS, ...overrides }
  await writeEmailSettings(testApp.tenant, config)
  return config
}

export interface RecordingSender {
  sent: OutgoingEmail[]
  factory: EmailSenderFactory
}

/**
 * A sender that records instead of connecting.
 *
 * `failOn` makes a send reject outright, which is how the failure-isolation
 * cases are built. `rejectRecipient` models the subtler one: SMTP answers RCPT
 * per address, so a server can take one recipient, refuse another, and report
 * the whole thing as sent.
 */
export function recordingSender(
  options: {
    failOn?: (email: OutgoingEmail) => boolean
    rejectRecipient?: (address: string) => boolean
  } = {},
): RecordingSender {
  const sent: OutgoingEmail[] = []
  return {
    sent,
    factory: () => async (email) => {
      if (options.failOn?.(email) === true) throw new Error('smtp refused the message')
      sent.push(email)
      return { accepted: email.to.filter((address) => options.rejectRecipient?.(address) !== true) }
    },
  }
}

/**
 * Serves the app on a real socket and hands back its base URL.
 *
 * `app.request()` has no socket behind it, so the peer address is unknown — and
 * `PHILO_TRUSTED_PROXY` deliberately refuses to believe `X-Forwarded-For` without
 * a private peer vouching for it. Testing that path at all therefore needs a real
 * listener, where the peer is loopback exactly as it is behind a real proxy.
 */
export async function withServer<T>(
  testApp: TestApp,
  body: (baseUrl: string) => Promise<T>,
): Promise<T> {
  // Port 0 is only resolved once the socket is listening, so the callback is
  // what has the answer — `server.address()` is still null when serve() returns.
  const { server, port } = await new Promise<{ server: ServerType; port: number }>((resolve) => {
    const started = serve({ fetch: testApp.app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({ server: started, port: info.port })
    })
  })
  try {
    return await body(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** The form key seeded on first boot — what a fresh instance actually serves. */
export function defaultFormKey(testApp: TestApp): string {
  return testApp.defaultFormKey
}

/** An extra form, for the CORS cases the wide-open seeded default cannot show. */
export async function createIntakeForm(
  testApp: TestApp,
  formKey: string,
  origins: string[],
  name = 'Careers',
): Promise<string> {
  await testApp.db
    .insert(intakeForms)
    .values({ name, formKey, allowedOrigins: JSON.stringify(origins) })
  return formKey
}

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }
}

export const ADMIN_EMAIL = 'admin@example.com'
export const ADMIN_PASSWORD = 'correct-horse-battery-staple'

/**
 * Creates the operator account directly, as first-boot setup would, and
 * returns an `Authorization` header value for an operator token — what the PWA
 * holds after signing in. The dialog that does this for real is covered in
 * oauth.test.ts.
 */
export async function setupAdmin(
  testApp: TestApp,
  email = ADMIN_EMAIL,
  password = ADMIN_PASSWORD,
): Promise<string> {
  const user = await createFirstUser(testApp.tenant, { email, passwordHash: await hashPassword(password), name: 'Admin' })
  if (user === undefined) throw new Error('setup failed: an account already exists')
  return operatorAuth(testApp, user.id)
}

/**
 * Another person on the instance, with a role — ADR-0012. Inserted directly;
 * the password is unusable, since tests sign them in with `operatorAuth`.
 */
export async function createPerson(
  testApp: TestApp,
  options: { email?: string; name?: string; role?: 'user' | 'admin' | null } = {},
): Promise<number> {
  const [row] = await testApp.db
    .insert(users)
    .values({
      email: options.email ?? 'user@example.com',
      name: options.name ?? 'User',
      passwordHash: 'unusable',
      role: options.role === undefined ? 'user' : options.role,
    })
    .returning({ id: users.id })
  return row!.id
}

/** A fresh operator token for an existing account. */
export async function operatorAuth(testApp: TestApp, userId: number): Promise<string> {
  const { accessToken } = await issueTokens(testApp.tenant, {
    clientId: FIRST_PARTY_CLIENT_ID,
    userId,
    resource: null,
    scope: 'openid operator',
  })
  return `Bearer ${accessToken}`
}

/**
 * An agent token from a dynamically registered connector — the same authority
 * as an API key. Registers the client row the token references.
 */
export async function agentAuth(testApp: TestApp, userId: number): Promise<{ authorization: string; clientId: string }> {
  const res = await testApp.app.request(
    '/oauth/register',
    jsonPost({ redirect_uris: ['https://client.example.com/cb'], token_endpoint_auth_method: 'none' }),
  )
  const { client_id: clientId } = (await res.json()) as { client_id: string }
  const { accessToken } = await issueTokens(testApp.tenant, { clientId, userId, resource: null, scope: MCP_SCOPE })
  return { authorization: `Bearer ${accessToken}`, clientId }
}
