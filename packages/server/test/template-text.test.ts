import { asc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emailTemplates, leadMessages, leads, stages } from '../src/db/schema.ts'
import { sendNewLeadEmails, sendTestEmail } from '../src/email/service.ts'
import { generatedText } from '../src/email/text.ts'
import { SAMPLE_LEAD } from '../src/email/templates.ts'
import { textOfHtml } from '../src/messages/service.ts'
import {
  ADMIN_EMAIL,
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  defaultFormKey,
  operatorAuth,
  recordingSender,
  settle,
  setupAdmin,
  TEST_EMAIL_SETTINGS,
  type TestApp,
} from './support/app.ts'

/**
 * #175: every template email leaves as multipart/alternative. The text part is
 * made from the rendered HTML, unless the template carries its own text
 * source (`textBody`), which the editor's Plain text tab writes.
 */

const TEMPLATES = '/api/v1/settings/email/templates'
const ACK = `${TEMPLATES}/new_lead_ack`
const NOTIFY = `${TEMPLATES}/new_lead_notify`
const APP_URL = 'https://crm.example.com'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function submitLead(testApp: TestApp, body: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(201)
  const [lead] = (await testApp.db.select({ id: leads.id }).from(leads)).toReversed()
  return lead!.id
}

async function arrivalEmails(testApp: TestApp, lead: Record<string, unknown>) {
  const sender = recordingSender()
  const leadId = await submitLead(testApp, lead)
  await sendNewLeadEmails(
    { tenant: testApp.tenant, appUrl: APP_URL, createSender: sender.factory, retry: { maxAttempts: 1, jitterRatio: 0 } },
    leadId,
  )
  const notify = sender.sent.find((email) => email.subject.startsWith('New lead'))
  const ack = sender.sent.find((email) => email.subject.startsWith('Thanks'))
  return { leadId, notify, ack }
}

async function storedTextBody(testApp: TestApp, trigger: 'new_lead_ack' | 'new_lead_notify'): Promise<string | null | undefined> {
  return (await testApp.db
    .select({ textBody: emailTemplates.textBody })
    .from(emailTemplates)
    .where(eq(emailTemplates.trigger, trigger)))[0]?.textBody
}

describe('textOfHtml for an email text part', () => {
  it('keeps each link target, lays out lists and paragraphs, and decodes entities', () => {
    const html = [
      '<p>Hi   there,\n  welcome.</p>',
      '<ul>\n  <li>One</li>\n  <li>Two &amp; three</li>\n</ul>',
      '<p><a href="https://example.com/a?x=1&amp;y=2">Open it</a>, <a href="https://example.com">https://example.com</a>,',
      '<a href="mailto:hello@example.com">hello@example.com</a> or <a href="mailto:hello@example.com">write to us</a>.</p>',
      '<p>&mdash; O&#x27;Brien &#8220;Co&#8221;&nbsp;&lt;b&gt;</p>',
      '<p><a href="#top">Top</a></p>',
    ].join('\n')
    expect(textOfHtml(html, { email: true })).toBe(
      [
        'Hi there, welcome.',
        '',
        '- One',
        '- Two & three',
        '',
        'Open it (https://example.com/a?x=1&y=2), https://example.com, hello@example.com or write to us (hello@example.com).',
        '',
        '— O\'Brien “Co” <b>',
        '',
        'Top',
      ].join('\n'),
    )
  })

  it('leaves the thread view’s reduction as it was', () => {
    expect(textOfHtml('<p><a href="https://example.com">Open it</a></p><p>Next</p>')).toBe('Open it\nNext')
  })

  it('keeps a template’s variables when run over its source', () => {
    expect(generatedText('<p>Hi {{lead.name}}</p><p><a href="{{lead_url}}">Open the lead</a></p>')).toBe(
      'Hi {{lead.name}}\n\nOpen the lead ({{lead_url}})',
    )
  })
})

