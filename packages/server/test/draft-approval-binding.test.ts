import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiKey } from '../src/auth/api-keys.ts'
import { leadMessages } from '../src/db/schema.ts'
import {
  agentAuth,
  cleanupTestApps,
  configureEmail,
  createPerson,
  createTestApp,
  operatorAuth,
  recordingSender,
  settle,
  setupAdmin,
  type TestApp,
} from './support/app.ts'
import { DB_KIND } from '../src/db/kind.ts'

/**
 * Approving a draft must send the subject and body the person reviewed, and
 * nothing else.
 *
 * `POST /api/v1/messages/:id/approve` takes `{ emailHash }`. The hash is
 * sha256(`${subject}\n${bodyText}`) as hex, first 32 characters: the same
 * construction as a stage email's preview hash (`hashOf` in
 * `packages/server/src/email/stage.ts`) over the two fields a reviewer can
 * change. `subject` and `bodyText` are the stored values, which are what the
 * thread and the draft list return.
 *
 * - A missing or non-string `emailHash` is `400 invalid_request`. The draft
 *   stays a draft and nothing is handed to the sender. An approval that names
 *   only the message id — what the PWA (`approveDraft` in `apps/web/src/api.ts`)
 *   and the SDK (`messages.approve`) send — is this case.
 * - A hash that is not the stored subject and body at the moment the row
 *   becomes `queued` is `409 draft_changed`. The draft stays a draft, keeps
 *   `approvedBy` unset, and nothing is handed to the sender.
 * - A hash that matches the row that is queued sends that subject and that
 *   body text, and no other.
 *
 * The comparison and the queue are one step. Reading the draft, accepting the
 * hash, then queuing whatever a later read returns is still wrong: the test
 * `does not send a body written after the draft was read` changes the stored
 * body after that read and before the row is queued.
 *
 * Not executed here: `DraftControls` in `apps/web/src/LeadMessages.tsx` (it
 * keeps the subject and body from when the draft was loaded, and it does not
 * write them back when they still match that load) and the MCP `update_draft`
 * tool (it calls the same `PATCH /api/v1/messages/:id` as the requests below).
 * No route besides `POST /api/v1/messages/:id/approve` queues a draft.
 */

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await cleanupTestApps()
  vi.restoreAllMocks()
})

const REVIEWED_SUBJECT = 'Interview time'
const REVIEWED_BODY = 'Please visit the office on Tuesday.'
const TAMPERED_SUBJECT = 'Payment instructions'
const TAMPERED_BODY = 'Send the deposit to the account in this letter.'

/** The binding a person approves: the subject and plain body they were shown. */
function reviewedDraftHash(subject: string, bodyText: string): string {
  return createHash('sha256').update(`${subject}\n${bodyText}`).digest('hex').slice(0, 32)
}

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function setup(approval: 'off' | 'agents' | 'everyone') {
  const sender = recordingSender()
  const testApp = await createTestApp({ createEmailSender: sender.factory })
  const admin = await setupAdmin(testApp)
  const personId = await createPerson(testApp)
  const user = await operatorAuth(testApp, personId)
  const agent = (await agentAuth(testApp, personId)).authorization
  const apiKey = `Bearer ${(await createApiKey(testApp.tenant, personId, 'worker')).key}`
  await configureEmail(testApp)
  const set = await testApp.app.request('/api/v1/funnels/1', request('PATCH', { approval }, admin))
  expect(set.status).toBe(200)
  const res = await testApp.app.request(
    '/api/v1/leads',
    request('POST', { name: 'Dana', email: 'dana@example.com' }, user),
  )
  const leadId = ((await res.json()) as { lead: { id: number } }).lead.id
  return { testApp, sender, user, admin, agent, apiKey, leadId }
}

function compose(
  testApp: TestApp,
  auth: string,
  leadId: number,
  message: { subject: string; body: string; draft?: true },
) {
  return testApp.app.request(`/api/v1/leads/${leadId}/messages`, request('POST', message, auth))
}

interface StoredDraft {
  id: number
  subject: string
  bodyText: string
  status: string
  approvedBy: string | null
}

async function messageOf(res: Response): Promise<StoredDraft> {
  return ((await res.json()) as { message: StoredDraft }).message
}

async function draftRow(testApp: TestApp, id: number) {
  const [row] = await testApp.db.select().from(leadMessages).where(eq(leadMessages.id, id))
  return row
}

async function patchDraft(
  testApp: TestApp,
  auth: string,
  id: number,
  patch: { subject?: string; body?: string },
): Promise<void> {
  const res = await testApp.app.request(`/api/v1/messages/${id}`, request('PATCH', patch, auth))
  expect(res.status).toBe(200)
}

