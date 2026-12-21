import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// Form definitions over REST — ADR-0032.

afterEach(async () => {
  await cleanupTestApps()
})

interface FormAnswer {
  form: {
    id: number
    funnelId: number
    formKey: string
    pageUrl: string | null
    definition: { title: string; submitLabel: string } | null
  }
}

async function setup() {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  const funnels = (await (await testApp.app.request('/api/v1/funnels', { headers: { authorization } })).json()) as {
    funnels: { id: number; forms: { id: number; pageUrl: string | null; hasPage: boolean }[] }[]
  }
  return { testApp, authorization, funnelId: funnels.funnels[0]!.id, formId: funnels.funnels[0]!.forms[0]!.id }
}

function patchForm(testApp: TestApp, authorization: string, id: number, body: unknown) {
  return testApp.app.request(`/api/v1/forms/${id}`, {
    method: 'PATCH',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const DEFINITION = {
  title: 'Apply to drive',
  questions: [
    { id: 'your_name', kind: 'contact', contact: 'name', label: 'Your name' },
    { id: 'your_email', kind: 'contact', contact: 'email', label: 'Email', required: true },
    { id: 'years', kind: 'field', field: 'years', label: 'Years driving' },
  ],
}

describe('forms', () => {
  it('serves no page until a definition is set, then names its address', async () => {
    const { testApp, authorization, funnelId, formId } = await setup()
    const before = (await (
      await testApp.app.request(`/api/v1/forms/${formId}`, { headers: { authorization } })
    ).json()) as FormAnswer
    expect(before.form).toMatchObject({ id: formId, funnelId, definition: null, pageUrl: null })

    const field = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/fields`,
      jsonPost({ key: 'years', label: 'Years', type: 'number' }, { authorization }),
    )
    expect(field.status).toBe(201)
    const res = await patchForm(testApp, authorization, formId, { definition: DEFINITION })
    expect(res.status).toBe(200)
    const after = (await res.json()) as FormAnswer
    expect(after.form.definition).toMatchObject({ title: 'Apply to drive', submitLabel: 'Send' })
    expect(after.form.pageUrl).toMatch(new RegExp(`/f/${after.form.formKey}$`))

    const funnels = (await (await testApp.app.request('/api/v1/funnels', { headers: { authorization } })).json()) as {
      funnels: { forms: { id: number; hasPage: boolean; pageUrl: string | null }[] }[]
    }
    expect(funnels.funnels[0]!.forms[0]).toMatchObject({ hasPage: true, pageUrl: after.form.pageUrl })

    const cleared = (await (await patchForm(testApp, authorization, formId, { definition: null })).json()) as FormAnswer
    expect(cleared.form).toMatchObject({ definition: null, pageUrl: null })
  })

  it('refuses a definition that could not file a lead, naming the part', async () => {
    const { testApp, authorization, formId } = await setup()
    const res = await patchForm(testApp, authorization, formId, {
      definition: { title: 'Hi', questions: [{ id: 'n', kind: 'contact', contact: 'name', label: 'Name' }] },
    })
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'invalid_definition', key: 'questions' })

    const unknownField = await patchForm(testApp, authorization, formId, { definition: DEFINITION })
    expect(await unknownField.json()).toEqual({ error: 'invalid_definition', key: 'questions[2].field' })

    expect((await patchForm(testApp, authorization, formId, {})).status).toBe(400)
    expect((await patchForm(testApp, authorization, 99_999, { definition: null })).status).toBe(404)
  })

  it('lets any user read a form, and only an admin set its page', async () => {
    const { testApp, formId } = await setup()
    const user = await operatorAuth(testApp, await createPerson(testApp))
    expect((await testApp.app.request(`/api/v1/forms/${formId}`, { headers: { authorization: user } })).status).toBe(
      200,
    )
    expect((await patchForm(testApp, user, formId, { definition: null })).status).toBe(403)
  })
})
