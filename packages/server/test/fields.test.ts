import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { intakeForms, leads, stages } from '../src/db/schema.ts'
import { coerceIntakeValue, MAX_FIELDS, type FieldDefinition } from '../src/fields/service.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  defaultFormKey,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// ADR-0014's second slice: typed fields a funnel defines, their values, and
// intake mapping.

afterEach(async () => {
  await cleanupTestApps()
})

interface Field {
  id: number
  funnelId: number
  key: string
  label: string
  type: string
  options: { value: string; label: string }[]
  intakeKeys: string[]
  position: number
}

interface Lead {
  id: number
  name: string | null
  funnelId: number
  fields: Record<string, unknown>
  fieldValues: Record<string, unknown>
  fieldIssues: string[]
  events?: { type: string; payload: Record<string, unknown> }[]
}

function request(method: string, body: unknown, authorization: string): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function defaultFunnelId(testApp: TestApp): Promise<number> {
  return (await testApp.db.select({ id: stages.pipelineId }).from(stages).orderBy(asc(stages.id)).limit(1))[0]!.id
}

async function createField(testApp: TestApp, auth: string, body: Record<string, unknown>, funnelId?: number) {
  const id = funnelId ?? (await defaultFunnelId(testApp))
  const res = await testApp.app.request(`/api/v1/funnels/${id}/fields`, jsonPost(body, { authorization: auth }))
  return { status: res.status, body: (await res.json()) as { field: Field; error?: string } }
}

