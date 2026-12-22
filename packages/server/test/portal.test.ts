import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  bookings,
  bookingTypes,
  leadAttachments,
  leadEvents,
  leads,
  portalLinks,
  settings,
  stages,
  webChats,
} from '../src/db/schema.ts'
import { perTenant } from '../src/db/dialect.ts'
import { portalForm, submitPortalAnswers } from '../src/portal/answers.ts'
import { openPortal, portalLinkContext, portalLinkForMessage } from '../src/portal/service.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, TEST_PUBLIC_BASE_URL, type TestApp } from './support/app.ts'

// The lead portal — ADR-0041.

afterEach(async () => {
  await cleanupTestApps()
})

function send(method: string, body: unknown, authorization: string): RequestInit {
  return { method, headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

function multipart(entries: [string, string | File][]): RequestInit {
  const body = new FormData()
  for (const [name, value] of entries) body.append(name, value)
  return { method: 'POST', body }
}

async function setup(enabled = true) {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  if (enabled) {
    const res = await testApp.app.request('/api/v1/settings/portal', send('PATCH', { enabled: true }, authorization))
    expect(res.status).toBe(200)
  }
  const created = await testApp.app.request(
    '/api/v1/leads',
    jsonPost({ name: 'Dana', email: 'dana@example.com' }, { authorization }),
  )
  expect(created.status).toBe(201)
  const { lead } = (await created.json()) as { lead: { id: number } }
  return { testApp, authorization, leadId: lead.id }
}

async function issue(testApp: TestApp, authorization: string, leadId: number) {
  const res = await testApp.app.request(`/api/v1/leads/${leadId}/portal-link`, jsonPost({}, { authorization }))
  expect(res.status).toBe(201)
  const { portal } = (await res.json()) as { portal: { link: { url: string } } }
  return new URL(portal.link.url).pathname
}

async function stageOf(testApp: TestApp, leadId: number): Promise<number> {
  const [row] = await testApp.db.select({ stageId: leads.currentStageId }).from(leads).where(eq(leads.id, leadId))
  return row!.stageId
}

describe('the lead portal', () => {
  it('is off until an admin turns it on', async () => {
    const { testApp, authorization, leadId } = await setup(false)
    const res = await testApp.app.request(`/api/v1/leads/${leadId}/portal-link`, jsonPost({}, { authorization }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'portal_off' })
    expect(await portalLinkForMessage(testApp.tenant, leadId)).toBeUndefined()
    expect(await portalLinkContext(testApp.tenant, leadId, ['{{portal_link}}'])).toBe('')
  })

  it('shows a neutral status, never the stage name, behind headers that keep the token private', async () => {
    const { testApp, authorization, leadId } = await setup()
    const path = await issue(testApp, authorization, leadId)
    const res = await testApp.app.request(path)
    expect(res.status).toBe(200)
    const page = await res.text()
    expect(page).toContain('We have your details and will be in touch.')
    expect(page).toContain('Hi Dana,')
    expect(page).not.toContain('>New<')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  it('shows the stage’s own words for leads', async () => {
    const { testApp, authorization, leadId } = await setup()
    const stageId = await stageOf(testApp, leadId)
    const patch = await testApp.app.request(
      `/api/v1/stages/${stageId}`,
      send('PATCH', { portalLabel: '  Application received ', portalMessage: 'We read every one <b>.' }, authorization),
    )
    expect(patch.status).toBe(200)
    const { stage } = (await patch.json()) as { stage: { portalLabel: string; portalMessage: string } }
    expect(stage.portalLabel).toBe('Application received')
    const page = await (await testApp.app.request(await issue(testApp, authorization, leadId))).text()
    expect(page).toContain('<strong>Application received</strong>')
    expect(page).toContain('We read every one &lt;b&gt;.')
    expect(page).not.toContain('We have your details')

    const tooLong = await testApp.app.request(
      `/api/v1/stages/${stageId}`,
      send('PATCH', { portalLabel: 'x'.repeat(121) }, authorization),
    )
    expect(tooLong.status).toBe(400)
  })

  it('voids the old link when a new one is issued, and on revoke', async () => {
    const { testApp, authorization, leadId } = await setup()
    const first = await issue(testApp, authorization, leadId)
    const second = await issue(testApp, authorization, leadId)
    expect(second).not.toBe(first)
    expect((await testApp.app.request(first)).status).toBe(404)
    expect((await testApp.app.request(second)).status).toBe(200)

    const state = await testApp.app.request(`/api/v1/leads/${leadId}/portal-link`, { headers: { authorization } })
    const { portal } = (await state.json()) as {
      portal: { enabled: boolean; link: { url: string; lastUsedAt: string } }
    }
    expect(portal.enabled).toBe(true)
    expect(new URL(portal.link.url).pathname).toBe(second)
    expect(portal.link.lastUsedAt).not.toBeNull()

    const revoked = await testApp.app.request(`/api/v1/leads/${leadId}/portal-link`, {
      method: 'DELETE',
      headers: { authorization },
    })
    expect(revoked.status).toBe(204)
    expect((await testApp.app.request(second)).status).toBe(404)
  })

  it('answers every bad link the same way', async () => {
    const { testApp } = await setup()
    const shaped = await testApp.app.request(`/p/${'a'.repeat(43)}`)
    const odd = await testApp.app.request('/p/not-a-token')
    expect(shaped.status).toBe(404)
    expect(odd.status).toBe(404)
    expect(await shaped.text()).toContain('This link no longer works')
  })

  it('repeats the same link in messages and keeps it alive while they are sent', async () => {
    const { testApp, leadId } = await setup()
    const start = new Date('2027-01-01T00:00:00Z')
    const url = await portalLinkForMessage(testApp.tenant, leadId, start)
    expect(url).toBeDefined()
    const later = new Date(start.getTime() + 20 * 24 * 60 * 60 * 1000)
    expect(await portalLinkForMessage(testApp.tenant, leadId, later)).toBe(url)
    const token = new URL(url!).pathname.split('/').at(-1)!
    // Thirty days from the second message, not the first.
    expect(await openPortal(testApp.db, token, new Date(later.getTime() + 29 * 24 * 60 * 60 * 1000))).toBeDefined()
    expect(await openPortal(testApp.db, token, new Date(later.getTime() + 31 * 24 * 60 * 60 * 1000))).toBeUndefined()

    // Past its life, the next message carries a new link.
    const fresh = await portalLinkForMessage(
      testApp.tenant,
      leadId,
      new Date(later.getTime() + 40 * 24 * 60 * 60 * 1000),
    )
    expect(fresh).not.toBe(url)
    expect(await testApp.db.select().from(portalLinks).where(eq(portalLinks.leadId, leadId))).toHaveLength(2)
  })

  it('speaks the lead language', async () => {
    const { testApp, authorization, leadId } = await setup()
    await testApp.db
      .insert(settings)
      .values({ key: 'business.lead_language', value: 'es' })
      .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value: 'es' } })
    const page = await (await testApp.app.request(await issue(testApp, authorization, leadId))).text()
    expect(page).toContain('<html lang="es">')
    expect(page).toContain('Tenemos tus datos')
  })

  describe('requests', () => {
    async function withRequests(testApp: TestApp, authorization: string, leadId: number) {
      const stageId = await stageOf(testApp, leadId)
      const [stage] = await testApp.db.select({ funnelId: stages.pipelineId }).from(stages).where(eq(stages.id, stageId))
      for (const field of [
        { key: 'years', label: 'Years driving', type: 'number' },
        { key: 'licence', label: 'Licence class', type: 'select', options: ['A', 'B'] },
      ]) {
        const res = await testApp.app.request(
          `/api/v1/funnels/${stage!.funnelId}/fields`,
          send('POST', field, authorization),
        )
        expect(res.status).toBe(201)
      }
      const requests = {
        fields: ['years', 'licence'],
        files: [{ id: 'licence_scan', label: 'A photo of your licence', help: null, accept: 'images' }],
      }
      const patch = await testApp.app.request(
        `/api/v1/stages/${stageId}`,
        send('PATCH', { portalRequests: requests }, authorization),
      )
      expect(patch.status).toBe(200)
      const { stage: saved } = (await patch.json()) as { stage: { portalRequests: unknown } }
      expect(saved.portalRequests).toEqual({ ...requests, meetings: [] })
      return stageId
    }

    it('refuses fields the funnel does not have', async () => {
      const { testApp, authorization, leadId } = await setup()
      const stageId = await stageOf(testApp, leadId)
      const res = await testApp.app.request(
        `/api/v1/stages/${stageId}`,
        send('PATCH', { portalRequests: { fields: ['nope'], files: [] } }, authorization),
      )
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_portal_requests' })
    })

    it('asks for what is missing and stores the answers on the lead', async () => {
      const { testApp, authorization, leadId } = await setup()
      await withRequests(testApp, authorization, leadId)
      const path = await issue(testApp, authorization, leadId)
      const page = await (await testApp.app.request(path)).text()
      expect(page).toContain('What we still need')
      expect(page).toContain('Years driving')
      expect(page).toContain('A photo of your licence')
      expect(page).toContain('enctype="multipart/form-data"')

      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])], 'licence.png', {
        type: 'image/png',
      })
      const res = await testApp.app.request(
        path,
        multipart([
          ['field__years', '7'],
          ['file__licence_scan', png],
        ]),
      )
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toBe(`${path}?sent=1`)

      const [lead] = await testApp.db.select({ fieldValues: leads.fieldValues }).from(leads).where(eq(leads.id, leadId))
      expect(JSON.parse(lead!.fieldValues)).toMatchObject({ years: 7 })
      const files = await testApp.db.select().from(leadAttachments).where(eq(leadAttachments.leadId, leadId))
      expect(files).toHaveLength(1)
      const events = await testApp.db
        .select({ payload: leadEvents.payload, actor: leadEvents.actor })
        .from(leadEvents)
        .where(eq(leadEvents.type, 'portal_answered'))
      expect(events).toEqual([
        { payload: JSON.stringify({ fields: ['years'], files: ['licence_scan'], fileCount: 1 }), actor: 'lead' },
      ])

      // Only the licence class is still open now.
      const after = await (await testApp.app.request(`${path}?sent=1`)).text()
      expect(after).toContain('Thanks, we got it.')
      expect(after).toContain('Licence class')
      expect(after).not.toContain('Years driving')
      expect(after).not.toContain('A photo of your licence')
      expect(after).not.toContain('>7<')
    })

    it('keeps asking for a file that could not be stored', async () => {
      const { testApp, authorization, leadId } = await setup()
      await withRequests(testApp, authorization, leadId)
      const changes: string[] = []
      testApp.tenant.feed.listen((event) => changes.push(event.type))
      const scan = new File([new Uint8Array(20)], 'licence.png', { type: 'image/png' })
      const result = await submitPortalAnswers(
        testApp.tenant,
        leadId,
        { field__years: '7', file__licence_scan: scan },
        { quota: { leadBytes: 1, totalBytes: 1 }, language: 'en' },
      )
      expect(result).toMatchObject({ ok: false, errors: { file__licence_scan: expect.any(String) } })
      const open = (await portalForm(testApp.db, leadId)).questions.map((question) => question.id)
      expect(open).toContain('file__licence_scan')
      expect(open).not.toContain('field__years')
      expect(changes).toEqual(['lead.updated'])
    })

    it('keeps the answers and says what is wrong when one does not fit', async () => {
      const { testApp, authorization, leadId } = await setup()
      await withRequests(testApp, authorization, leadId)
      const path = await issue(testApp, authorization, leadId)
      const res = await testApp.app.request(
        path,
        multipart([
          ['field__years', 'lots'],
          ['field__licence', 'B'],
        ]),
      )
      expect(res.status).toBe(400)
      const page = await res.text()
      expect(page).toContain('class="error"')
      const [lead] = await testApp.db.select({ fieldValues: leads.fieldValues }).from(leads).where(eq(leads.id, leadId))
      expect(JSON.parse(lead!.fieldValues)).not.toHaveProperty('licence')
    })

    it('refuses an empty post and a dead link', async () => {
      const { testApp, authorization, leadId } = await setup()
      await withRequests(testApp, authorization, leadId)
      const path = await issue(testApp, authorization, leadId)
      const empty = await testApp.app.request(path, multipart([['field__years', '']]))
      expect(empty.status).toBe(400)
      expect(await empty.text()).toContain('Fill in at least one answer or add a file.')
      const gone = await testApp.app.request(`/p/${'x'.repeat(43)}`, multipart([['field__years', '3']]))
      expect(gone.status).toBe(404)
    })
  })

  describe('meetings and messages', () => {
    async function meetingType(testApp: TestApp, leadId: number, slug: string, name: string): Promise<number> {
      const stageId = await stageOf(testApp, leadId)
      const [stage] = await testApp.db.select({ funnelId: stages.pipelineId }).from(stages).where(eq(stages.id, stageId))
      const [type] = await testApp.db
        .insert(bookingTypes)
        .values({ pipelineId: stage!.funnelId, slug, name, durationMinutes: 30, availability: '{}' })
        .returning({ id: bookingTypes.id })
      return type!.id
    }

    it('lists upcoming meetings and offers the stage’s meeting types', async () => {
      const { testApp, authorization, leadId } = await setup()
      const call = await meetingType(testApp, leadId, 'intro-call', 'Intro call')
      const tour = await meetingType(testApp, leadId, 'site-tour', 'Site tour')
      const startsAt = new Date(Date.now() + 3 * 86_400_000)
      await testApp.db.insert(bookings).values({
        typeId: call,
        leadId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 30 * 60_000),
        status: 'booked',
        uid: 'u1@philo',
        cancelToken: 'cancel-token-1',
        createdAt: new Date(),
      })
      const stageId = await stageOf(testApp, leadId)
      const refused = await testApp.app.request(
        `/api/v1/stages/${stageId}`,
        send('PATCH', { portalRequests: { fields: [], files: [], meetings: [9999] } }, authorization),
      )
      expect(refused.status).toBe(400)
      const patch = await testApp.app.request(
        `/api/v1/stages/${stageId}`,
        send('PATCH', { portalRequests: { fields: [], files: [], meetings: [tour] } }, authorization),
      )
      expect(patch.status).toBe(200)

      const page = await (await testApp.app.request(await issue(testApp, authorization, leadId))).text()
      expect(page).toContain('Your meetings')
      expect(page).toContain('Intro call')
      expect(page).toContain('/b/cancel/cancel-token-1')
      expect(page).toMatch(/href="[^"]*\/b\/intro-call\?t=[^"]+">Book another time/)
      expect(page).toMatch(/href="[^"]*\/b\/site-tour\?t=[^"]+">Book a time: Site tour/)
      expect(page).not.toContain('Message us')
    })

    it('opens a chat already tied to the lead when chat is on', async () => {
      const { testApp, authorization, leadId } = await setup()
      const on = await testApp.app.request('/api/v1/settings/chat', send('PATCH', { enabled: true }, authorization))
      expect(on.status).toBe(200)
      const path = await issue(testApp, authorization, leadId)
      const token = path.split('/').at(-1)!
      const res = await testApp.app.request(path)
      const page = await res.text()
      expect(page).toContain('Message us')
      expect(page).toContain(`data-portal="${token}"`)
      expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'")

      const own = new URL(TEST_PUBLIC_BASE_URL).origin
      const start = (body: unknown) =>
        testApp.app.request('/api/chat', {
          method: 'POST',
          headers: { origin: own, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      expect((await start({})).status).toBe(404)
      expect((await start({ portal: 'x'.repeat(43) })).status).toBe(404)
      const started = await start({ portal: token })
      expect(started.status).toBe(201)
      const { token: chatToken } = (await started.json()) as { token: string }
      const chats = await testApp.db.select({ leadId: webChats.leadId, origin: webChats.origin }).from(webChats)
      expect(chats).toEqual([{ leadId, origin: own }])

      // The widget's later reads come same-origin, without an Origin header.
      const read = await testApp.app.request('/api/chat', {
        headers: { 'sec-fetch-site': 'same-origin', 'x-philo-chat': chatToken },
      })
      expect(read.status).toBe(200)
    })
  })
})
