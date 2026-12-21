import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { FieldDefinition } from '../src/api.ts'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { suggestKey } from '../src/FunnelFields.tsx'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

function field(overrides: Partial<FieldDefinition> & Pick<FieldDefinition, 'id' | 'key' | 'type'>): FieldDefinition {
  return {
    funnelId: 1,
    label: overrides.key,
    options: [],
    intakeKeys: [], aiExcluded: false,
    position: overrides.id,
    createdAt: '2026-07-01T12:00:00.000Z',
    ...overrides,
  }
}

const EXPERIENCE = field({ id: 1, key: 'years', label: 'Years driving', type: 'number', intakeKeys: ['years_experience'] })
const ENDORSEMENTS = field({
  id: 2,
  key: 'endorsements',
  label: 'Endorsements',
  type: 'multi_select',
  options: [
    { value: 'hazmat', label: 'Hazmat' },
    { value: 'tanker', label: 'Tanker' },
    { value: 'doubles', label: 'Doubles' },
  ],
})
const OWNS_TRUCK = field({ id: 3, key: 'owns_truck', label: 'Owns a truck', type: 'boolean' })

describe('suggestKey', () => {
  it('turns a label into a key the server takes', () => {
    expect(suggestKey('Years driving')).toBe('years_driving')
    expect(suggestKey('  CDL class (A/B) ')).toBe('cdl_class_a_b')
    expect(suggestKey('2nd phone')).toBe('f_2nd_phone')
    expect(suggestKey('!!!')).toBe('')
  })
})