async function field(testApp: TestApp, auth: string, body: Record<string, unknown>, funnelId?: number): Promise<Field> {
  const created = await createField(testApp, auth, body, funnelId)
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${JSON.stringify(created.body)}`)
  return created.body.field
}

/** The usual set: one of each type, filled from typical form keys. */
async function standardFields(testApp: TestApp, auth: string) {
  await field(testApp, auth, { key: 'years', label: 'Years of experience', type: 'number', intakeKeys: ['years_experience', 'experience'] })
  await field(testApp, auth, { key: 'start', label: 'Earliest start', type: 'date', intakeKeys: ['start_date'] })
  await field(testApp, auth, { key: 'owns_truck', label: 'Owns a truck', type: 'boolean', intakeKeys: ['owns_truck'] })
  await field(testApp, auth, {
    key: 'cdl_class',
    label: 'CDL class',
    type: 'select',
    options: [{ value: 'a', label: 'Class A' }, { value: 'b', label: 'Class B' }],
    intakeKeys: ['cdl'],
  })
  await field(testApp, auth, {
    key: 'endorsements',
    label: 'Endorsements',
    type: 'multi_select',
    options: ['Hazmat', 'Tanker', 'Doubles'],
    intakeKeys: ['endorsements'],
  })
  await field(testApp, auth, { key: 'notes', label: 'Why us', type: 'text', intakeKeys: ['why'] })
}

async function submit(testApp: TestApp, payload: Record<string, unknown>): Promise<number> {
  const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, jsonPost(payload))
  if (res.status !== 201) throw new Error(`intake failed: ${res.status}`)
  return (await testApp.db.select({ id: leads.id }).from(leads).orderBy(asc(leads.id))).at(-1)!.id
}

async function getLead(testApp: TestApp, auth: string, id: number): Promise<Lead> {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, { headers: { authorization: auth } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { lead: Lead }).lead
}

async function patchValues(testApp: TestApp, auth: string, id: number, fieldValues: Record<string, unknown>) {
  const res = await testApp.app.request(`/api/v1/leads/${id}`, request('PATCH', { fieldValues }, auth))
  return { status: res.status, body: (await res.json()) as { lead: Lead; error?: string; key?: string } }
}

async function names(testApp: TestApp, auth: string, query: string) {
  const res = await testApp.app.request(`/api/v1/leads${query}`, { headers: { authorization: auth } })
  return { status: res.status, body: (await res.json()) as { leads: Lead[]; error?: string; key?: string } }
}

describe('field definitions', () => {
  it('marks a field as never sent to AI, and refuses a non-boolean — ADR-0033', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const funnelId = await defaultFunnelId(testApp)
    const plain = await field(testApp, auth, { key: 'years', label: 'Years', type: 'number' })
    expect((plain as Field & { aiExcluded: boolean }).aiExcluded).toBe(false)
    const secret = await field(testApp, auth, { key: 'private_note', label: 'Notes', type: 'text', aiExcluded: true })
    expect((secret as Field & { aiExcluded: boolean }).aiExcluded).toBe(true)

    const path = `/api/v1/funnels/${funnelId}/fields/${plain.id}`
    const patched = await testApp.app.request(path, request('PATCH', { aiExcluded: true }, auth))
    expect(((await patched.json()) as { field: { aiExcluded: boolean } }).field.aiExcluded).toBe(true)
    const refused = await testApp.app.request(path, request('PATCH', { aiExcluded: 'yes' }, auth))
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'invalid_ai_excluded' })
  })

  it('creates, lists in order, edits, reorders and deletes', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const funnelId = await defaultFunnelId(testApp)
    const years = await field(testApp, auth, { key: 'years', label: ' Years ', type: 'number', intakeKeys: [' years ', 'years'] })
    expect(years).toMatchObject({ key: 'years', label: 'Years', type: 'number', options: [], intakeKeys: ['years'], position: 0 })
    const cdl = await field(testApp, auth, { key: 'cdl', label: 'CDL', type: 'select', options: ['A', { value: 'b', label: 'Class B' }] })
    expect(cdl.options).toEqual([{ value: 'A', label: 'A' }, { value: 'b', label: 'Class B' }])
    expect(cdl.position).toBe(1)

    const edited = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/fields/${cdl.id}`,
      request('PATCH', { label: 'Licence class', key: 'cdl', type: 'select', intakeKeys: ['licence'] }, auth),
    )
    expect(edited.status).toBe(200)
    expect(((await edited.json()) as { field: Field }).field).toMatchObject({ label: 'Licence class', intakeKeys: ['licence'] })

    const reordered = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/fields/reorder`,
      jsonPost({ fieldIds: [cdl.id, years.id] }, { authorization: auth }),
    )
    expect(((await reordered.json()) as { fields: Field[] }).fields.map((f) => f.key)).toEqual(['cdl', 'years'])

    const deleted = await testApp.app.request(`/api/v1/funnels/${funnelId}/fields/${years.id}`, request('DELETE', undefined, auth))
    expect(((await deleted.json()) as { fields: Field[] }).fields.map((f) => f.key)).toEqual(['cdl'])

    const listed = await testApp.app.request(`/api/v1/funnels/${funnelId}/fields`, { headers: { authorization: auth } })
    expect(((await listed.json()) as { fields: Field[] }).fields.map((f) => f.key)).toEqual(['cdl'])
  })

  it.each([
    ['a key that is not a slug', { key: 'Years', label: 'Y', type: 'number' }, 400, 'invalid_key'],
    ['a key with a dot', { key: 'a.b', label: 'Y', type: 'number' }, 400, 'invalid_key'],
    ['a blank label', { key: 'y', label: '  ', type: 'number' }, 400, 'invalid_label'],
    ['an unknown type', { key: 'y', label: 'Y', type: 'currency' }, 400, 'invalid_type'],
    ['options on a number', { key: 'y', label: 'Y', type: 'number', options: ['1'] }, 400, 'invalid_options'],
    ['duplicate option values', { key: 'y', label: 'Y', type: 'select', options: ['A', 'A'] }, 400, 'invalid_options'],
    ['an over-long option', { key: 'y', label: 'Y', type: 'select', options: ['x'.repeat(101)] }, 400, 'invalid_options'],
    ['intake keys that are not strings', { key: 'y', label: 'Y', type: 'text', intakeKeys: [1] }, 400, 'invalid_intake_keys'],
  ])('refuses %s', async (_label, body, status, error) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const created = await createField(testApp, auth, body)
    expect(created.status).toBe(status)
    expect(created.body.error).toBe(error)
  })

  it('refuses a key already used in the funnel, but not in another funnel', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await field(testApp, auth, { key: 'years', label: 'Years', type: 'number' })
    expect((await createField(testApp, auth, { key: 'years', label: 'Again', type: 'text' })).status).toBe(409)

    const res = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization: auth }))
    const other = ((await res.json()) as { funnel: { id: number } }).funnel.id
    expect((await createField(testApp, auth, { key: 'years', label: 'Years', type: 'text' }, other)).status).toBe(201)
  })

  it('keeps key and type fixed', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const years = await field(testApp, auth, { key: 'years', label: 'Years', type: 'number' })
    for (const patch of [{ key: 'experience' }, { type: 'text' }]) {
      const res = await testApp.app.request(
        `/api/v1/funnels/${years.funnelId}/fields/${years.id}`,
        request('PATCH', patch, auth),
      )
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'field_fixed' })
    }
  })

  it(`holds at most ${MAX_FIELDS} fields in a funnel`, async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    for (let i = 0; i < MAX_FIELDS; i++) await field(testApp, auth, { key: `f${i}`, label: `F${i}`, type: 'text' })
    const over = await createField(testApp, auth, { key: 'one_more', label: 'More', type: 'text' })
    expect(over.status).toBe(409)
    expect(over.body.error).toBe('too_many_fields')
  })

  it('lets a user read the fields but not change them — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    const years = await field(testApp, admin, { key: 'years', label: 'Years', type: 'number' })
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))

    const listed = await testApp.app.request(`/api/v1/funnels/${years.funnelId}/fields`, { headers: { authorization: user } })
    expect(listed.status).toBe(200)
    expect((await createField(testApp, user, { key: 'x', label: 'X', type: 'text' })).status).toBe(403)
    const fill = await testApp.app.request(`/api/v1/funnels/${years.funnelId}/fields/${years.id}/fill`, {
      method: 'POST',
      headers: { authorization: user },
    })
    expect(fill.status).toBe(403)
  })

  it('404s a field of another funnel, and a funnel that does not exist', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const years = await field(testApp, auth, { key: 'years', label: 'Years', type: 'number' })
    const res = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization: auth }))
    const other = ((await res.json()) as { funnel: { id: number } }).funnel.id
    const wrong = await testApp.app.request(`/api/v1/funnels/${other}/fields/${years.id}`, request('PATCH', { label: 'x' }, auth))
    expect(wrong.status).toBe(404)
    const missing = await testApp.app.request('/api/v1/funnels/999/fields', { headers: { authorization: auth } })
    expect(missing.status).toBe(404)
  })
})

describe('intake mapping', () => {
  it('copies each mapped answer into its typed field and leaves fields as sent', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, {
      name: 'Dana',
      email: 'dana@example.com',
      experience: ' 7.5 ',
      start_date: '2027-03-01',
      owns_truck: 'Yes',
      cdl: 'class a',
      endorsements: 'hazmat, Tanker',
      why: 'Home every night',
    })

    const lead = await getLead(testApp, auth, id)
    expect(lead.fieldValues).toEqual({
      years: 7.5,
      start: '2027-03-01',
      owns_truck: true,
      cdl_class: 'a',
      endorsements: ['Hazmat', 'Tanker'],
      notes: 'Home every night',
    })
    expect(lead.fieldIssues).toEqual([])
    expect(lead.fields).toMatchObject({ experience: ' 7.5 ', cdl: 'class a', endorsements: 'hazmat, Tanker' })
  })

  it('flags an answer that does not fit, writes no value for it, and still accepts the submission', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, {
      email: 'dana@example.com',
      years_experience: 'about ten',
      start_date: '03/01/2027',
      owns_truck: 'maybe',
      cdl: 'Class C',
      endorsements: 'Hazmat, Flying',
      why: '',
    })

    const lead = await getLead(testApp, auth, id)
    expect(lead.fieldValues).toEqual({})
    expect(lead.fieldIssues.toSorted()).toEqual(['cdl_class', 'endorsements', 'owns_truck', 'start', 'years'])
    expect(lead.fields['years_experience']).toBe('about ten')
  })

  it('takes repeated form keys as a multi-select', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const res = await testApp.app.request(`/api/intake/${defaultFormKey(testApp)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=sam%40example.com&endorsements=doubles&endorsements=Hazmat',
    })
    expect(res.status).toBe(201)
    const id = (await testApp.db.select({ id: leads.id }).from(leads))[0]!.id
    expect((await getLead(testApp, auth, id)).fieldValues).toEqual({ endorsements: ['Doubles', 'Hazmat'] })
  })

  it('maps the answers of a lead filed through the API, and takes values outright', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const res = await testApp.app.request(
      '/api/v1/leads',
      jsonPost({ phone: '555-0100', fields: { years_experience: '4', cdl: 'Z' }, fieldValues: { cdl_class: 'b' } }, { authorization: auth }),
    )
    expect(res.status).toBe(201)
    const { lead } = (await res.json()) as { lead: Lead }
    expect(lead.fieldValues).toEqual({ years: 4, cdl_class: 'b' })
    // The value given outright settled the field, so its unfitting answer is not an issue.
    expect(lead.fieldIssues).toEqual([])

    const refused = await testApp.app.request(
      '/api/v1/leads',
      jsonPost({ phone: '555-0101', fieldValues: { years: 'four' } }, { authorization: auth }),
    )
    expect(refused.status).toBe(422)
    await expect(refused.json()).resolves.toMatchObject({ error: 'invalid_field_value', key: 'years' })
  })

  it('maps nothing in a funnel with no fields', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const id = await submit(testApp, { email: 'dana@example.com', years_experience: '7' })
    const lead = await getLead(testApp, auth, id)
    expect(lead.fieldValues).toEqual({})
    expect(lead.fieldIssues).toEqual([])
  })
})

