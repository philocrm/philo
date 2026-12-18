import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { leadEvents, leads } from '../src/db/schema.ts'
import { sendNewLeadEmails } from '../src/email/service.ts'
import { DEFAULT_EMAIL_SETTINGS } from '../src/email/settings.ts'
import { createSmtpSender, type OutgoingEmail } from '../src/email/transport.ts'
import {
  cleanupTestApps,
  configureEmail,
  createTestApp,
  defaultFormKey,
  setupAdmin,
  TEST_APP_URL,
  type TestApp,
} from './support/app.ts'

/**
 * Spec for outbound SMTP when "TLS from the start" is off — the documented
 * port 587 setup. Authentication and the message must not be written unless
 * STARTTLS completes. Implicit TLS (port 465) must still deliver, and a
 * completed STARTTLS must still deliver, with nothing sensitive on the
 * cleartext side of that connection.
 *
 * These cases fail while a peer that omits STARTTLS, or rejects EHLO, is
 * still given the mailbox credential and the message.
 */

const MAILBOX_USER = 'mailbox-user'
const MAILBOX_PASSWORD = 'placeholder-smtp-password'
const LEAD_EMAIL = 'pat.applicant@example.com'
const LEAD_PHONE = '555-0199'
const TEMPLATE_MARKER = 'template-rehearsal-marker'

const SUBMITTED = /^(AUTH|MAIL FROM|RCPT TO|DATA|BDAT)\b/i

type PeerMode = 'strip-starttls' | 'reject-ehlo' | 'refuse-upgrade' | 'offer-starttls' | 'implicit-tls'

interface Captured {
  /** Bytes the client wrote before a TLS upgrade. */
  cleartext: string
  /** Bytes the client wrote on the upgraded session. */
  secured: string
}

interface Peer {
  port: number
  captured(): Captured
  close(): Promise<void>
}

let certificate: { cert: string; key: string } | undefined
let previousCas: string[] | undefined

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'philo-smtp-cert-'))
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-sha256',
        '-days',
        '1',
        '-nodes',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    )
    certificate = {
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

afterAll(() => {
  if (previousCas !== undefined) tls.setDefaultCACertificates(previousCas)
})

function trustTestCertificate(): void {
  if (certificate === undefined) throw new Error('test certificate was not created')
  if (previousCas === undefined) previousCas = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...previousCas, certificate.cert])
}

/** True when the client already handed over credentials or message content. */
function disclosed(cleartext: string, markers: readonly string[]): boolean {
  const submitted = cleartext.split(/\r?\n/).some((line) => SUBMITTED.test(line.trim()))
  if (submitted) return true
  return markers.some((marker) => marker !== '' && cleartext.includes(marker))
}

function greeted(cleartext: string): boolean {
  return cleartext.split(/\r?\n/).some((line) => /^(EHLO|HELO)\b/i.test(line.trim()))
}

/**
 * A SMTP peer on localhost. `strip-starttls` is the on-path deletion of the
 * STARTTLS advertisement. `reject-ehlo` is the same peer forcing the HELO
 * fallback. `refuse-upgrade` advertises STARTTLS and then rejects the
 * command. `offer-starttls` completes the upgrade with the test certificate.
 */
