import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer, request } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_EMAIL_SETTINGS } from '../src/email/settings.ts'
import { createSmtpSender } from '../src/email/transport.ts'

/**
 * Every connection Philo opens offers the hybrid post-quantum key exchange
 * (ADR-0045). The servers here accept nothing else, so a runtime or a setting
 * that dropped it from the defaults fails to connect.
 */

const HYBRID = 'X25519MLKEM768'
const CLASSICAL = 'X25519'

let certificate: { cert: string; key: string }
let previousCas: string[]

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'philo-pq-cert-'))
  try {
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes', '-keyout', key, '-out', cert,
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
      { stdio: 'ignore' },
    )
    certificate = { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  previousCas = tls.getCACertificates('default')
  tls.setDefaultCACertificates([...previousCas, certificate.cert])
})

afterAll(() => {
  tls.setDefaultCACertificates(previousCas)
})

async function withHttps<T>(ecdhCurve: string, run: (url: string) => Promise<T>): Promise<T> {
  const server = createHttpsServer({ ...certificate, ecdhCurve }, (_req, res) => res.end('ok'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await run(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

/** The group a default client and this server settle on. */
function groupWith(url: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent: false }, (res) => {
      const info = (res.socket as tls.TLSSocket).getEphemeralKeyInfo() as { name?: string } | null
      res.resume()
      resolve(info?.name)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('post-quantum key exchange (ADR-0045)', () => {
  it('is what fetch and https use: webhooks, web push, S3, AI and ad platforms', async () => {
    await withHttps(HYBRID, async (url) => {
      expect(await (await fetch(url)).text()).toBe('ok')
      expect(await groupWith(url)).toBe(HYBRID)
    })
  })

  it('still connects to a server that knows only the classical exchange', async () => {
    await withHttps(CLASSICAL, async (url) => {
      expect(await (await fetch(url)).text()).toBe('ok')
      expect(await groupWith(url)).toBe(CLASSICAL)
    })
  })

  it.each([
    ['STARTTLS', false],
    ['TLS from the start', true],
  ])('is what outgoing mail uses over %s', async (_label, secure) => {
    const received: string[] = []
    const server = new SMTPServer({
      ...certificate,
      ecdhCurve: HYBRID,
      secure,
      authOptional: true,
      onData(stream, session, callback) {
        stream.resume()
        stream.on('end', () => {
          received.push(String(session.secure))
          callback()
        })
      },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const send = createSmtpSender(undefined)({
        ...DEFAULT_EMAIL_SETTINGS,
        smtpHost: '127.0.0.1',
        smtpPort: (server.server.address() as AddressInfo).port,
        smtpSecure: secure,
        fromAddress: 'crm@example.com',
      })
      await send({ to: ['ops@example.com'], subject: 'Lead notice', html: '<p>Hello</p>' })
      expect(received).toEqual(['true'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