function def(type: FieldDefinition['type'], options: string[] = []): FieldDefinition {
  return {
    id: 1,
    funnelId: 1,
    key: 'k',
    label: 'K',
    type,
    options: options.map((value) => ({ value, label: value.toUpperCase() })),
    intakeKeys: ['k'],
    aiExcluded: false,
    position: 0,
    createdAt: '',
  }
}

describe('coerceIntakeValue', () => {

  it.each([
    ['number', '12', 12],
    ['number', 12, 12],
    ['number', 1e21, 1e21],
    ['number', '-0.5', -0.5],
    ['number', '1e3', undefined],
    ['number', '12 years', undefined],
    ['boolean', 'ON', true],
    ['boolean', 'n', false],
    ['boolean', 1, true],
    ['boolean', 'sure', undefined],
    ['date', '2027-02-28', '2027-02-28'],
    ['date', '2027-02-30', undefined],
    ['date', '2027-2-3', undefined],
    ['text', ['a', 'b'], 'a, b'],
    ['text', { a: 1 }, undefined],
  ] as const)('%s from %j is %j', (type, raw, expected) => {
    expect(coerceIntakeValue(def(type), raw)).toEqual(expected)
  })

  it('matches select options by value or label, in any case', () => {
    expect(coerceIntakeValue(def('select', ['a', 'b']), 'B')).toBe('b')
    expect(coerceIntakeValue(def('multi_select', ['a', 'b']), ['A', 'b', 'a'])).toEqual(['a', 'b'])
    expect(coerceIntakeValue(def('multi_select', ['a', 'b']), 'a,,c')).toBeUndefined()
    const shifts = def('multi_select', ['nights, weekends', 'days'])
    expect(coerceIntakeValue(shifts, 'Nights, Weekends')).toEqual(['nights, weekends'])
    expect(coerceIntakeValue(shifts, 'days, nights')).toBeUndefined()
  })

  it('caps text at the field length', () => {
    expect((coerceIntakeValue(def('text'), 'x'.repeat(3000)) as string).length).toBe(2000)
    // Never half of an emoji's surrogate pair.
    expect(coerceIntakeValue(def('text'), `${'x'.repeat(1999)}😀`)).toBe('x'.repeat(1999))
  })
})

