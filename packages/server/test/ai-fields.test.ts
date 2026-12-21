import type { ModelProvider } from '@philo/contracts'
import { asc } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { readSuggestions } from '../src/ai/fields.ts'
import { leads } from '../src/db/schema.ts'
import type { FieldDefinition } from '../src/fields/service.ts'
import { cleanupTestApps, createTestApp, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// Field suggestions from what the lead wrote — ADR-0033, roadmap 12.3.

afterEach(async () => {
  await cleanupTestApps()
})

function def(key: string, type: FieldDefinition['type'], options: string[] = []): FieldDefinition {
  return {
    id: 1,
    funnelId: 1,
    key,
    label: key.toUpperCase(),
    type,
    options: options.map((value) => ({ value, label: value })),
    intakeKeys: [],
    aiExcluded: false,
    position: 0,
    createdAt: '',
  }
}

describe('readSuggestions', () => {
  const source = 'Email from the lead: I have driven trucks for 7 years and hold a class A licence. I can start on 2027-01-04.'
  const fields = [def('years', 'number'), def('cdl', 'select', ['a', 'b']), def('start', 'date'), def('hazmat', 'boolean')]

  it('keeps values that fit their field and are quoted from the text', () => {
    const answer = JSON.stringify({
      suggestions: [
        { field: 'years', value: '7', quote: 'driven trucks for 7 years' },
        { field: 'cdl', value: 'a', quote: 'hold a class A licence' },
        { field: 'start', value: '2027-01-04', quote: 'I can start on 2027-01-04' },
      ],
    })
    expect(readSuggestions(answer, fields, source)).toEqual([
      { field: 'years', label: 'YEARS', value: 7, quote: 'driven trucks for 7 years' },
      { field: 'cdl', label: 'CDL', value: 'a', quote: 'hold a class A licence' },
      { field: 'start', label: 'START', value: '2027-01-04', quote: 'I can start on 2027-01-04' },
    ])
  })

  it('drops a quote not found in the text, a value that does not fit, an unknown field and a repeat', () => {
    const answer = JSON.stringify({
      suggestions: [
        { field: 'hazmat', value: true, quote: 'has a hazmat endorsement' },
        { field: 'cdl', value: 'c', quote: 'class A licence' },
        { field: 'salary', value: 50000, quote: 'trucks' },
        { field: 'years', value: 7, quote: '7 years' },
        { field: 'years', value: 8, quote: '7 years' },
      ],
    })
    expect(readSuggestions(answer, fields, source)).toEqual([{ field: 'years', label: 'YEARS', value: 7, quote: '7 years' }])
  })

  it('answers nothing for text that is not the JSON asked for', () => {
    expect(readSuggestions('I could not find anything.', fields, source)).toEqual([])
  })
})

describe('POST /ai/leads/{id}/fields', () => {
  it('suggests for empty fields only, never one marked "Not sent to AI", and writes nothing', async () => {
    const prompts: string[] = []
    const model: ModelProvider = {
      model: 'm',
      complete: async (request) => {
        prompts.push(request.messages[1]!.content)
        return {
          ok: true,
          text: JSON.stringify({ suggestions: [{ field: 'years', value: 7, quote: '7 years on the road' }] }),
          inputTokens: 1,
          outputTokens: 1,
        }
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
    const funnelId = ((await (await testApp.app.request('/api/v1/funnels', { headers })).json()) as { funnels: { id: number }[] })
      .funnels[0]!.id
    for (const body of [
      { key: 'years', label: 'Years driving', type: 'number' },
      { key: 'notes_private', label: 'Private notes', type: 'text', aiExcluded: true },
    ]) {
      await testApp.app.request(`/api/v1/funnels/${funnelId}/fields`, { method: 'POST', headers, body: JSON.stringify(body) })
    }
    const id = await submit(testApp, { name: 'Dana', email: 'dana@example.com', message: '7 years on the road' })

    const res = await testApp.app.request(`/api/v1/ai/leads/${id}/fields`, { method: 'POST', headers })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      suggestions: [{ field: 'years', label: 'Years driving', value: 7, quote: '7 years on the road' }],
    })
    expect(prompts[0]).toContain('- years (Years driving): number')
    expect(prompts[0]).not.toContain('notes_private')
    const lead = (await (await testApp.app.request(`/api/v1/leads/${id}`, { headers })).json()) as {
      lead: { fieldValues: Record<string, unknown> }
    }
    expect(lead.lead.fieldValues).toEqual({})
  })
})

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${testApp.defaultFormKey}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}
