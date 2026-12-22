import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { buildContext, renderBodyResult } from '../src/email/render.ts'
import { leadEvents, leads, siteVisitors, siteVisits } from '../src/db/schema.ts'
import type { ChangeEvent } from '../src/events/feed.ts'
import { startVisitAlerts } from '../src/tracking/alerts.ts'
import { ensureReplyToken } from '../src/inbound/tokens.ts'
import {
  pruneAnonymousVisits,
  recordPageView,
  VISIT_ALERT_GAP_MS,
  VISIT_GAP_MS,
  type PageView,
} from '../src/tracking/service.ts'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// Website activity — ADR-0037, roadmap 16.1.

afterEach(async () => {
  await cleanupTestApps()
})

const SITE = 'https://www.example.com'
const VISITOR = 'AbCdEfGhIjKlMnOpQrStUv'

async function turnOn(testApp: TestApp, admin: string) {
  const response = await testApp.app.request('/api/v1/settings/tracking', {
    method: 'PATCH',
    headers: { authorization: admin, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, origins: [`${SITE}/any/path`] }),
  })
  expect(response.status).toBe(200)
}

function view(body: Record<string, unknown>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { origin: SITE, 'content-type': 'text/plain', ...headers },
    body: JSON.stringify(body),
  }
}

function pageView(path: string, extra: Partial<PageView> = {}): PageView {
  return { visitorId: VISITOR, path, referrerHost: undefined, attribution: {}, token: undefined, ...extra }
}

describe('tracking settings', () => {
  it('keeps origins only, refuses anything else, and gives the tag to paste', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await turnOn(testApp, admin)
    const read = (await (
      await testApp.app.request('/api/v1/settings/tracking', { headers: { authorization: admin } })
    ).json()) as { tracking: { enabled: boolean; origins: string[]; retentionDays: number; scriptTag: string } }
    expect(read.tracking).toEqual({
      enabled: true,
      origins: [SITE],
      retentionDays: 30,
      scriptTag: '<script src="http://localhost:3000/t.js" async></script>',
    })
    const bad = await testApp.app.request('/api/v1/settings/tracking', {
      method: 'PATCH',
      headers: { authorization: admin, 'content-type': 'application/json' },
      body: JSON.stringify({ origins: ['ftp://example.com'] }),
    })
    expect(await bad.json()).toEqual({ error: 'invalid_origins' })
  })
})

describe('the script and page views', () => {
  it('serves the script to any site', async () => {
    const testApp = await createTestApp()
    const response = await testApp.app.request('/t.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/javascript/)
    expect(await response.text()).toContain('globalPrivacyControl')
  })

  it('takes page views only from a listed site, and none from a browser that opted out', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    expect((await testApp.app.request('/api/t', view({ v: VISITOR, p: '/' }))).status).toBe(403)
    await turnOn(testApp, admin)
    expect(
      (await testApp.app.request('/api/t', view({ v: VISITOR, p: '/' }, { origin: 'https://evil.example' }))).status,
    ).toBe(403)

    const ok = await testApp.app.request(
      '/api/t',
      view({ v: VISITOR, p: '/pricing?plan=pro', r: 'News.Example.org', u: { utm_source: 'news' } }),
    )
    expect(ok.status).toBe(204)
    expect(ok.headers.get('access-control-allow-origin')).toBe(SITE)
    expect((await testApp.app.request('/api/t', view({ v: VISITOR, p: '/about' }, { 'sec-gpc': '1' }))).status).toBe(
      204,
    )
    expect((await testApp.app.request('/api/t', view({ v: 'short', p: '/' }))).status).toBe(400)

    const visits = await testApp.db.select().from(siteVisits)
    expect(visits).toHaveLength(1)
    expect(visits[0]).toMatchObject({
      landingPath: '/pricing',
      referrerHost: 'news.example.org',
      pageCount: 1,
      leadId: null,
      attribution: JSON.stringify({ utmSource: 'news' }),
    })
  })

  it('groups page views into visits 30 minutes apart, and caps what it keeps', async () => {
    const testApp = await createTestApp()
    const start = new Date('2027-01-04T10:00:00Z')
    await recordPageView(testApp.tenant, pageView('/'), start)
    await recordPageView(testApp.tenant, pageView('/pricing'), new Date(start.getTime() + 60_000))
    await recordPageView(testApp.tenant, pageView('/blog'), new Date(start.getTime() + 60_000 + VISIT_GAP_MS))
    const visits = await testApp.db.select().from(siteVisits).orderBy(siteVisits.id)
    expect(visits.map((visit) => [visit.landingPath, visit.pageCount])).toEqual([
      ['/', 2],
      ['/blog', 1],
    ])
  })
})

describe('joining visits to a lead', () => {
  it('joins past and later visits when the visitor sends a form', async () => {
    const testApp = await createTestApp()
    await recordPageView(testApp.tenant, pageView('/pricing'), new Date(Date.now() - 3 * 86_400_000))
    const posted = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com', _vid: VISITOR }),
    )
    expect(posted.status).toBe(201)
    const [lead] = await testApp.db.select({ id: leads.id, fields: leads.fields }).from(leads)
    expect(JSON.parse(lead!.fields)).not.toHaveProperty('_vid')
    await recordPageView(testApp.tenant, pageView('/careers'), new Date())
    const visits = await testApp.db.select({ leadId: siteVisits.leadId }).from(siteVisits)
    expect(visits).toEqual([{ leadId: lead!.id }, { leadId: lead!.id }])
  })

  it('joins from a tracked email link, and the link carries the lead’s token', async () => {
    const testApp = await createTestApp()
    const posted = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com' }),
    )
    expect(posted.status).toBe(201)
    const [lead] = await testApp.db.select().from(leads)
    const token = (await ensureReplyToken(testApp.db, lead!.id))!
    const context = buildContext(lead! as never, {
      businessName: 'Acme',
      fromName: '',
      funnelName: 'Hiring',
      appUrl: 'http://localhost',
    })
    context.site_token = token
    const rendered = renderBodyResult('<a href="{{track_link "https://www.example.com/jobs?x=1"}}">Jobs</a>', context)
    expect(rendered).toEqual({
      ok: true,
      value: `<a href="https://www.example.com/jobs?x&#x3D;1&amp;philo_t&#x3D;${token}">Jobs</a>`,
    })

    await recordPageView(testApp.tenant, pageView('/jobs', { token }), new Date())
    expect(await testApp.db.select({ leadId: siteVisits.leadId }).from(siteVisits)).toEqual([{ leadId: lead!.id }])
  })
})