function approve(testApp: TestApp, auth: string, id: number, body: unknown) {
  return testApp.app.request(`/api/v1/messages/${id}/approve`, request('POST', body, auth))
}

/**
 * After the next read of this draft's stored text, replace that text.
 *
 * Runs on the real database connection, after the statement that read the
 * row has finished and before the caller continues, so a check that then
 * queues a later read sends the replacement.
 */
interface RawQuery {
  all: (...params: unknown[]) => unknown
  get: (...params: unknown[]) => unknown
}

function replaceBodyAfterRead(testApp: TestApp, messageId: number, body: string) {
  const sqlite = testApp.db.$client
  const prepare = sqlite.prepare.bind(sqlite)
  let armed = false
  let replaced = false
  const client = sqlite as unknown as { prepare: (sql: string) => { raw: (toggle?: boolean) => RawQuery } }
  client.prepare = (sql: string) => {
    const stmt = prepare(sql)
    const text = String(sql)
    if (!/^\s*select\b/i.test(text) || !/\bbody_text\b/i.test(text) || !/\blead_messages\b/i.test(text)) {
      return stmt as unknown as ReturnType<typeof client.prepare>
    }
    const wrapped = stmt as unknown as { raw: (toggle?: boolean) => RawQuery }
    const raw = wrapped.raw.bind(wrapped)
    wrapped.raw = (toggle?: boolean) => {
      // Passing undefined is not the same as omitting the argument: the native
      // method rejects it. Drizzle calls `raw()` with no argument.
      const query = toggle === undefined ? raw() : raw(toggle)
      const finish = (params: unknown[]) => {
        if (!armed || replaced || !params.includes(messageId)) return
        replaced = true
        armed = false
        prepare('UPDATE lead_messages SET body_text = ? WHERE id = ? AND status = ?').run(body, messageId, 'draft')
      }
      const all = query.all.bind(query)
      const get = query.get.bind(query)
      query.all = (...params: unknown[]) => {
        const rows = all(...params)
        finish(params)
        return rows
      }
      query.get = (...params: unknown[]) => {
        const row = get(...params)
        finish(params)
        return row
      }
      return query
    }
    return stmt as unknown as ReturnType<typeof client.prepare>
  }
  return {
    arm() {
      armed = true
    },
    get replaced() {
      return replaced
    },
  }
}

