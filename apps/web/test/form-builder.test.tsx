import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { FieldDefinition, FormDefinition } from '../src/api.ts'
import { questionId } from '../src/FormBuilder.tsx'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { installFakeApi } from './support/fake-api.ts'

// The form page builder — ADR-0032.

const OWNS_TRUCK: FieldDefinition = {
  id: 3,
  funnelId: 1,
  key: 'owns_truck',
  label: 'Owns a truck',
  type: 'boolean',
  options: [],
  intakeKeys: [], aiExcluded: false,
  position: 0,
  createdAt: '2026-07-01T12:00:00.000Z',
}

function patches(api: ReturnType<typeof installFakeApi>) {
  return api.calls.filter((call) => call.method === 'PATCH' && call.path.startsWith('/api/v1/forms/'))
}

describe('questionId', () => {
  it('makes a slug the server takes, unique in the form', () => {
    expect(questionId('Years driving?', [])).toBe('years_driving')
    expect(questionId('Years driving', ['years_driving'])).toBe('years_driving_2')
    expect(questionId('2nd phone', [])).toBe('q_2nd_phone')
    expect(questionId('!!!', [])).toBe('question')
  })
})

describe('form page builder', () => {
  it('starts from a form intake can file, publishes it, and shows the address and embed', async () => {
    const api = installFakeApi({ fields: [OWNS_TRUCK] })
    render(<FunnelSettings section="form" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Build a form page' }))
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Add a question'), { target: { value: 'field' } })
    fireEvent.click(screen.getByRole('button', { name: 'Publish page' }))

    await screen.findByText('Saved. The page shows the change now.')
    const sent = (patches(api)[0]!.body as { definition: FormDefinition }).definition
    expect(sent.questions.map((question) => question.kind)).toEqual(['contact', 'contact', 'contact', 'field'])
    expect(sent.questions[3]).toMatchObject({ kind: 'field', field: 'owns_truck', id: 'owns_truck' })
    expect(screen.getByRole('link', { name: /\/f\/form-one$/ })).toBeTruthy()
    expect(screen.getByText('<script src="http://localhost:3000/f/form-one/embed.js" async></script>')).toBeTruthy()
  })

  it('shows a question only on an earlier answer', async () => {
    const api = installFakeApi({ fields: [OWNS_TRUCK] })
    render(<FunnelSettings section="form" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Build a form page' }))
    fireEvent.change(screen.getByLabelText('Add a question'), { target: { value: 'field' } })
    fireEvent.change(screen.getByLabelText('Add a question'), { target: { value: 'text' } })

    const items = screen.getAllByRole('listitem')
    const last = within(items.at(-1)!)
    fireEvent.change(last.getByLabelText('Show only when'), { target: { value: 'owns_truck' } })
    expect((last.getByLabelText('Yes') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(last.getByLabelText('No'))
    fireEvent.click(screen.getByRole('button', { name: 'Publish page' }))

    await waitFor(() => expect(patches(api)).toHaveLength(1))
    const sent = (patches(api)[0]!.body as { definition: FormDefinition }).definition
    expect(sent.questions.at(-1)!.showIf).toEqual({ question: 'owns_truck', answers: ['yes', 'no'] })
  })

  it('says what the server refused, and stops serving the page on request', async () => {
    const api = installFakeApi({})
    render(<FunnelSettings section="form" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Build a form page' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove "Email"' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove "Phone"' }))
    fireEvent.click(screen.getByRole('button', { name: 'Publish page' }))
    expect(
      await screen.findByText('The form must ask for an email or a phone, and at most 5 files in all.'),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Build a form page' }))
    fireEvent.click(screen.getByRole('button', { name: 'Publish page' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop serving the page' }))
    await screen.findByRole('button', { name: 'Build a form page' })
    expect((patches(api).at(-1)!.body as { definition: null }).definition).toBeNull()
  })
})
