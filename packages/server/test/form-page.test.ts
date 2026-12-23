import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { intakeForms, leadAttachments, leads, pipelines, settings } from '../src/db/schema.ts'
import { perTenant } from '../src/db/dialect.ts'
import { embedScript } from '../src/forms/page.ts'
import { signFormToken, tokenSecret } from '../src/forms/token.ts'
import { cleanupTestApps, createTestApp, defaultFormKey, jsonPost, setupAdmin, type TestApp } from './support/app.ts'

// The page Philo serves for a form — ADR-0032.

afterEach(async () => {
  await cleanupTestApps()
})

const DEFINITION = {
  title: 'Drive with <us>',
  intro: 'Takes two minutes.',
  questions: [
    { id: 'your_name', kind: 'contact', contact: 'name', label: 'Your name' },
    { id: 'your_email', kind: 'contact', contact: 'email', label: 'Email', required: true },
    { id: 'has_cdl', kind: 'field', field: 'cdl', label: 'Do you hold a CDL?', required: true },
    {
      id: 'cdl_years',
      kind: 'text',
      label: 'How many years?',
      required: true,
      showIf: { question: 'has_cdl', answers: ['yes'] },
    },
    { id: 'resume', kind: 'file', label: 'Résumé', accept: 'documents' },
    { id: 'agree', kind: 'consent', label: 'You may contact me about this job.', required: true },
  ],
}

async function setup(definition: unknown = DEFINITION) {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  const [funnel] = await testApp.db.select({ id: pipelines.id }).from(pipelines).orderBy(asc(pipelines.id)).limit(1)
  const field = await testApp.app.request(
    `/api/v1/funnels/${funnel!.id}/fields`,
    jsonPost({ key: 'cdl', label: 'CDL', type: 'boolean' }, { authorization }),
  )
  expect(field.status).toBe(201)
  const formKey = defaultFormKey(testApp)
  const [form] = await testApp.db
    .select({ id: intakeForms.id })
    .from(intakeForms)
    .where(eq(intakeForms.formKey, formKey))
  const set = await testApp.app.request(`/api/v1/forms/${form!.id}`, {
    method: 'PATCH',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ definition }),
  })
  expect(set.status).toBe(200)
  return { testApp, formKey }
}

/** A token as a page served `secondsAgo` ago would carry. */
async function token(testApp: TestApp, formKey: string, secondsAgo = 10): Promise<string> {
  return signFormToken(await tokenSecret(testApp.db), formKey, new Date(Date.now() - secondsAgo * 1000))
}

function post(testApp: TestApp, formKey: string, data: FormData) {
  return testApp.app.request(`/api/intake/${formKey}`, { method: 'POST', body: data })
}

async function pageForm(
  testApp: TestApp,
  formKey: string,
  answers: Record<string, string | string[] | Blob>,
  secondsAgo = 10,
) {
  const data = new FormData()
  data.set('_page', '1')
  data.set('_t', await token(testApp, formKey, secondsAgo))
  for (const [key, value] of Object.entries(answers)) {
    if (Array.isArray(value)) for (const entry of value) data.append(key, entry)
    else if (value instanceof Blob) data.set(key, value, 'resume.pdf')
    else data.set(key, value)
  }
  return data
}