describe('arrival emails carry a plain-text part (#175)', () => {
  it('sends the notification and the acknowledgment with text made from their HTML', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    await configureEmail(testApp)
    const { leadId, notify, ack } = await arrivalEmails(testApp, { name: "Dana O'Rivers", email: 'dana@example.com' })

    expect(notify?.html).toContain('<li>')
    expect(notify?.text).toContain("- Name: Dana O'Rivers")
    expect(notify?.text).toContain(`Open the lead (${APP_URL}/leads/${leadId})`)
    expect(ack?.html).toContain('<p>')
    expect(ack?.text).toMatch(/^Hi Dana O'Rivers,\n\nThanks for reaching out to Example Co\./)
    for (const email of [notify, ack]) {
      expect(email?.text).not.toMatch(/<[a-z/]/i)
      expect(email?.text).not.toMatch(/&[a-z#0-9]+;/i)
    }
  })

  it('sends the operator’s own text when the template has one, unescaped, and goes back to made text when it is cleared', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await configureEmail(testApp)

    const saved = await testApp.app.request(
      ACK,
      request('PATCH', { textBody: 'Hello {{lead.name}} & welcome to {{business.name}}.\n\nTalk soon.' }, admin),
    )
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as { template: { textBody: string | null } }).template.textBody).toBe(
      'Hello {{lead.name}} & welcome to {{business.name}}.\n\nTalk soon.',
    )

    const first = await arrivalEmails(testApp, { name: 'Dana <Rivers>', email: 'dana@example.com' })
    expect(first.ack?.text).toBe('Hello Dana <Rivers> & welcome to Example Co.\n\nTalk soon.')
    // The HTML still escapes what a stranger typed.
    expect(first.ack?.html).toContain('Dana &lt;Rivers&gt;')
    // The other template is untouched.
    expect(first.notify?.text).toContain('- Name: Dana <Rivers>')

    const cleared = await testApp.app.request(ACK, request('PATCH', { textBody: null }, admin))
    expect(cleared.status).toBe(200)
    expect(await storedTextBody(testApp, 'new_lead_ack')).toBeNull()
    const second = await arrivalEmails(testApp, { name: 'Sam', email: 'sam@example.com' })
    expect(second.ack?.text).toMatch(/^Hi Sam,/)
  })

  it('treats a blank override as none', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await testApp.app.request(ACK, request('PATCH', { textBody: 'Own text' }, admin))
    const res = await testApp.app.request(ACK, request('PATCH', { textBody: '  \n ' }, admin))
    expect(res.status).toBe(200)
    expect(await storedTextBody(testApp, 'new_lead_ack')).toBeNull()
  })

  it('refuses an override that is not Handlebars, or not text, and keeps what was stored', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await testApp.app.request(ACK, request('PATCH', { textBody: 'Kept' }, admin))

    const broken = await testApp.app.request(ACK, request('PATCH', { textBody: 'Hi {{#if lead.name}}there' }, admin))
    expect(broken.status).toBe(400)
    expect(((await broken.json()) as { error: string }).error).toBe('invalid_text_body_template')

    const wrongType = await testApp.app.request(ACK, request('PATCH', { textBody: 42 }, admin))
    expect(wrongType.status).toBe(400)
    expect(((await wrongType.json()) as { error: string }).error).toBe('invalid_text_body')
    expect(await storedTextBody(testApp, 'new_lead_ack')).toBe('Kept')
  })

  it('falls back to made text when the override renders to nothing', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await configureEmail(testApp)
    await testApp.app.request(ACK, request('PATCH', { textBody: '{{#if lead.phone}}Call us{{/if}}' }, admin))
    const { ack } = await arrivalEmails(testApp, { name: 'Dana', email: 'dana@example.com' })
    expect(ack?.text).toMatch(/^Hi Dana,/)
  })
})

