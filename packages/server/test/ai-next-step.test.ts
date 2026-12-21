import type { ModelProvider } from '@philo/contracts'
import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { readNextStep } from '../src/ai/next-step.ts'
import { leads } from '../src/db/schema.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// A proposed next step — ADR-0033, roadmap 12.5.

afterEach(async () => {
  await cleanupTestApps()
})

describe('readNextStep', () => {
  const clock = { today: '2027-01-10', now: '2027-01-10T09:00', hour: 9 }

  it('keeps a date and note the next-step update would take', () => {
    expect(
      readNextStep('{"at": "2027-01-12T14:30", "note": "Call about start date", "reason": "She asked."}', clock),
    ).toEqual({
      at: '2027-01-12T14:30',
      note: 'Call about start date',
      reason: 'She asked.',
    })
  })

  it('drops a past date, one beyond 90 days, a bad date, "nothing owed" and prose', () => {
    expect(readNextStep('{"at": "2027-01-09"}', clock)).toBeNull()
    expect(readNextStep('{"at": "2027-04-11"}', clock)).toBeNull()
    expect(readNextStep('{"at": "2027-02-30"}', clock)).toBeNull()
    expect(readNextStep('{"at": null}', clock)).toBeNull()
    expect(readNextStep('Call them tomorrow.', clock)).toBeNull()
  })

  it('cuts a long note to the next-step limit', () => {
    const answer = JSON.stringify({ at: '2027-01-11', note: 'x'.repeat(250), reason: 'r' })
    expect(readNextStep(answer, clock)?.note).toHaveLength(200)
  })
})

describe('POST /ai/leads/{id}/next-step', () => {
  it('proposes a step from the lead and writes nothing', async () => {
    const prompts: string[] = []
    let answer = ''
    const model: ModelProvider = {
      model: 'm',
      complete: async (request) => {
        prompts.push(request.messages[1]!.content)
        return { ok: true, text: answer, inputTokens: 1, outputTokens: 1 }
      },
    }
    const testApp = await createTestApp({ modelProvider: model })
    const auth = await setupAdmin(testApp)
    const headers = { 'content-type': 'application/json', authorization: auth }
    await testApp.app.request('/api/v1/settings/ai', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: true, baseUrl: 'https://models.example.com/v1', model: 'm' }),
    })
    const id = await submit(testApp, { name: 'Dana', email: 'dana@example.com', message: 'Call me next week' })
    const today = /Today: (\d{4}-\d{2}-\d{2})/

    answer = '{"at": "PLACEHOLDER"}'
    await testApp.app.request(`/api/v1/ai/leads/${id}/next-step`, { method: 'POST', headers })
    const day = today.exec(prompts[0]!)![1]!
    expect(prompts[0]).toContain('Call me next week')

    answer = JSON.stringify({ at: day, note: 'Call Dana back', reason: 'She asked for a call.' })
    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/next-step`, { method: 'POST', headers })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      suggestion: { at: day, note: 'Call Dana back', reason: 'She asked for a call.' },
    })
    const lead = (await (await testApp.app.request(`/api/v1/leads/${id}`, { headers })).json()) as {
      lead: { nextStep: unknown }
    }
    expect(lead.lead.nextStep).toBeNull()
  })
})

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${testApp.defaultFormKey}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}
