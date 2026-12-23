import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configWarnings, loadConfig } from '../src/config.ts'
import { DEFAULT_ATTACHMENT_QUOTA } from '../src/leads/attachments.ts'

describe('loadConfig', () => {
  it('applies defaults when nothing is set', () => {
    const config = loadConfig({})
    expect(config.port).toBe(3000)
    expect(config.dataDir).toBe(resolve('data'))
    expect(config.publicBaseUrl).toBe('http://localhost:3000')
  })

  it('reads every env var', () => {
    const config = loadConfig({
      PHILO_PORT: '8080',
      PHILO_DATA_DIR: '/srv/philo-data',
      PHILO_DB: 'postgres',
      PHILO_DATABASE_URL: 'postgres://philo:secret@db.example.com/philo',
      PHILO_PUBLIC_BASE_URL: 'https://crm.example.com',
      PHILO_TRUSTED_PROXY: 'true',
      PHILO_APP_URL: 'https://app.example.com/',
      PHILO_MCP_URL: 'https://agents.example.com/mcp',
      PHILO_OIDC_ISSUER: 'https://idp.example.com/realms/philo',
      PHILO_OIDC_AUDIENCE: 'philo-api',
      PHILO_OIDC_CLIENT_ID: 'philo-web',
      PHILO_OIDC_AGENT_CLIENT_IDS: ' connector-a, ,connector-b,philo-web',
      PHILO_OIDC_SCOPE: ' openid  email profile offline_access crm:user crm:admin',
      PHILO_OIDC_RESOURCE: ' https://crm.example.com/api, ,https://agents.example.com/mcp',
      PHILO_OIDC_USER_SCOPE: ' crm:user ',
      PHILO_OIDC_ADMIN_SCOPE: 'crm:admin',
      PHILO_OIDC_AGENT_SCOPE: ' crm:user  offline_access ',
      PHILO_WEB_CONNECT_ORIGINS: ' https://token.example-apis.com, ,https://revoke.example.net/',
      PHILO_ATTACHMENT_LEAD_LIMIT_MB: ' 50 ',
      PHILO_ATTACHMENT_TOTAL_LIMIT_MB: '2048',
    })
    expect(config).toEqual({
      port: 8080,
      dataDir: '/srv/philo-data',
      database: { kind: 'postgres', url: 'postgres://philo:secret@db.example.com/philo' },
      publicBaseUrl: 'https://crm.example.com',
      trustProxy: true,
      appUrl: 'https://app.example.com',
      mcpUrl: 'https://agents.example.com/mcp',
      externalIdp: {
        issuer: 'https://idp.example.com/realms/philo',
        audience: ['philo-api'],
        clientId: 'philo-web',
        // Trimmed, blanks dropped, and the operator's own client never doubles as an agent.
        agentClientIds: ['connector-a', 'connector-b'],
        // Whitespace collapsed; resource indicators kept exactly as written, blanks dropped.
        scope: 'openid email profile offline_access crm:user crm:admin',
        resource: ['https://crm.example.com/api', 'https://agents.example.com/mcp'],
        roles: { userScope: 'crm:user', adminScope: 'crm:admin' },
        agentScope: 'crm:user offline_access',
      },
      // Trimmed, blanks dropped, and normalized to the bare origin.
      webConnectOrigins: ['https://token.example-apis.com', 'https://revoke.example.net'],
      webHost: { scriptUrl: undefined, config: {}, tokenResources: [] },
      webAssetOrigins: [],
      attachmentQuota: { leadBytes: 50 * 1024 * 1024, totalBytes: 2048 * 1024 * 1024 },
      smtpReceiver: undefined,
      storage: { kind: 'fs' },
      backup: { kind: 'disk', dir: '/srv/philo-data/backups' },
      updateCheck: true,
      aiLocked: false,
    })
  })

  it('locks AI off only when PHILO_AI is off, and refuses anything unclear (ADR-0033)', () => {
    for (const on of [undefined, '', 'on', ' ON ']) expect(loadConfig({ PHILO_AI: on }).aiLocked).toBe(false)
    for (const off of ['off', ' Off ']) expect(loadConfig({ PHILO_AI: off }).aiLocked).toBe(true)
    for (const unclear of ['of', 'false', '0', 'no']) expect(() => loadConfig({ PHILO_AI: unclear })).toThrow(/PHILO_AI/)
  })

  it('runs the SMTP receiver only when PHILO_SMTP_LISTEN is set (ADR-0020)', () => {
    expect(loadConfig({}).smtpReceiver).toBeUndefined()
    expect(loadConfig({ PHILO_SMTP_LISTEN: '' }).smtpReceiver).toBeUndefined()
    expect(loadConfig({ PHILO_SMTP_LISTEN: '0.0.0.0:2525', PHILO_SMTP_SENDER_HOURLY: '5' }).smtpReceiver).toEqual({
      host: '0.0.0.0',
      port: 2525,
      tlsCert: undefined,
      tlsKey: undefined,
      maxClients: undefined,
      senderHourly: 5,
    })
    expect(loadConfig({ PHILO_SMTP_LISTEN: '[::]:25' }).smtpReceiver?.host).toBe('::')
  })

  it.each(['2525', 'host:', 'host:70000', ':25'])('refuses PHILO_SMTP_LISTEN %j', (raw) => {
    expect(() => loadConfig({ PHILO_SMTP_LISTEN: raw })).toThrow(/PHILO_SMTP_LISTEN/)
  })

  it('takes the receiver certificate and key together, and only with the listener', () => {
    expect(() => loadConfig({ PHILO_SMTP_LISTEN: '0.0.0.0:2525', PHILO_SMTP_TLS_CERT: '/c.pem' })).toThrow(/together/)
    expect(() => loadConfig({ PHILO_SMTP_TLS_CERT: '/c.pem', PHILO_SMTP_TLS_KEY: '/k.pem' })).toThrow(/PHILO_SMTP_LISTEN/)
  })

  it('caps stored attachments at the defaults unless told otherwise', () => {
    expect(loadConfig({}).attachmentQuota).toEqual(DEFAULT_ATTACHMENT_QUOTA)
    expect(loadConfig({ PHILO_ATTACHMENT_TOTAL_LIMIT_MB: '' }).attachmentQuota).toEqual(DEFAULT_ATTACHMENT_QUOTA)
  })

  it.each(['0', '-5', '1.5', '10MB', '1048577'])('refuses attachment limit %j', (raw) => {
    expect(() => loadConfig({ PHILO_ATTACHMENT_LEAD_LIMIT_MB: raw })).toThrow(/PHILO_ATTACHMENT_LEAD_LIMIT_MB/)
    expect(() => loadConfig({ PHILO_ATTACHMENT_TOTAL_LIMIT_MB: raw })).toThrow(/PHILO_ATTACHMENT_TOTAL_LIMIT_MB/)
  })

  it('serves the app and the MCP endpoint from the public base URL by default', () => {
    const config = loadConfig({ PHILO_PUBLIC_BASE_URL: 'https://crm.example.com' })
    expect(config.appUrl).toBe('https://crm.example.com')
    expect(config.mcpUrl).toBe('https://crm.example.com/mcp')
    expect(config.externalIdp).toBeUndefined()
  })

  it('refuses an external issuer without the client id that marks the operator', () => {
    expect(() => loadConfig({ PHILO_OIDC_ISSUER: 'https://idp.example.com' })).toThrow(/PHILO_OIDC_CLIENT_ID/)
  })

  it('asks an external IdP for the default scope and no resource unless told otherwise', () => {
    const config = loadConfig({ PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x' })
    expect(config.externalIdp).toMatchObject({ scope: 'openid email profile', resource: [] })
    // Without the role scopes, nothing changes: one account, no agent scope to advertise.
    expect(config.externalIdp?.roles).toBeUndefined()
    expect(config.externalIdp?.agentScope).toBeUndefined()
  })

  describe('database (ADR-0027)', () => {
    it('is the SQLite file unless PHILO_DB says otherwise', () => {
      expect(loadConfig({}).database).toEqual({ kind: 'sqlite' })
      expect(loadConfig({ PHILO_DB: '' }).database).toEqual({ kind: 'sqlite' })
    })

    it('refuses an unknown database', () => {
      expect(() => loadConfig({ PHILO_DB: 'mysql' })).toThrow(/PHILO_DB must be sqlite or postgres/)
    })

    it('needs a postgres URL for Postgres', () => {
      expect(() => loadConfig({ PHILO_DB: 'postgres' })).toThrow(/needs PHILO_DATABASE_URL/)
      expect(() => loadConfig({ PHILO_DB: 'postgres', PHILO_DATABASE_URL: 'mysql://db.example.com/philo' })).toThrow(
        /must start with postgres:\/\//,
      )
      expect(loadConfig({ PHILO_DB: 'postgres', PHILO_DATABASE_URL: 'postgresql://db.example.com/philo' }).database).toEqual({
        kind: 'postgres',
        url: 'postgresql://db.example.com/philo',
      })
    })

    it('refuses a database URL without PHILO_DB, rather than ignore it', () => {
      expect(() => loadConfig({ PHILO_DATABASE_URL: 'postgres://db.example.com/philo' })).toThrow(/set PHILO_DB=postgres/)
    })
  })

  describe('role scopes (ADR-0012)', () => {
    const env = { PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x' }
    const roles = { PHILO_OIDC_USER_SCOPE: 'crm:user', PHILO_OIDC_ADMIN_SCOPE: 'crm:admin' }

    it('asks for both role scopes at sign-in, and offers agents the user scope, by default', () => {
      const config = loadConfig({ ...env, ...roles })
      expect(config.externalIdp).toMatchObject({
        roles: { userScope: 'crm:user', adminScope: 'crm:admin' },
        scope: 'openid email profile crm:user crm:admin',
        agentScope: 'crm:user offline_access',
      })
    })

    it('keeps an explicit sign-in scope as written', () => {
      const config = loadConfig({ ...env, ...roles, PHILO_OIDC_SCOPE: 'openid email crm:admin crm:user' })
      expect(config.externalIdp?.scope).toBe('openid email crm:admin crm:user')
    })

    it('warns when an explicit sign-in scope leaves out the admin scope, since every PWA sign-in then demotes', () => {
      const config = loadConfig({ ...env, ...roles, PHILO_OIDC_SCOPE: 'openid email crm:user' })
      expect(config.externalIdp?.scope).toBe('openid email crm:user')
      expect(configWarnings(config)).toEqual([expect.stringMatching(/PHILO_OIDC_SCOPE.*crm:admin.*admin/)])
    })

    it('does not warn when the sign-in scope asks for both role scopes, or the role scopes are unset', () => {
      expect(configWarnings(loadConfig({ ...env, ...roles }))).toEqual([])
      expect(configWarnings(loadConfig({ ...env, ...roles, PHILO_OIDC_SCOPE: 'openid crm:admin crm:user' }))).toEqual([])
      expect(configWarnings(loadConfig({ ...env, PHILO_OIDC_SCOPE: 'openid email' }))).toEqual([])
    })

    it('refuses a sign-in scope that asks for neither role scope', () => {
      // The PWA's every token would then be refused.
      expect(() => loadConfig({ ...env, ...roles, PHILO_OIDC_SCOPE: 'openid email' })).toThrow(/PHILO_OIDC_SCOPE.*crm:user/)
    })

    it.each([
      ['the user scope alone', { PHILO_OIDC_USER_SCOPE: 'crm:user' }],
      ['the admin scope alone', { PHILO_OIDC_ADMIN_SCOPE: 'crm:admin' }],
    ])('refuses %s: an instance whose IdP can name nobody an admin cannot be configured', (_label, one) => {
      expect(() => loadConfig({ ...env, ...one })).toThrow(/PHILO_OIDC_USER_SCOPE.*PHILO_OIDC_ADMIN_SCOPE/)
    })

    it.each([
      ['two scopes in one', { ...roles, PHILO_OIDC_USER_SCOPE: 'crm:user crm:read' }],
      ['the same scope twice', { ...roles, PHILO_OIDC_ADMIN_SCOPE: 'crm:user' }],
      ['a scope with a quote', { ...roles, PHILO_OIDC_ADMIN_SCOPE: 'crm"admin' }],
    ])('refuses %s', (_label, scopes) => {
      expect(() => loadConfig({ ...env, ...scopes })).toThrow(/PHILO_OIDC_(USER|ADMIN)_SCOPE/)
    })

    describe('any agent client (PHILO_OIDC_AGENT_CLIENT_IDS=*)', () => {
      const audience = { PHILO_OIDC_AUDIENCE: 'philo-api' }

      it('admits any client as an agent with the audience and both role scopes set', () => {
        const config = loadConfig({ ...env, ...roles, ...audience, PHILO_OIDC_AGENT_CLIENT_IDS: ' * ' })
        expect(config.externalIdp?.agentClientIds).toBe('*')
        // Agents are still offered the user scope, as with listed clients.
        expect(config.externalIdp?.agentScope).toBe('crm:user offline_access')
      })

      it('refuses the wildcard without an audience: any client registered at the IdP would get in', () => {
        expect(() => loadConfig({ ...env, ...roles, PHILO_OIDC_AGENT_CLIENT_IDS: '*' })).toThrow(
          /PHILO_OIDC_AGENT_CLIENT_IDS=\*.*PHILO_OIDC_AUDIENCE/,
        )
      })

      it('refuses the wildcard without the role scopes', () => {
        expect(() => loadConfig({ ...env, ...audience, PHILO_OIDC_AGENT_CLIENT_IDS: '*' })).toThrow(
          /PHILO_OIDC_AGENT_CLIENT_IDS=\*.*PHILO_OIDC_USER_SCOPE.*PHILO_OIDC_ADMIN_SCOPE/,
        )
      })

      it.each(['*,connector-a', 'connector-a, *', '*,*'])('refuses the wildcard mixed with listed ids: %s', (ids) => {
        expect(() => loadConfig({ ...env, ...roles, ...audience, PHILO_OIDC_AGENT_CLIENT_IDS: ids })).toThrow(
          /PHILO_OIDC_AGENT_CLIENT_IDS.*\*.*alone/,
        )
      })

      it('keeps listed ids as a list', () => {
        const config = loadConfig({ ...env, ...roles, ...audience, PHILO_OIDC_AGENT_CLIENT_IDS: 'connector-a,connector-b' })
        expect(config.externalIdp?.agentClientIds).toEqual(['connector-a', 'connector-b'])
      })
    })

    it('reads an agent scope without the role scopes too', () => {
      expect(loadConfig({ ...env, PHILO_OIDC_AGENT_SCOPE: 'crm offline_access' }).externalIdp?.agentScope).toBe(
        'crm offline_access',
      )
    })

    it.each(['PHILO_OIDC_USER_SCOPE', 'PHILO_OIDC_ADMIN_SCOPE', 'PHILO_OIDC_AGENT_SCOPE'])(
      'refuses %s without an external issuer',
      (name) => {
        expect(() => loadConfig({ [name]: 'crm:user' })).toThrow(/PHILO_OIDC_ISSUER/)
      },
    )
  })

  it('refuses a sign-in scope without openid', () => {
    const env = { PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x' }
    expect(() => loadConfig({ ...env, PHILO_OIDC_SCOPE: 'email profile' })).toThrow(/PHILO_OIDC_SCOPE.*openid/)
    // A scope token is compared whole: "openidx" is not "openid".
    expect(() => loadConfig({ ...env, PHILO_OIDC_SCOPE: 'openidx email' })).toThrow(/PHILO_OIDC_SCOPE/)
  })

  it('refuses a resource indicator that is not an absolute URL, or carries a fragment', () => {
    const env = { PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x' }
    expect(() => loadConfig({ ...env, PHILO_OIDC_RESOURCE: 'philo-api' })).toThrow(/PHILO_OIDC_RESOURCE/)
    expect(() => loadConfig({ ...env, PHILO_OIDC_RESOURCE: 'https://api.example.com/#x' })).toThrow(
      /PHILO_OIDC_RESOURCE/,
    )
  })

  it('refuses sign-in scope or resource settings without an external issuer to send them to', () => {
    expect(() => loadConfig({ PHILO_OIDC_SCOPE: 'openid offline_access' })).toThrow(/PHILO_OIDC_ISSUER/)
    expect(() => loadConfig({ PHILO_OIDC_RESOURCE: 'https://api.example.com' })).toThrow(/PHILO_OIDC_ISSUER/)
  })

  it.each([
    [' https://crm.example.com/api, ,https://crm.example.com/mcp ,', ['https://crm.example.com/api', 'https://crm.example.com/mcp']],
    ['philo-api', ['philo-api']],
    // Empty means no audience check, exactly as unset.
    ['', undefined],
  ])('reads PHILO_OIDC_AUDIENCE=%j as a list, dropping blanks', (raw, expected) => {
    const config = loadConfig({ PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x', PHILO_OIDC_AUDIENCE: raw })
    expect(config.externalIdp?.audience).toEqual(expected)
  })

  // Set but naming nothing (say, a template whose variables were all unset)
  // must not quietly turn the audience check off.
  it.each([' ', ',', ' , '])('refuses PHILO_OIDC_AUDIENCE=%j, which lists no audience', (raw) => {
    expect(() =>
      loadConfig({ PHILO_OIDC_ISSUER: 'https://idp.example.com', PHILO_OIDC_CLIENT_ID: 'x', PHILO_OIDC_AUDIENCE: raw }),
    ).toThrow(/PHILO_OIDC_AUDIENCE/)
  })

  it('refuses an issuer that is not a URL', () => {
    expect(() => loadConfig({ PHILO_OIDC_ISSUER: 'idp', PHILO_OIDC_CLIENT_ID: 'x' })).toThrow(/PHILO_OIDC_ISSUER/)
  })

  it('adds no extra connect origins unless told to', () => {
    expect(loadConfig({}).webConnectOrigins).toEqual([])
    expect(loadConfig({ PHILO_WEB_CONNECT_ORIGINS: '' }).webConnectOrigins).toEqual([])
  })

  it('accepts plain http only for a local development origin', () => {
    expect(
      loadConfig({ PHILO_WEB_CONNECT_ORIGINS: 'http://localhost:8080,http://127.0.0.1:9000,https://A.example.com:8443' })
        .webConnectOrigins,
    ).toEqual(['http://localhost:8080', 'http://127.0.0.1:9000', 'https://a.example.com:8443'])
  })

  it.each([
    ["'self'"],
    ["'unsafe-inline'"],
    ['*'],
    ['https://*.example.com'],
    ['https:'],
    ['data:'],
    ['blob:'],
    ['example.com'],
    ['http://token.example.com'],
    ['https://token.example.com/oauth/token'],
    ['https://token.example.com?x=1'],
    ['https://token.example.com#x'],
    ['https://user@token.example.com'],
    ['https://token.example.com;script-src *'],
    ['https://token.example.com https://other.example.com'],
    ['wss://feed.example.com'],
  ])('refuses %s as an extra connect origin', (entry) => {
    expect(() => loadConfig({ PHILO_WEB_CONNECT_ORIGINS: `https://ok.example.com,${entry}` })).toThrow(
      /PHILO_WEB_CONNECT_ORIGINS/,
    )
  })

  it('trusts no proxy unless told to', () => {
    expect(loadConfig({}).trustProxy).toBe(false)
  })

  it.each(['true', 'TRUE', ' true ', '1'])('reads PHILO_TRUSTED_PROXY=%s as trusted', (raw) => {
    expect(loadConfig({ PHILO_TRUSTED_PROXY: raw }).trustProxy).toBe(true)
  })

  it.each(['false', 'FALSE', '0'])('reads PHILO_TRUSTED_PROXY=%s as untrusted', (raw) => {
    expect(loadConfig({ PHILO_TRUSTED_PROXY: raw }).trustProxy).toBe(false)
  })

  it('resolves a relative data dir to an absolute path', () => {
    expect(loadConfig({ PHILO_DATA_DIR: './var/state' }).dataDir).toBe(resolve('var/state'))
  })

  it.each(['PHILO_PORT', 'PHILO_DATA_DIR', 'PHILO_PUBLIC_BASE_URL', 'PHILO_TRUSTED_PROXY'])(
    'treats an empty %s as unset',
    (key) => {
      expect(loadConfig({ [key]: '' })).toEqual(loadConfig({}))
    },
  )

  it('defaults the public base url to the configured port', () => {
    expect(loadConfig({ PHILO_PORT: '8080' }).publicBaseUrl).toBe('http://localhost:8080')
  })

  it('strips a trailing slash from the public base url', () => {
    expect(loadConfig({ PHILO_PUBLIC_BASE_URL: 'https://crm.example.com/' }).publicBaseUrl).toBe(
      'https://crm.example.com',
    )
  })

  it.each(['0', '65536', 'abc', '3000.5', '-1'])('rejects PHILO_PORT=%s', (port) => {
    expect(() => loadConfig({ PHILO_PORT: port })).toThrow(/PHILO_PORT/)
  })

  // A security question must not be decided by a typo reading as truthy.
  it.each(['flase', 'yes', 'no', '2', 'on'])('rejects PHILO_TRUSTED_PROXY=%s', (raw) => {
    expect(() => loadConfig({ PHILO_TRUSTED_PROXY: raw })).toThrow(/PHILO_TRUSTED_PROXY/)
  })

  it.each(['not-a-url', 'ftp://crm.example.com', '/relative'])(
    'rejects PHILO_PUBLIC_BASE_URL=%s',
    (url) => {
      expect(() => loadConfig({ PHILO_PUBLIC_BASE_URL: url })).toThrow(/PHILO_PUBLIC_BASE_URL/)
    },
  )
})

describe('file storage', () => {
  const s3 = {
    PHILO_STORAGE: 's3',
    PHILO_S3_BUCKET: 'philo-files',
    PHILO_S3_ACCESS_KEY_ID: 'KEYID',
    PHILO_S3_SECRET_ACCESS_KEY: 'secret',
  }

  it('keeps files on disk by default', () => {
    expect(loadConfig({}).storage).toEqual({ kind: 'fs' })
    expect(loadConfig({ PHILO_STORAGE: 'fs' }).storage).toEqual({ kind: 'fs' })
  })

  it('reads an AWS bucket, addressed by host name', () => {
    expect(loadConfig({ ...s3, PHILO_S3_REGION: 'eu-west-1' }).storage).toEqual({
      kind: 's3',
      bucket: 'philo-files',
      region: 'eu-west-1',
      endpoint: 'https://s3.eu-west-1.amazonaws.com',
      pathStyle: false,
      accessKeyId: 'KEYID',
      secretAccessKey: 'secret',
      prefix: '',
    })
  })

  it('reads an S3-compatible endpoint, path style unless told otherwise', () => {
    const storage = loadConfig({ ...s3, PHILO_S3_ENDPOINT: 'https://files.example.com/ignored', PHILO_S3_PREFIX: '/philo' })
      .storage
    expect(storage).toMatchObject({ endpoint: 'https://files.example.com', pathStyle: true, prefix: 'philo/', region: 'us-east-1' })
    expect(loadConfig({ ...s3, PHILO_S3_ENDPOINT: 'https://files.example.com', PHILO_S3_PATH_STYLE: 'false' }).storage)
      .toMatchObject({ pathStyle: false })
  })

  it('reads a customer-provided encryption key, and refuses one that is not 32 bytes or has no bucket', () => {
    const key = Buffer.alloc(32, 7).toString('base64')
    expect(loadConfig({ ...s3, PHILO_S3_ENCRYPTION_KEY: key }).storage).toMatchObject({ encryptionKey: key })
    expect(() => loadConfig({ ...s3, PHILO_S3_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') })).toThrow(
      /PHILO_S3_ENCRYPTION_KEY/,
    )
    expect(() => loadConfig({ ...s3, PHILO_S3_ENCRYPTION_KEY: 'not base64!' })).toThrow(/PHILO_S3_ENCRYPTION_KEY/)
    expect(() => loadConfig({ PHILO_S3_ENCRYPTION_KEY: key })).toThrow(/PHILO_S3_ENCRYPTION_KEY/)
  })

  it('refuses incomplete or contradictory settings', () => {
    expect(() => loadConfig({ PHILO_STORAGE: 'gcs' })).toThrow(/PHILO_STORAGE/)
    expect(() => loadConfig({ PHILO_S3_BUCKET: 'philo-files' })).toThrow(/PHILO_S3_BUCKET/)
    expect(() => loadConfig({ ...s3, PHILO_S3_BUCKET: '' })).toThrow(/PHILO_S3_BUCKET/)
    expect(() => loadConfig({ ...s3, PHILO_S3_SECRET_ACCESS_KEY: undefined })).toThrow(/PHILO_S3_SECRET_ACCESS_KEY/)
    expect(() => loadConfig({ ...s3, PHILO_S3_PATH_STYLE: 'maybe' })).toThrow(/PHILO_S3_PATH_STYLE/)
    expect(() => loadConfig({ ...s3, PHILO_S3_ENDPOINT: 'not a url' })).toThrow(/PHILO_S3_ENDPOINT/)
  })
})