describe('field values', () => {
  it('sets values by type, records keys only, and clears an issue once written', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, { email: 'dana@example.com', years_experience: 'lots' })
    expect((await getLead(testApp, auth, id)).fieldIssues).toEqual(['years'])

    const res = await patchValues(testApp, auth, id, { years: 12, endorsements: ['Tanker'], start: '2027-01-15' })
    expect(res.status).toBe(200)
    expect(res.body.lead.fieldValues).toEqual({ years: 12, endorsements: ['Tanker'], start: '2027-01-15' })
    expect(res.body.lead.fieldIssues).toEqual([])
    expect(res.body.lead.events?.at(-1)).toMatchObject({ type: 'fields_changed', payload: { keys: ['endorsements', 'start', 'years'] } })
    expect(JSON.stringify(res.body.lead.events?.at(-1))).not.toContain('Tanker')

    const cleared = await patchValues(testApp, auth, id, { years: null, notes: '   ', endorsements: [] })
    expect(cleared.body.lead.fieldValues).toEqual({ start: '2027-01-15' })
  })

  it.each([
    ['a string for a number', { years: '12' }, 'years'],
    ['a non-option for a select', { cdl_class: 'Class A' }, 'cdl_class'],
    ['an impossible date', { start: '2027-02-30' }, 'start'],
    ['a string for a boolean', { owns_truck: 'yes' }, 'owns_truck'],
    ['an unknown option in a multi-select', { endorsements: ['Hazmat', 'Flying'] }, 'endorsements'],
    ['an over-long text', { notes: 'x'.repeat(2001) }, 'notes'],
    ['a value for a key the funnel does not define', { pets: 'cat' }, 'pets'],
  ])('422s %s, naming the key, and writes nothing', async (_label, values, key) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, { email: 'dana@example.com' })

    const res = await patchValues(testApp, auth, id, { years: 3, ...values })
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ error: 'invalid_field_value', key })
    expect((await getLead(testApp, auth, id)).fieldValues).toEqual({})
  })

  it('400s a fieldValues that is not an object', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const id = await submit(testApp, { email: 'dana@example.com' })
    const res = await testApp.app.request(`/api/v1/leads/${id}`, request('PATCH', { fieldValues: ['x'] }, auth))
    expect(res.status).toBe(400)
  })

  it('lets a user write values — ADR-0012', async () => {
    const testApp = await createTestApp()
    const admin = await setupAdmin(testApp)
    await standardFields(testApp, admin)
    const id = await submit(testApp, { email: 'dana@example.com' })
    const user = await operatorAuth(testApp, await createPerson(testApp, { role: 'user' }))
    expect((await patchValues(testApp, user, id, { years: 2 })).status).toBe(200)
  })

  it('keeps values when their definition goes, drops the issue, and lets the extra be cleared', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, { email: 'dana@example.com', cdl: 'A', years_experience: 'many' })
    const fields = await testApp.app.request(`/api/v1/funnels/${await defaultFunnelId(testApp)}/fields`, { headers: { authorization: auth } })
    const all = ((await fields.json()) as { fields: Field[] }).fields
    for (const key of ['cdl_class', 'years']) {
      const target = all.find((f) => f.key === key)!
      await testApp.app.request(`/api/v1/funnels/${target.funnelId}/fields/${target.id}`, request('DELETE', undefined, auth))
    }

    const lead = await getLead(testApp, auth, id)
    expect(lead.fieldValues).toEqual({ cdl_class: 'a' })
    expect(lead.fieldIssues).toEqual([])
    // An extra can be cleared but not set.
    expect((await patchValues(testApp, auth, id, { cdl_class: 'b' })).status).toBe(422)
    expect((await patchValues(testApp, auth, id, { cdl_class: null })).body.lead.fieldValues).toEqual({})
  })

  it('keeps a value whose option was removed', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const cdl = await field(testApp, auth, { key: 'cdl', label: 'CDL', type: 'select', options: ['A', 'B'], intakeKeys: ['cdl'] })
    const id = await submit(testApp, { email: 'dana@example.com', cdl: 'B' })
    await testApp.app.request(`/api/v1/funnels/${cdl.funnelId}/fields/${cdl.id}`, request('PATCH', { options: ['A'] }, auth))
    expect((await getLead(testApp, auth, id)).fieldValues).toEqual({ cdl: 'B' })
  })

  it('drops the issues a new funnel has no field for when a lead moves there', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, { email: 'dana@example.com', years_experience: 'x', cdl: 'Z' })
    const res = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization: auth }))
    const other = ((await res.json()) as { funnel: { id: number } }).funnel.id
    await field(testApp, auth, { key: 'years', label: 'Years', type: 'number' }, other)
    const [firstStage] = await testApp.db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, other)).orderBy(asc(stages.position))

    await testApp.app.request(`/api/v1/leads/${id}/stage`, jsonPost({ stageId: firstStage!.id }, { authorization: auth }))
    const lead = await getLead(testApp, auth, id)
    expect(lead.funnelId).toBe(other)
    expect(lead.fieldIssues).toEqual(['years'])
  })

  it('finds a lead by a text or date value, but not by a number', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const id = await submit(testApp, { email: 'dana@example.com' })
    await patchValues(testApp, auth, id, { notes: 'Wants regional routes', start: '2027-04-09', years: 31337 })

    expect((await names(testApp, auth, '?search=regional')).body.leads.map((l) => l.id)).toEqual([id])
    expect((await names(testApp, auth, '?search=2027')).body.leads.map((l) => l.id)).toEqual([id])
    expect((await names(testApp, auth, '?search=31337')).body.leads).toEqual([])
  })
})