describe('the form page', () => {
  it('is not served for a form without a definition', async () => {
    const testApp = await createTestApp()
    expect((await testApp.app.request(`/f/${defaultFormKey(testApp)}`)).status).toBe(404)
    expect((await testApp.app.request('/f/no-such-form')).status).toBe(404)
  })

  it('serves the questions, escaped, under a strict policy, carrying attribution', async () => {
    const { testApp, formKey } = await setup()
    const res = await testApp.app.request(`/f/${formKey}?utm_source=jobs&utm_campaign=spring&evil=1`)
    expect(res.status).toBe(200)
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toContain("default-src 'none'")
    expect(csp).toMatch(/script-src 'nonce-[^']+'/)
    expect(csp).toContain('frame-ancestors *')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('<h1>Drive with &lt;us&gt;</h1>')
    expect(html).not.toContain('<us>')
    expect(html).toContain('name="your_email"')
    expect(html).toContain('type="file"')
    expect(html).toContain('name="utm_source" value="jobs"')
    expect(html).not.toContain('name="evil"')
    expect(html).toMatch(/name="_t" value="\d+\.[\w-]{43}"/)
    expect(html).toMatch(new RegExp(`action="https?://[^"]+/api/intake/${formKey}"`))
  })

  it('writes only a #rrggbb accent into its CSS, whatever the stored form holds', async () => {
    const { testApp, formKey } = await setup({ ...DEFINITION, accent: '#0F766E' })
    const url = `/f/${formKey}`
    expect(await (await testApp.app.request(url)).text()).toContain('button{background:#0f766e;')

    // Written past the API's check, as a restored or hand-edited database could be.
    const [form] = await testApp.db
      .select({ definition: intakeForms.definition })
      .from(intakeForms)
      .where(eq(intakeForms.formKey, formKey))
    const stored = JSON.parse(form!.definition!) as Record<string, unknown>
    const unsafe = ['red}</style><img src=x>', '#0f766e;}body{display:none', '#0f766e\n', ['#0f766e'], 7]
    for (const accent of unsafe) {
      await testApp.db
        .update(intakeForms)
        .set({ definition: JSON.stringify({ ...stored, accent }) })
        .where(eq(intakeForms.formKey, formKey))
      const res = await testApp.app.request(url)
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('button{background:#2f5bd3;')
      expect(html).toContain('outline:3px solid #2f5bd3;')
      expect(html).not.toContain('<img')
      expect(html).not.toContain('display:none}')
    }
  })

  it('files a lead with its answers, its field, its attribution and its file, then thanks the visitor', async () => {
    const { testApp, formKey } = await setup()
    const resume = new Blob([new Uint8Array(100_000).fill(37)], { type: 'application/pdf' })
    const res = await post(
      testApp,
      formKey,
      await pageForm(testApp, formKey, {
        your_name: 'Dana Okafor',
        your_email: 'dana@example.com',
        has_cdl: 'yes',
        cdl_years: '6',
        agree: 'yes',
        resume,
        utm_source: 'jobs',
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Thank you. We will be in touch.')
    const [lead] = await testApp.db.select().from(leads)
    expect(lead).toMatchObject({ name: 'Dana Okafor', email: 'dana@example.com', isSpam: false })
    expect(JSON.parse(lead!.fields)).toMatchObject({ has_cdl: 'yes', cdl_years: '6', agree: 'yes', utm_source: 'jobs' })
    expect(JSON.parse(lead!.fieldValues)).toEqual({ cdl: true })
    expect(JSON.parse(lead!.attribution)).toMatchObject({ utmSource: 'jobs' })
    const files = await testApp.db.select().from(leadAttachments).where(eq(leadAttachments.leadId, lead!.id))
    expect(files).toMatchObject([{ filename: 'resume.pdf', size: 100_000 }])
  })

  it('drops the answer to a hidden question, and does not require it', async () => {
    const { testApp, formKey } = await setup()
    const res = await post(
      testApp,
      formKey,
      await pageForm(testApp, formKey, { your_email: 'dana@example.com', has_cdl: 'no', cdl_years: '6', agree: 'yes' }),
    )
    expect(res.status).toBe(200)
    const [lead] = await testApp.db.select().from(leads)
    expect(JSON.parse(lead!.fields)).not.toHaveProperty('cdl_years')
    expect(JSON.parse(lead!.fieldValues)).toEqual({ cdl: false })
  })

  it('shows the page again with what is missing, keeping the answers', async () => {
    const { testApp, formKey } = await setup()
    const res = await post(
      testApp,
      formKey,
      await pageForm(testApp, formKey, { your_email: 'dana@example.com', has_cdl: 'yes' }),
    )
    expect(res.status).toBe(422)
    const html = await res.text()
    expect(html).toContain('Please check the 2 answers marked below.')
    expect(html).toContain('id="cdl_years-error"')
    expect(html).toContain('id="agree-error"')
    expect(html).toContain('value="dana@example.com"')
    expect(await testApp.db.select().from(leads)).toHaveLength(0)

    // A post from anything but the page is told in JSON.
    const json = await testApp.app.request(
      `/api/intake/${formKey}`,
      jsonPost({ your_email: 'dana@example.com', has_cdl: 'no' }),
    )
    expect(json.status).toBe(422)
    expect(await json.json()).toEqual({ error: 'invalid_answers', questions: { agree: 'Please tick this box.' } })
  })

  it('quarantines a post with no token, or one sent too soon, and answers it the same', async () => {
    const { testApp, formKey } = await setup()
    const answers = { your_email: 'bot@example.com', has_cdl: 'no', agree: 'yes' }
    const fast = await post(testApp, formKey, await pageForm(testApp, formKey, answers, 0))
    expect(fast.status).toBe(200)
    expect(await fast.text()).toContain('Thank you. We will be in touch.')
    const plain = await testApp.app.request(
      `/api/intake/${formKey}`,
      jsonPost({ ...answers, your_email: 'bot2@example.com' }),
    )
    expect(plain.status).toBe(201)
    const rows = await testApp.db.select({ isSpam: leads.isSpam }).from(leads)
    expect(rows).toEqual([{ isSpam: true }, { isSpam: true }])
  })

  it("sends the visitor to the operator's own page when the form names one", async () => {
    const { testApp, formKey } = await setup({ ...DEFINITION, redirectUrl: 'https://careers.example.com/thanks' })
    const res = await post(
      testApp,
      formKey,
      await pageForm(testApp, formKey, { your_email: 'dana@example.com', has_cdl: 'no', agree: 'yes' }),
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('https://careers.example.com/thanks')
  })

  it('serves an embed script that frames the page', async () => {
    const { testApp, formKey } = await setup()
    const res = await testApp.app.request(`/f/${formKey}/embed.js`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/javascript')
    const script = await res.text()
    expect(script).toContain(`/f/${formKey}`)
    expect(script).toContain("createElement('iframe')")
  })

  it('keeps a hostile title inert in the embed script', () => {
    const title = 'Apply</script><script>alert(1)</script>\u2028&'
    const script = embedScript('https://philo.example.com/f/abc', title)
    expect(script).not.toContain('</script>')
    expect(script).not.toContain('\u2028')
    // Still the same text once the script runs.
    const literal = /f\.title=("(?:[^"\\]|\\.)*")/.exec(script)?.[1]
    expect(JSON.parse(literal!)).toBe(title)
  })
})

/** The business's lead language, as Settings would store it. */
async function speakSpanish(testApp: TestApp) {
  await testApp.db
    .insert(settings)
    .values({ key: 'business.lead_language', value: 'es' })
    .onConflictDoUpdate({ target: perTenant(settings, settings.key), set: { value: 'es' } })
}

describe('the lead language — ADR-0040', () => {
  it('serves the page and its refusals in the business’s lead language', async () => {
    const { testApp, formKey } = await setup()
    await speakSpanish(testApp)
    const page = await (await testApp.app.request(`/f/${formKey}`)).text()
    expect(page).toContain('<html lang="es">')
    expect(page).toMatch(/>\s*Sí\s*</)
    // What the operator wrote stays as written.
    expect(page).toContain('Do you hold a CDL?')

    const res = await post(
      testApp,
      formKey,
      await pageForm(testApp, formKey, { your_email: 'dana@example.com', has_cdl: 'yes' }),
    )
    const html = await res.text()
    expect(html).toContain('Revisa las 2 respuestas marcadas abajo.')
    expect(html).toContain('Marca esta casilla.')
  })

  it('gives the chat widget its words in the lead language', async () => {
    const testApp = await createTestApp()
    expect(await (await testApp.app.request('/chat.js')).text()).toContain('"chatWithUs":"Chat with us"')
    await speakSpanish(testApp)
    const script = await (await testApp.app.request('/chat.js')).text()
    expect(script).toContain('"chatWithUs":"Chatea con nosotros"')
    expect(script).not.toContain('/*WORDS*/')
  })
})
