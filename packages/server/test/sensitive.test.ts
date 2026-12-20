import { SingleTenantProvider } from '../src/tenancy/single-tenant.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTransport } from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { leadMessages } from '../src/db/schema.ts'
import { startReceiver, type RunningReceiver } from '../src/inbound/receiver.ts'
import { sensitiveReasons } from '../src/inbound/sensitive.ts'
import { cleanupTestApps, configureEmail, createPerson, createTestApp, operatorAuth, setupAdmin } from './support/app.ts'

const REPLY_DOMAIN = 'reply.example.com'
let receiver: RunningReceiver | undefined

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await receiver?.close()
  receiver = undefined
  await cleanupTestApps()
  vi.restoreAllMocks()
})

const file = (filename: string, contentType: string, bytes: number) => ({
  filename,
  contentType,
  content: Buffer.alloc(bytes, 1),
})

describe('the sensitive-content scan (ADR-0019, D1)', () => {
  it('finds id numbers by their SSN shape or a label', () => {
    expect(sensitiveReasons('My SSN is 123-45-6789')).toEqual(['id_number'])
    expect(sensitiveReasons('it is 123 45 6789 thanks')).toEqual(['id_number'])
    expect(sensitiveReasons("Driver's license number: D1234567")).toEqual(['id_number'])
    expect(sensitiveReasons('Passport no. 987654321')).toEqual(['id_number'])
  })

  it('finds a date of birth only next to a label', () => {
    expect(sensitiveReasons('DOB: 04/12/1990')).toEqual(['birth_date'])
    expect(sensitiveReasons('Date of birth March 3, 1985')).toEqual(['birth_date'])
    expect(sensitiveReasons('born on 3 Mar 1985')).toEqual(['birth_date'])
    expect(sensitiveReasons('I can start 04/12/2027')).toEqual([])
  })

  it('counts PDFs and photo-sized images as documents, not signature logos', () => {
    expect(sensitiveReasons('', [file('license.pdf', 'application/pdf', 100)])).toEqual(['document'])
    expect(sensitiveReasons('', [file('front.jpg', 'image/jpeg', 200_000)])).toEqual(['document'])
    expect(sensitiveReasons('', [file('logo.png', 'image/png', 4_000)])).toEqual([])
    expect(sensitiveReasons('', [file('notes.txt', 'text/plain', 200_000)])).toEqual([])
  })

  it('stays quiet on ordinary mail', () => {
    expect(
      sensitiveReasons('Call me at 555-123-4567. Order 000-12-3456 shipped. Tuesday at 10 works, see you 12/01.'),
    ).toEqual([])
    expect(sensitiveReasons('> '.repeat(10_000))).toEqual([])
  })
})

describe('flagging inbound mail', () => {
  it('flags a reply and an imported .eml, hiding nothing', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const user = await operatorAuth(testApp, await createPerson(testApp))
    await configureEmail(testApp, { replyDomain: REPLY_DOMAIN })
    receiver = await startReceiver({
      tenants: new SingleTenantProvider(testApp.tenant),
      host: '127.0.0.1',
      port: 0,
      quota: { leadBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 },
      checkDmarc: async () => 'pass' as const,
    })
    await createTransport({ host: '127.0.0.1', port: receiver.port, secure: false, ignoreTLS: true, logger: false }).sendMail({
      from: 'dana@example.com',
      to: `inbox@${REPLY_DOMAIN}`,
      subject: 'My details',
      text: 'SSN 123-45-6789, DOB 1990-04-12',
      attachments: [{ filename: 'license.pdf', content: 'pdf' }],
    })
    const [queued] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.status, 'unmatched'))
    expect(JSON.parse(queued!.flags)).toEqual(['sensitive', 'id_number', 'birth_date', 'document'])
    expect(queued!.bodyText).toContain('123-45-6789')

    const created = await testApp.app.request('/api/v1/leads', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: user },
      body: JSON.stringify({ name: 'Pat', email: 'pat@example.com' }),
    })
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id
    const eml = await new MailComposer({ from: 'pat@example.com', subject: 'Hi', text: 'Date of birth: 02/03/1991' }).compile().build()
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/messages/import`, {
      method: 'POST',
      headers: { authorization: user, 'content-type': 'message/rfc822' },
      body: eml,
    })
    const body = (await res.json()) as { messages: { flags: string[] }[] }
    expect(body.messages[0]?.flags).toEqual(['sensitive', 'birth_date'])
  })
})