describe('fill from intake answers', () => {
  it('fills only empty values, records each lead it fills, and flags answers that do not fit', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    const a = await submit(testApp, { name: 'A', email: 'a@example.com', experience: '3' })
    const b = await submit(testApp, { name: 'B', email: 'b@example.com', experience: 'loads' })
    const c = await submit(testApp, { name: 'C', email: 'c@example.com' })
    const years = await field(testApp, auth, { key: 'years', label: 'Years', type: 'number', intakeKeys: ['experience'] })
    const d = await submit(testApp, { name: 'D', email: 'd@example.com', experience: '9' })
    await patchValues(testApp, auth, d, { years: 10 })

    const res = await testApp.app.request(`/api/v1/funnels/${years.funnelId}/fields/${years.id}/fill`, {
      method: 'POST',
      headers: { authorization: auth },
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ filled: 1, issues: 1 })

    expect((await getLead(testApp, auth, a)).fieldValues).toEqual({ years: 3 })
    expect((await getLead(testApp, auth, a)).events?.at(-1)).toMatchObject({ type: 'fields_changed', payload: { keys: ['years'] } })
    expect((await getLead(testApp, auth, b)).fieldIssues).toEqual(['years'])
    expect((await getLead(testApp, auth, c)).fieldValues).toEqual({})
    expect((await getLead(testApp, auth, d)).fieldValues).toEqual({ years: 10 })
  })
})