describe('the editor’s Plain text tab', () => {
  it('previews made text, and the body source as a starting point for an override', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const res = await testApp.app.request(`${NOTIFY}/preview`, request('POST', {}, admin))
    expect(res.status).toBe(200)
    const { preview } = (await res.json()) as {
      preview: { text: string; textGenerated: boolean; generatedTextSource: string }
    }
    expect(preview.textGenerated).toBe(true)
    expect(preview.text).toContain(`- Name: ${SAMPLE_LEAD.name}`)
    expect(preview.generatedTextSource).toContain('- Name: {{lead.name}}')
    expect(preview.generatedTextSource).toContain('Open the lead ({{lead_url}})')
  })

  it('previews an unsaved override without saving it', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const res = await testApp.app.request(`${ACK}/preview`, request('POST', { textBody: 'Hi {{lead.name}}' }, admin))
    const { preview } = (await res.json()) as { preview: { text: string; textGenerated: boolean } }
    expect(preview).toMatchObject({ text: `Hi ${SAMPLE_LEAD.name}`, textGenerated: false })
    expect(await storedTextBody(testApp, 'new_lead_ack')).toBeNull()

    // `null` in a draft previews the made text even when an override is stored.
    await testApp.app.request(ACK, request('PATCH', { textBody: 'Stored' }, admin))
    const back = await testApp.app.request(`${ACK}/preview`, request('POST', { textBody: null }, admin))
    expect(((await back.json()) as { preview: { textGenerated: boolean } }).preview.textGenerated).toBe(true)
  })

  it('sends both parts in a template test', async () => {
    const sender = recordingSender()
    const testApp = await createTestApp({ createEmailSender: sender.factory })
    const admin = await setupAdmin(testApp)
    await configureEmail(testApp)
    const res = await testApp.app.request(
      `${ACK}/test`,
      request('POST', { body: '<p>Draft for {{lead.name}}</p>', textBody: 'Text for {{lead.name}}' }, admin),
    )
    expect(res.status).toBe(200)
    expect(sender.sent[0]?.to).toEqual([ADMIN_EMAIL])
    expect(sender.sent[0]?.html).toBe(`<p>Draft for ${SAMPLE_LEAD.name}</p>`)
    expect(sender.sent[0]?.text).toBe(`Text for ${SAMPLE_LEAD.name}`)
  })
})

describe('other template emails', () => {
  it('sends the SMTP settings test with a text part', async () => {
    const sender = recordingSender()
    await sendTestEmail({ createSender: sender.factory }, TEST_EMAIL_SETTINGS, 'ops@example.com')
    expect(sender.sent[0]?.html).toContain('<p>')
    expect(sender.sent[0]?.text).toBe('This is a test message from Philo. Your SMTP settings work.')
  })

  it('sends a stage email with the stage template’s own text, and hashes it into the preview', async () => {
    const sender = recordingSender()
    const testApp = await createTestApp({ createEmailSender: sender.factory })
    const admin = await setupAdmin(testApp)
    const user = await operatorAuth(testApp, await createPerson(testApp))
    await configureEmail(testApp)
    const [, stage] = await testApp.db.select({ id: stages.id }).from(stages).orderBy(asc(stages.position))
    const path = `${TEMPLATES}/stage_changed:${stage!.id}`
    expect(
      (await testApp.app.request(path, request('PATCH', { subject: 'Hi', body: '<p>Hi {{lead.name}}</p>' }, admin)))
        .status,
    ).toBe(200)
    const created = await testApp.app.request('/api/v1/leads', request('POST', { name: 'Dana', email: 'dana@example.com' }, user))
    const leadId = ((await created.json()) as { lead: { id: number } }).lead.id

    const offer = async () => {
      const res = await testApp.app.request(`/api/v1/leads/${leadId}/stage-email/${stage!.id}`, {
        headers: { authorization: user },
      })
      return ((await res.json()) as { email: { text: string; hash: string } }).email
    }
    const before = await offer()
    expect(before.text).toBe('Hi Dana')

    // Only the text changed, and a move confirmed against the old email is refused.
    await testApp.app.request(path, request('PATCH', { textBody: 'Hello {{lead.name}}, plain.' }, admin))
    const after = await offer()
    expect(after.text).toBe('Hello Dana, plain.')
    expect(after.hash).not.toBe(before.hash)
    const stale = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage!.id, sendEmail: true, emailHash: before.hash }, user),
    )
    expect(stale.status).toBe(409)

    const moved = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: stage!.id, sendEmail: true, emailHash: after.hash }, user),
    )
    expect(moved.status).toBe(200)
    await settle()
    const [row] = await testApp.db.select({ bodyText: leadMessages.bodyText }).from(leadMessages)
    expect(row?.bodyText).toBe('Hello Dana, plain.')
    expect(sender.sent[0]?.text).toBe('Hello Dana, plain.')
    expect(sender.sent[0]?.html).toBe('<p>Hi Dana</p>')
  })
})