describe('a known lead back on the site', () => {
  it('puts each new visit on the timeline and alerts at most once a day', async () => {
    const testApp = await createTestApp()
    const posted = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com', _vid: VISITOR }),
    )
    expect(posted.status).toBe(201)
    const [lead] = await testApp.db.select({ id: leads.id }).from(leads)
    const changes: ChangeEvent[] = []
    testApp.tenant.feed.listen((event) => {
      if (event.type === 'lead.visited') changes.push(event)
    })
    const alerts: { title: string; body: string }[] = []
    testApp.tenant.live.listen((notification) => {
      alerts.push({ title: notification.title, body: notification.body })
    })
    const stop = startVisitAlerts({ tenant: testApp.tenant })

    const start = Date.now()
    await recordPageView(testApp.tenant, pageView('/pricing', { referrerHost: 'news.example.org' }), new Date(start))
    // Same visit: nothing new.
    await recordPageView(testApp.tenant, pageView('/jobs'), new Date(start + 60_000))
    // A new visit the same day: on the timeline, no alert.
    await recordPageView(testApp.tenant, pageView('/faq'), new Date(start + VISIT_GAP_MS + 120_000))
    // A day later: alerted again.
    await recordPageView(testApp.tenant, pageView('/apply'), new Date(start + VISIT_ALERT_GAP_MS + 60_000))
    await new Promise((resolve) => setTimeout(resolve, 50))
    stop()

    expect(changes.map((event) => [event.data.leadId, event.data.visit?.landingPath, event.data.visit?.alert])).toEqual(
      [
        [lead!.id, '/pricing', true],
        [lead!.id, '/faq', false],
        [lead!.id, '/apply', true],
      ],
    )
    expect(changes[0]!.data.visit?.referrerHost).toBe('news.example.org')
    const events = await testApp.db
      .select({ type: leadEvents.type, payload: leadEvents.payload, actor: leadEvents.actor })
      .from(leadEvents)
      .where(eq(leadEvents.type, 'site_visited'))
    expect(events.map((event) => [JSON.parse(event.payload).landingPath, event.actor])).toEqual([
      ['/pricing', 'lead'],
      ['/faq', 'lead'],
      ['/apply', 'lead'],
    ])
    expect(alerts).toEqual([
      { title: 'Kim is back on your site', body: 'Landed on /pricing' },
      { title: 'Kim is back on your site', body: 'Landed on /apply' },
    ])
  })

  it('says nothing about a visitor who is not a lead, or a lead held as spam', async () => {
    const testApp = await createTestApp()
    const changes: ChangeEvent[] = []
    testApp.tenant.feed.listen((event) => {
      if (event.type === 'lead.visited') changes.push(event)
    })
    await recordPageView(testApp.tenant, pageView('/pricing'), new Date())
    const posted = await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com', _vid: VISITOR }),
    )
    expect(posted.status).toBe(201)
    await testApp.db.update(leads).set({ isSpam: true })
    await recordPageView(testApp.tenant, pageView('/faq'), new Date(Date.now() + VISIT_GAP_MS + 60_000))
    expect(changes).toEqual([])
    expect(await testApp.db.select().from(leadEvents).where(eq(leadEvents.type, 'site_visited'))).toEqual([])
  })
})

describe('keeping and deleting', () => {
  it('prunes old anonymous visits, keeps leads’ visits, and deletes them with the lead', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const old = new Date(Date.now() - 40 * 86_400_000)
    await recordPageView(testApp.tenant, pageView('/old'), old)
    await recordPageView(testApp.tenant, pageView('/kept', { visitorId: 'ZyXwVuTsRqPoNmLkJiHgFe' }), old)
    await testApp.app.request(
      `/api/intake/${defaultFormKey(testApp)}`,
      jsonPost({ name: 'Kim', email: 'kim@example.com', _vid: 'ZyXwVuTsRqPoNmLkJiHgFe' }),
    )
    expect(await pruneAnonymousVisits(testApp.tenant)).toBe(1)
    const [lead] = await testApp.db.select({ id: leads.id }).from(leads)
    const listed = (await (
      await testApp.app.request(`/api/v1/leads/${lead!.id}/visits`, { headers: { authorization: admin } })
    ).json()) as { visits: { landingPath: string; pages: { path: string }[] }[] }
    expect(listed.visits.map((visit) => [visit.landingPath, visit.pages.map((page) => page.path)])).toEqual([
      ['/kept', ['/kept']],
    ])

    const deleted = await testApp.app.request(`/api/v1/leads/${lead!.id}`, {
      method: 'DELETE',
      headers: { authorization: admin },
    })
    expect(deleted.status).toBeLessThan(300)
    expect(await testApp.db.select().from(siteVisits)).toEqual([])
    expect(await testApp.db.select().from(siteVisitors).where(eq(siteVisitors.leadId, lead!.id))).toEqual([])
  })
})