describe('GET /api/v1/leads typed filters and sort', () => {
  async function three(testApp: TestApp, auth: string) {
    await standardFields(testApp, auth)
    await submit(testApp, { name: 'Ana', email: 'ana@example.com', experience: '2', cdl: 'a', endorsements: 'Hazmat', start_date: '2027-01-10' })
    await submit(testApp, { name: 'Ben', email: 'ben@example.com', experience: '8', cdl: 'b', endorsements: 'Tanker,Hazmat', owns_truck: 'yes' })
    await submit(testApp, { name: 'Cal', email: 'cal@example.com', cdl: 'Z', start_date: '2027-06-01', owns_truck: 'no' })
  }
  const list = async (testApp: TestApp, auth: string, query: string) =>
    (await names(testApp, auth, query)).body.leads.map((lead) => lead.name)

  it('filters by equality, range, any-of, emptiness and issues', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await three(testApp, auth)
    expect(await list(testApp, auth, '?f.cdl_class=a')).toEqual(['Ana'])
    expect(await list(testApp, auth, '?f.years.gte=3')).toEqual(['Ben'])
    expect(await list(testApp, auth, '?f.years.lte=8&f.years.gte=2')).toEqual(['Ben', 'Ana'])
    expect(await list(testApp, auth, '?f.start.lte=2027-03-01')).toEqual(['Ana'])
    expect(await list(testApp, auth, '?f.cdl_class.in=a,b')).toEqual(['Ben', 'Ana'])
    expect(await list(testApp, auth, '?f.endorsements=Hazmat')).toEqual(['Ben', 'Ana'])
    expect(await list(testApp, auth, '?f.endorsements.in=Tanker,Doubles')).toEqual(['Ben'])
    expect(await list(testApp, auth, '?f.owns_truck=false')).toEqual(['Cal'])
    expect(await list(testApp, auth, '?f.owns_truck=true')).toEqual(['Ben'])
    expect(await list(testApp, auth, '?f.years.empty=true')).toEqual(['Cal'])
    expect(await list(testApp, auth, '?fieldIssues=true')).toEqual(['Cal'])
    expect(await list(testApp, auth, '?fieldIssues=false')).toEqual(['Ben', 'Ana'])
  })

  it('names a choice by its value or its label, in any case', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await three(testApp, auth)
    expect(await list(testApp, auth, `?f.cdl_class=${encodeURIComponent('Class A')}`)).toEqual(['Ana'])
    expect(await list(testApp, auth, '?f.cdl_class=A')).toEqual(['Ana'])
    expect(await list(testApp, auth, `?f.cdl_class.in=${encodeURIComponent('class a, CLASS B')}`)).toEqual(['Ben', 'Ana'])
    expect(await list(testApp, auth, '?f.endorsements=hazmat')).toEqual(['Ben', 'Ana'])
    expect(await list(testApp, auth, '?f.endorsements.in=TANKER')).toEqual(['Ben'])
  })

  it('reads a choice with a comma in it as one choice', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await field(testApp, auth, { key: 'shift', label: 'Shift', type: 'select', options: ['Days', 'Nights, weekends'], intakeKeys: ['shift'] })
    await submit(testApp, { name: 'Ana', email: 'ana@example.com', shift: 'Nights, weekends' })
    await submit(testApp, { name: 'Ben', email: 'ben@example.com', shift: 'Days' })
    expect(await list(testApp, auth, `?f.shift=${encodeURIComponent('nights, weekends')}`)).toEqual(['Ana'])
    expect(await list(testApp, auth, `?f.shift.in=${encodeURIComponent('Nights, weekends')}`)).toEqual(['Ana'])
  })

  it('sorts by a field with empties last either way', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await three(testApp, auth)
    expect(await list(testApp, auth, '?sort=field:years&order=asc')).toEqual(['Ana', 'Ben', 'Cal'])
    expect(await list(testApp, auth, '?sort=field:years')).toEqual(['Ben', 'Ana', 'Cal'])
    expect(await list(testApp, auth, '?sort=field:start&order=asc')).toEqual(['Ana', 'Cal', 'Ben'])
  })

  it('narrows to the funnel the field belongs to', async () => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await three(testApp, auth)
    const res = await testApp.app.request('/api/v1/funnels', jsonPost({ name: 'Sales' }, { authorization: auth }))
    const other = ((await res.json()) as { funnel: { id: number } }).funnel.id
    await field(testApp, auth, { key: 'cdl_class', label: 'Other', type: 'text' }, other)
    const [form] = await testApp.db.select({ formKey: intakeForms.formKey }).from(intakeForms).where(eq(intakeForms.pipelineId, other))
    await testApp.app.request(`/api/intake/${form!.formKey}`, jsonPost({ name: 'Dee', email: 'dee@example.com' }))

    expect(await list(testApp, auth, '?f.years.empty=true')).toEqual(['Cal'])
    expect(await list(testApp, auth, `?funnel=${other}&f.cdl_class.empty=true`)).toEqual(['Dee'])
  })

  it.each([
    ['an undefined key', '?f.pets=cat', { error: 'unknown_field', key: 'pets' }],
    ['a sort by an undefined key', '?sort=field:pets', { error: 'unknown_field', key: 'pets' }],
    ['a range on a select', '?f.cdl_class.gte=a', { error: 'invalid_request' }],
    ['any-of on a number', '?f.years.in=1,2', { error: 'invalid_request' }],
    ['a number that is not one', '?f.years=ten', { error: 'invalid_request' }],
    ['a boolean that is not one', '?f.owns_truck=yes', { error: 'invalid_request' }],
    ['a choice the select does not offer', '?f.cdl_class=q', { error: 'invalid_request' }],
    ['a choice the multi-select does not offer', '?f.endorsements=Doubles2', { error: 'invalid_request' }],
    ['any-of naming one choice that is not offered', '?f.cdl_class.in=a,q', { error: 'invalid_request' }],
    ['any-of naming nothing', '?f.cdl_class.in=,', { error: 'invalid_request' }],
    ['an unknown operator', '?f.years.between=1', { error: 'invalid_request' }],
    ['a bad issue flag', '?fieldIssues=maybe', { error: 'invalid_request' }],
  ])('400s %s', async (_label, query, body) => {
    const testApp = await createTestApp()
    const auth = await setupAdmin(testApp)
    await standardFields(testApp, auth)
    const res = await names(testApp, auth, query)
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject(body)
    expect(res.body.key).toBe('key' in body ? body.key : undefined)
  })
})