function startPeer(mode: PeerMode): Promise<Peer> {
  if ((mode === 'offer-starttls' || mode === 'implicit-tls') && certificate === undefined) {
    return Promise.reject(new Error('test certificate was not created'))
  }
  const creds = certificate

  const captured: Captured = { cleartext: '', secured: '' }
  let server: Server

  const serve = (socket: Socket, record: 'cleartext' | 'secured', greeting: boolean) => {
    socket.on('error', () => {})
    let pending = ''
    let inData = false
    if (greeting) socket.write('220 mail.example.com ESMTP\r\n')

    const write = (line: string) => {
      socket.write(line)
    }

    const onCommand = (line: string) => {
      const verb = line.split(' ', 1)[0]?.toUpperCase() ?? ''
      if (verb === 'EHLO') {
        if (mode === 'reject-ehlo') {
          write('502 5.5.1 EHLO not accepted\r\n')
          return
        }
        const starttls = mode === 'refuse-upgrade' || mode === 'offer-starttls' ? '250-STARTTLS\r\n' : ''
        write(`250-mail.example.com\r\n${starttls}250 AUTH PLAIN\r\n`)
        return
      }
      if (verb === 'HELO') {
        write('250 mail.example.com\r\n')
        return
      }
      if (verb === 'STARTTLS') {
        if (mode !== 'offer-starttls' || record === 'secured') {
          write('454 4.7.0 TLS not available\r\n')
          return
        }
        socket.removeListener('data', onData)
        socket.write('220 2.0.0 Ready to start TLS\r\n')
        if (creds === undefined) throw new Error('test certificate was not created')
        const secure = new tls.TLSSocket(socket, {
          isServer: true,
          cert: creds.cert,
          key: creds.key,
        })
        serve(secure, 'secured', false)
        return
      }
      if (verb === 'AUTH') {
        write('235 2.7.0 Authentication successful\r\n')
        return
      }
      if (verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET' || verb === 'NOOP') {
        write('250 2.0.0 Ok\r\n')
        return
      }
      if (verb === 'DATA') {
        inData = true
        write('354 End data with <CR><LF>.<CR><LF>\r\n')
        return
      }
      if (verb === 'QUIT') {
        write('221 2.0.0 Bye\r\n')
        socket.end()
        return
      }
      write('502 5.5.1 Command not recognized\r\n')
    }

    const onData = (chunk: Buffer) => {
      captured[record] += chunk.toString('latin1')
      pending += chunk.toString('latin1')
      for (;;) {
        if (inData) {
          const end = pending.indexOf('\r\n.\r\n')
          if (end === -1) return
          pending = pending.slice(end + 5)
          inData = false
          write('250 2.0.0 Queued\r\n')
          continue
        }
        const nl = pending.indexOf('\r\n')
        if (nl === -1) return
        const line = pending.slice(0, nl)
        pending = pending.slice(nl + 2)
        onCommand(line)
      }
    }

    socket.on('data', onData)
  }

  if (mode === 'implicit-tls') {
    if (creds === undefined) return Promise.reject(new Error('test certificate was not created'))
    server = tls.createServer({ cert: creds.cert, key: creds.key }, (socket) => {
      serve(socket, 'secured', true)
    })
  } else {
    server = createServer((socket) => {
      serve(socket, 'cleartext', true)
    })
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('SMTP peer did not bind'))
        return
      }
      resolve({
        port: address.port,
        captured: () => captured,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

const MESSAGE: OutgoingEmail = {
  to: ['ops@example.com'],
  subject: 'Lead notice',
  html: `<p>${LEAD_EMAIL} ${LEAD_PHONE}</p>`,
}

function settingsFor(port: number, secure: boolean, username = MAILBOX_USER) {
  return {
    ...DEFAULT_EMAIL_SETTINGS,
    smtpHost: '127.0.0.1',
    smtpPort: port,
    smtpSecure: secure,
    smtpUsername: username,
    smtpPassword: username === '' ? '' : MAILBOX_PASSWORD,
    fromName: 'Example Co',
    fromAddress: 'no-reply@example.com',
    replyTo: 'hello@example.com',
    businessName: 'Example Co',
  }
}

async function expectCleartextRefused(
  peer: Peer,
  attempt: Promise<unknown>,
  markers: readonly string[],
): Promise<void> {
  await expect(attempt).rejects.toThrow()
  const cleartext = peer.captured().cleartext
  expect(greeted(cleartext)).toBe(true)
  expect(disclosed(cleartext, markers)).toBe(false)
}

describe('createSmtpSender', () => {
  it('does not authenticate or send when the peer omits STARTTLS', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, false))
      await expectCleartextRefused(peer, send(MESSAGE), [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])
    } finally {
      await peer.close()
    }
  })

  it('does not send the message when the peer omits STARTTLS and no credential is configured', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, false, ''))
      await expectCleartextRefused(peer, send(MESSAGE), [LEAD_EMAIL, LEAD_PHONE])
    } finally {
      await peer.close()
    }
  })

  it('does not fall back to cleartext HELO when EHLO is rejected', async () => {
    const peer = await startPeer('reject-ehlo')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, false))
      await expectCleartextRefused(peer, send(MESSAGE), [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])
    } finally {
      await peer.close()
    }
  })

  it('does not send when STARTTLS is advertised and then refused', async () => {
    const peer = await startPeer('refuse-upgrade')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, false))
      await expectCleartextRefused(peer, send(MESSAGE), [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])
    } finally {
      await peer.close()
    }
  })

  it('delivers inside STARTTLS and keeps the credential and message off the cleartext socket', async () => {
    trustTestCertificate()
    const peer = await startPeer('offer-starttls')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, false))
      await expect(send(MESSAGE)).resolves.toEqual({ accepted: ['ops@example.com'] })
      const { cleartext, secured } = peer.captured()
      expect(disclosed(cleartext, [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])).toBe(false)
      expect(secured.includes(LEAD_EMAIL)).toBe(true)
      expect(secured.toUpperCase().includes('MAIL FROM')).toBe(true)
    } finally {
      await peer.close()
    }
  })

  it('delivers over implicit TLS and does not speak SMTP in cleartext', async () => {
    trustTestCertificate()
    const peer = await startPeer('implicit-tls')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, true))
      await expect(send(MESSAGE)).resolves.toEqual({ accepted: ['ops@example.com'] })
      expect(disclosed(peer.captured().cleartext, [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])).toBe(false)
      expect(peer.captured().secured.includes(LEAD_EMAIL)).toBe(true)
    } finally {
      await peer.close()
    }
  })

  it('does not fall back to cleartext when implicit TLS is selected and the peer speaks plaintext', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const send = createSmtpSender('crm.example.com')(settingsFor(peer.port, true))
      await expect(send(MESSAGE)).rejects.toThrow()
      expect(disclosed(peer.captured().cleartext, [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])).toBe(false)
    } finally {
      await peer.close()
    }
  })
})