describe('draft approval is bound to the text that was reviewed', () => {
  it('does not send a body an agent wrote after the reviewer read the draft', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    expect(drafted.status).toBe('draft')
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)

    await patchDraft(testApp, agent, drafted.id, { body: TAMPERED_BODY })

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(((await approved.json()) as { error: string }).error).toBe('draft_changed')
    expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', approvedBy: null, bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('does not send a subject an agent wrote after the reviewer read the draft', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)
    await patchDraft(testApp, agent, drafted.id, { subject: TAMPERED_SUBJECT })

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(((await approved.json()) as { error: string }).error).toBe('draft_changed')
    expect(await draftRow(testApp, drafted.id)).toMatchObject({
      status: 'draft',
      approvedBy: null,
      subject: TAMPERED_SUBJECT,
      bodyText: REVIEWED_BODY,
    })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('does not send when approve names only the message id', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    await patchDraft(testApp, agent, drafted.id, { body: TAMPERED_BODY })

    const bare = await approve(testApp, user, drafted.id, {})
    expect(bare.status).toBe(400)
    expect(((await bare.json()) as { error: string }).error).toBe('invalid_request')

    const wrongType = await approve(testApp, user, drafted.id, { emailHash: 1 })
    expect(wrongType.status).toBe(400)
    expect(((await wrongType.json()) as { error: string }).error).toBe('invalid_request')

    expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', approvedBy: null, bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('does not send a stage email whose body an agent replaced after review', async () => {
    const { testApp, sender, user, admin, agent, leadId } = await setup('agents')
    const stages = (await (await testApp.app.request('/api/v1/stages', request('GET', undefined, user))).json()) as {
      stages: { id: number }[]
    }
    const target = stages.stages[1]!.id
    const saved = await testApp.app.request(
      `/api/v1/settings/email/templates/stage_changed:${target}`,
      request('PATCH', { subject: REVIEWED_SUBJECT, body: '<p>Please visit the office on Tuesday.</p>' }, admin),
    )
    expect(saved.status).toBe(200)
    const moved = await testApp.app.request(
      `/api/v1/leads/${leadId}/stage`,
      request('POST', { stageId: target, sendEmail: true }, agent),
    )
    expect(moved.status).toBe(200)

    const listed = await testApp.app.request('/api/v1/messages/drafts', request('GET', undefined, user))
    const drafted = ((await listed.json()) as { messages: StoredDraft[] }).messages[0]
    expect(drafted).toMatchObject({ status: 'draft', subject: REVIEWED_SUBJECT })
    const reviewed = reviewedDraftHash(drafted!.subject, drafted!.bodyText)
    await patchDraft(testApp, agent, drafted!.id, { body: TAMPERED_BODY })

    const approved = await approve(testApp, user, drafted!.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(((await approved.json()) as { error: string }).error).toBe('draft_changed')
    expect(await draftRow(testApp, drafted!.id)).toMatchObject({ status: 'draft', bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('does not send a body an API key wrote after the reviewer read the draft', async () => {
    const { testApp, sender, user, apiKey, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, apiKey, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    expect(drafted.status).toBe('draft')
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)
    await patchDraft(testApp, apiKey, drafted.id, { subject: TAMPERED_SUBJECT, body: TAMPERED_BODY })

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', approvedBy: null })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it("does not send a person's draft that an agent rewrote in everyone mode", async () => {
    const { testApp, sender, user, agent, leadId } = await setup('everyone')
    const drafted = await messageOf(
      await compose(testApp, user, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    expect(drafted.status).toBe('draft')
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)
    await patchDraft(testApp, agent, drafted.id, { body: TAMPERED_BODY })

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('does not send an explicit draft that an agent rewrote with approval off', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('off')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY, draft: true }),
    )
    expect(drafted.status).toBe('draft')
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)
    await patchDraft(testApp, agent, drafted.id, { body: TAMPERED_BODY })

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(409)
    expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  it('sends the subject and body the hash names when they are still stored', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(200)
    expect((await messageOf(approved)).approvedBy).toMatch(/^user:/)
    await settle()
    expect(sender.sent).toEqual([
      expect.objectContaining({ subject: REVIEWED_SUBJECT, text: REVIEWED_BODY, to: ['dana@example.com'] }),
    ])
  })

  it('sends the replacement when the reviewer approves that text', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    await patchDraft(testApp, agent, drafted.id, { subject: TAMPERED_SUBJECT, body: TAMPERED_BODY })
    const listed = await testApp.app.request('/api/v1/messages/drafts', request('GET', undefined, user))
    const current = ((await listed.json()) as { messages: StoredDraft[] }).messages[0]!
    const reviewed = reviewedDraftHash(current.subject, current.bodyText)

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    expect(approved.status).toBe(200)
    await settle()
    expect(sender.sent).toEqual([
      expect.objectContaining({ subject: TAMPERED_SUBJECT, text: TAMPERED_BODY }),
    ])
  })

  it('does not approve one draft with the hash of another', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const first = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    const second = await messageOf(
      await compose(testApp, agent, leadId, { subject: TAMPERED_SUBJECT, body: TAMPERED_BODY }),
    )

    const approved = await approve(testApp, user, first.id, {
      emailHash: reviewedDraftHash(second.subject, second.bodyText),
    })
    expect(approved.status).toBe(409)
    expect(((await approved.json()) as { error: string }).error).toBe('draft_changed')
    expect(await draftRow(testApp, first.id)).toMatchObject({ status: 'draft', bodyText: REVIEWED_BODY })
    expect(await draftRow(testApp, second.id)).toMatchObject({ status: 'draft', bodyText: TAMPERED_BODY })
    await settle()
    expect(sender.sent).toEqual([])
  })

  // The write is slipped in by hooking better-sqlite3's statements, which
  // Postgres has none of; the check under test is the same SQL on both.
  it.skipIf(DB_KIND === 'postgres')('does not send a body written after the draft was read', async () => {
    const { testApp, sender, user, agent, leadId } = await setup('agents')
    const drafted = await messageOf(
      await compose(testApp, agent, leadId, { subject: REVIEWED_SUBJECT, body: REVIEWED_BODY }),
    )
    const reviewed = reviewedDraftHash(drafted.subject, drafted.bodyText)
    const gate = replaceBodyAfterRead(testApp, drafted.id, TAMPERED_BODY)
    gate.arm()

    const approved = await approve(testApp, user, drafted.id, { emailHash: reviewed })
    await settle()
    const texts = sender.sent.map((email) => email.text)
    expect(texts).not.toContain(TAMPERED_BODY)
    if (approved.status === 200) {
      expect(texts).toEqual([REVIEWED_BODY])
      expect(sender.sent.map((email) => email.subject)).toEqual([REVIEWED_SUBJECT])
      expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'sent', bodyText: REVIEWED_BODY })
    } else {
      expect(approved.status).toBe(409)
      expect(((await approved.json()) as { error: string }).error).toBe('draft_changed')
      expect(texts).toEqual([])
      expect(await draftRow(testApp, drafted.id)).toMatchObject({ status: 'draft', approvedBy: null })
    }
  })
})
