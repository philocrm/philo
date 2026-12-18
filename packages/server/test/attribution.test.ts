import { afterEach, describe, expect, it } from 'vitest'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

interface Lead {
  id: number
  email: string | null
  fields: Record<string, unknown>
  attribution: Record<string, string>
}

async function submitForm(testApp: TestApp, body: string): Promise<void> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  expect(res.status).toBe(201)
}

async function list(testApp: TestApp, authorization: string, query = ''): Promise<Lead[]> {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { leads: Lead[] }).leads
}

describe('lead attribution (ADR-0018)', () => {
  it('captures the first touch at intake and keeps the keys in fields as sent', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await submitForm(
      testApp,
      new URLSearchParams({
        email: 'dana@example.com',
        utm_source: 'Facebook',
        utm_medium: 'paid_social',
        utm_campaign: 'winter-drivers',
        _referrer: 'm.facebook.example.com',
        _landing_page: '/apply',
        fbclid: 'IwAR0abc',
        utm_term: 'x'.repeat(201),
      }).toString(),
    )
    const [lead] = await list(testApp, auth)
    expect(lead!.attribution).toEqual({
      utmSource: 'Facebook',
      utmMedium: 'paid_social',
      utmCampaign: 'winter-drivers',
      referrerHost: 'm.facebook.example.com',
      landingPath: '/apply',
      fbclid: 'IwAR0abc',
    })
    // The over-long term is dropped from attribution, never from the intake record.
    expect(lead!.fields).toMatchObject({ utm_source: 'Facebook', utm_term: 'x'.repeat(201), _referrer: 'm.facebook.example.com' })
  })

  it('gives a lead with no tags, or one entered through the API, an empty record that no update changes', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await submitForm(testApp, 'email=plain%40example.com')
    const created = await testApp.app.request('/api/v1/leads', {
      ...jsonPost({ email: 'typed@example.com', fields: { utm_source: 'google' }, attribution: { utmSource: 'forged' } }),
      headers: { 'content-type': 'application/json', authorization: auth },
    })
    expect(created.status).toBe(201)
    const { lead } = (await created.json()) as { lead: Lead }
    expect(lead.attribution).toEqual({})
    const patched = await testApp.app.request(`/api/v1/leads/${lead.id}`, {
      ...jsonPost({ name: 'Typed', attribution: { utmSource: 'forged' } }),
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: auth },
    })
    expect(patched.status).toBe(200)
    expect(((await patched.json()) as { lead: Lead }).lead.attribution).toEqual({})
    expect((await list(testApp, auth)).map((row) => row.attribution)).toEqual([{}, {}])
  })

  it('filters by source, medium and campaign, ignoring case', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await submitForm(testApp, 'email=a%40example.com&utm_source=Facebook&utm_medium=cpc&utm_campaign=Spring')
    await submitForm(testApp, 'email=b%40example.com&utm_source=facebook&utm_medium=email&utm_campaign=spring')
    await submitForm(testApp, 'email=c%40example.com&utm_source=google&utm_medium=cpc')
    const emails = async (query: string) => (await list(testApp, auth, query)).map((lead) => lead.email).toSorted()

    expect(await emails('?utmSource=FACEBOOK')).toEqual(['a@example.com', 'b@example.com'])
    expect(await emails('?utmMedium=cpc')).toEqual(['a@example.com', 'c@example.com'])
    expect(await emails('?utmSource=facebook&utmMedium=cpc')).toEqual(['a@example.com'])
    expect(await emails('?utmCampaign=%20spring%20')).toEqual(['a@example.com', 'b@example.com'])
    expect(await emails('?utmSource=')).toHaveLength(3)
    expect(await emails('?utmSource=face')).toEqual([])

    const tooLong = await testApp.app.request(`/api/v1/leads?utmSource=${'x'.repeat(201)}`, { headers: { authorization: auth } })
    expect(tooLong.status).toBe(400)
  })
})