describe('funnel fields settings', () => {
  it('adds a field with a suggested key and lists it', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="fields" onSessionExpired={vi.fn()} />)

    expect(await screen.findByText('This funnel has no fields yet.')).toBeDefined()
    const form = screen.getByRole('form', { name: 'Add a field' })
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: 'Endorsements' } })
    expect((within(form).getByLabelText('Key (cannot change later)') as HTMLInputElement).value).toBe('endorsements')
    fireEvent.change(within(form).getByLabelText('Type (cannot change later)'), { target: { value: 'multi_select' } })
    fireEvent.change(within(form).getByLabelText('Choices, one per line'), { target: { value: 'Hazmat\n\nTanker\n' } })
    fireEvent.change(within(form).getByLabelText('Fill from form keys (comma-separated, optional)'), {
      target: { value: 'endorsements, cdl_endorsements' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Add field' }))

    expect(await screen.findByText('Endorsements added.')).toBeDefined()
    expect(api.fields).toHaveLength(1)
    expect(api.fields[0]).toMatchObject({
      key: 'endorsements',
      type: 'multi_select',
      options: [
        { value: 'Hazmat', label: 'Hazmat' },
        { value: 'Tanker', label: 'Tanker' },
      ],
      intakeKeys: ['endorsements', 'cdl_endorsements'], aiExcluded: false,
    })
    // The type picker offers "Several choices" too, so look in the list itself.
    await waitFor(() => expect(document.querySelector('.fielddef-list')?.textContent).toContain('Several choices'))
  })

  it('refuses a key the funnel already has before sending it', async () => {
    const api = installFakeApi({ fields: [EXPERIENCE] })
    render(<FunnelSettings section="fields" onSessionExpired={vi.fn()} />)
    await screen.findByText('Years driving')

    const form = screen.getByRole('form', { name: 'Add a field' })
    fireEvent.change(within(form).getByLabelText('Label'), { target: { value: 'Years' } })
    expect(within(form).getByText('This funnel already has a field with that key.')).toBeDefined()
    expect((within(form).getByRole('button', { name: 'Add field' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.calls.some((call) => call.method === 'POST' && call.path.endsWith('/fields'))).toBe(false)
  })

  it('renames a choice without changing its stored value, and adds one', async () => {
    const api = installFakeApi({ fields: [ENDORSEMENTS] })
    render(<FunnelSettings section="fields" onSessionExpired={vi.fn()} />)
    await screen.findByText('Endorsements')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('form', { name: 'Edit Endorsements' })
    fireEvent.change(within(editor).getByLabelText('Choice 1'), { target: { value: 'HazMat (H)' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Remove choice Doubles' }))
    fireEvent.change(within(editor).getByLabelText('New choices, one per line'), { target: { value: 'Triples\ntanker' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save field' }))

    expect(await screen.findByText('Endorsements saved.')).toBeDefined()
    expect(api.fields[0]?.options).toEqual([
      { value: 'hazmat', label: 'HazMat (H)' },
      { value: 'tanker', label: 'Tanker' },
      { value: 'Triples', label: 'Triples' },
    ])
  })

  it('reorders, fills from form answers, and deletes', async () => {
    const api = installFakeApi({
      fields: [EXPERIENCE, OWNS_TRUCK],
      leads: [makeLead({ id: 1, fields: { years_experience: '7' } }), makeLead({ id: 2, fields: {} })],
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<FunnelSettings section="fields" onSessionExpired={vi.fn()} />)
    await screen.findByText('Years driving')

    fireEvent.click(screen.getByRole('button', { name: 'Move Years driving down' }))
    await waitFor(() => expect(api.fields.find((row) => row.key === 'years')?.position).toBe(1))

    fireEvent.click(screen.getByRole('button', { name: 'Fill from form answers' }))
    expect(await screen.findByText('Filled Years driving on 1 lead.')).toBeDefined()
    expect(api.leads[0]?.fieldValues).toEqual({ years: 7 })

    const row = screen.getByText('Owns a truck').closest('li')!
    fireEvent.click(within(row).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Owns a truck deleted. Values already on leads are kept.')).toBeDefined()
    expect(api.fields.map((definition) => definition.key)).toEqual(['years'])
  })
})

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('lead fields panel', () => {
  it('stays out of the way when the funnel defines no fields', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    expect(screen.queryByRole('heading', { name: 'Fields' })).toBeNull()
  })

  it('saves only the values that changed, typed, and logs it on the timeline', async () => {
    const api = installFakeApi({
      fields: [EXPERIENCE, ENDORSEMENTS, OWNS_TRUCK],
      leads: [makeLead({ id: 5, name: 'Dana Okafor', fieldValues: { years: 6, owns_truck: false } })],
    })
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Fields' })
    expect((within(form).getByLabelText('Years driving') as HTMLInputElement).value).toBe('6')
    expect((within(form).getByLabelText('Owns a truck') as HTMLSelectElement).value).toBe('no')
    const save = within(form).getByRole('button', { name: 'Save fields' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(within(form).getByLabelText('Years driving'), { target: { value: '8' } })
    fireEvent.click(within(form).getByLabelText('Tanker'))
    fireEvent.click(within(form).getByLabelText('Hazmat'))
    fireEvent.click(save)

    await waitFor(() => expect(api.leads[0]?.fieldValues).toEqual({ years: 8, owns_truck: false, endorsements: ['hazmat', 'tanker'] }))
    const patch = api.calls.findLast((call) => call.method === 'PATCH')
    expect(patch?.body).toEqual({ fieldValues: { years: 8, endorsements: ['hazmat', 'tanker'] } })
    expect(await screen.findByText('Fields updated')).toBeDefined()
  })

  it('refuses half-typed numbers rather than clearing the value', async () => {
    const api = installFakeApi({
      fields: [EXPERIENCE],
      leads: [makeLead({ id: 5, fieldValues: { years: 6 } })],
    })
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Fields' })
    fireEvent.change(within(form).getByLabelText('Years driving'), { target: { value: '1e' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save fields' }))
    expect(await within(form).findByText('Years driving needs a number.')).toBeDefined()
    expect(api.calls.some((call) => call.method === 'PATCH')).toBe(false)
    expect(api.leads[0]?.fieldValues).toEqual({ years: 6 })
  })

  it('clears a value when the input is emptied', async () => {
    const api = installFakeApi({
      fields: [EXPERIENCE],
      leads: [makeLead({ id: 5, fieldValues: { years: 6 } })],
    })
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Fields' })
    fireEvent.change(within(form).getByLabelText('Years driving'), { target: { value: '' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save fields' }))
    await waitFor(() => expect(api.leads[0]?.fieldValues).toEqual({}))
  })

  it('marks an intake answer that did not fit, and clears the mark once a value is saved', async () => {
    installFakeApi({
      fields: [EXPERIENCE],
      leads: [makeLead({ id: 5, fields: { years_experience: 'about ten' }, fieldIssues: ['years'] })],
    })
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Fields' })
    expect(within(form).getByText(/The form answer did not fit this field/)).toBeDefined()

    fireEvent.change(within(form).getByLabelText(/Years driving/), { target: { value: '10' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save fields' }))
    await waitFor(() => expect(within(form).queryByText(/The form answer did not fit this field/)).toBeNull())
  })

  it('shows values the funnel no longer defines, and clears one', async () => {
    const api = installFakeApi({
      fields: [ENDORSEMENTS],
      leads: [makeLead({ id: 5, fieldValues: { endorsements: ['hazmat', 'retired'], old_key: 'kept' } })],
    })
    renderDetail()
    expect(await screen.findByText('Other values')).toBeDefined()
    expect(screen.getByText('hazmat, retired')).toBeDefined()
    expect(screen.getByText('kept')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Clear Old key' }))
    await waitFor(() => expect(api.leads[0]?.fieldValues).toEqual({ endorsements: ['hazmat', 'retired'] }))
  })
})