function authed(body: unknown, authorization: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify(body),
  }
}

async function storedSettings(testApp: TestApp, port: number, username = MAILBOX_USER): Promise<void> {
  await configureEmail(testApp, settingsFor(port, false, username))
}

describe('settings test-send', () => {
  it('refuses the stored mailbox credential when the peer omits STARTTLS', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const testApp = await createTestApp()
      const authorization = await setupAdmin(testApp)
      await storedSettings(testApp, peer.port)

      const res = await testApp.app.request('/api/v1/settings/email/test', authed({ to: 'ops@example.com' }, authorization))

      expect(res.status).toBe(502)
      const cleartext = peer.captured().cleartext
      expect(greeted(cleartext)).toBe(true)
      expect(disclosed(cleartext, [MAILBOX_USER, MAILBOX_PASSWORD, 'Philo test email'])).toBe(false)
    } finally {
      await peer.close()
    }
  })
})

describe('template test-send', () => {
  it('refuses the rendered draft when the peer omits STARTTLS', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const testApp = await createTestApp()
      const authorization = await setupAdmin(testApp)
      await storedSettings(testApp, peer.port)

      const res = await testApp.app.request(
        '/api/v1/settings/email/templates/new_lead_notify/test',
        authed({ subject: 'Draft', body: `<p>${TEMPLATE_MARKER}</p>` }, authorization),
      )

      expect(res.status).toBe(502)
      const cleartext = peer.captured().cleartext
      expect(greeted(cleartext)).toBe(true)
      expect(disclosed(cleartext, [MAILBOX_USER, MAILBOX_PASSWORD, TEMPLATE_MARKER])).toBe(false)
    } finally {
      await peer.close()
    }
  })
})

describe('new-lead notification', () => {
  it('does not deliver the lead contact details when the peer omits STARTTLS', async () => {
    const peer = await startPeer('strip-starttls')
    try {
      const testApp = await createTestApp()
      await setupAdmin(testApp)
      await storedSettings(testApp, peer.port)
      const leadId = await submitLead(testApp, {
        name: 'Pat Applicant',
        email: LEAD_EMAIL,
        phone: LEAD_PHONE,
      })

      await sendNewLeadEmails(
        { tenant: testApp.tenant, appUrl: TEST_APP_URL, retry: { maxAttempts: 1, jitterRatio: 0 } },
        leadId,
      )

      const sent = (await testApp.db
        .select({ type: leadEvents.type })
        .from(leadEvents)
        .where(eq(leadEvents.leadId, leadId)))
        .filter((event) => event.type === 'email_sent')
      expect(sent).toEqual([])
      const cleartext = peer.captured().cleartext
      expect(greeted(cleartext)).toBe(true)
      expect(disclosed(cleartext, [LEAD_EMAIL, LEAD_PHONE, MAILBOX_USER, MAILBOX_PASSWORD])).toBe(false)
    } finally {
      await peer.close()
    }
  })
})

async function submitLead(testApp: TestApp, body: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  const [lead] = (await testApp.db.select({ id: leads.id }).from(leads)).toReversed()
  if (lead === undefined) throw new Error('intake created no lead')
  return lead.id
}
