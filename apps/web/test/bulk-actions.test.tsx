import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadList } from '../src/LeadList.tsx'
import { installFakeApi, makeLead, TEST_STAGES } from './support/fake-api.ts'

// Bulk actions on the lead list — ADR-0042.

const people = () => [
  makeLead({ id: 1, name: 'Dana Okafor' }),
  makeLead({ id: 2, name: 'Sam Reyes' }),
  makeLead({ id: 3, name: 'Kim Vale', email: null, phone: '555-0100', stageId: 2, stageName: 'Contacted' }),
]
const show = () => render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
const tick = async (name: string) => fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${name}` }))
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const applied = (api: ReturnType<typeof installFakeApi>) => api.calls.filter((call) => call.path === '/api/v1/leads/bulk')

describe('bulk actions', () => {
  it('shows nothing until a lead is ticked, and never in the spam view', async () => {
    installFakeApi({ leads: [...people(), makeLead({ id: 9, name: 'Bot', isSpam: true })] })
    const { unmount } = show()
    await screen.findByText('Dana Okafor')
    expect(screen.queryByRole('group', { name: 'Actions for the selected leads' })).toBeNull()
    await tick('Dana Okafor')
    expect(screen.getByText('1 selected')).toBeDefined()
    unmount()
    render(<LeadList isSpam onSessionExpired={vi.fn()} />)
    await screen.findByText('Bot')
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('previews a move, says who is left out, and moves the rest', async () => {
    const api = installFakeApi({ leads: people() })
    show()
    await screen.findByText('Dana Okafor')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select every lead on this page' }))
    click('Move…')
    const dialog = within(await screen.findByRole('dialog', { name: 'Move 3 leads' }))
    await waitFor(() => expect(dialog.getByRole('option', { name: 'Contacted' })).toBeDefined())
    fireEvent.change(dialog.getByRole('combobox', { name: 'Stage' }), { target: { value: '2' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Preview' }))

    expect(await dialog.findByText('2 leads will move to Contacted.')).toBeDefined()
    expect(dialog.getByText('1 lead is left out: they are already in that stage.')).toBeDefined()
    expect(applied(api)).toEqual([])
    expect(api.leads[0]?.stageId).toBe(1)

    fireEvent.click(dialog.getByRole('button', { name: 'Move 2 leads' }))
    expect(await dialog.findByText('2 leads moved to Contacted.')).toBeDefined()
    fireEvent.click(dialog.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByText('3 selected')).toBeNull())
    expect(api.leads.map((lead) => lead.stageId)).toEqual([2, 2, 2])
  })

  it('names a lead that changed after the preview', async () => {
    const api = installFakeApi({ leads: people() })
    show()
    await tick('Dana Okafor')
    await tick('Sam Reyes')
    click('Close…')
    const dialog = within(await screen.findByRole('dialog', { name: 'Close 2 leads' }))
    // The only final stage is picked already.
    await waitFor(() => expect((dialog.getByRole('combobox', { name: 'Stage' }) as HTMLSelectElement).value).toBe('3'))
    expect(dialog.queryByRole('option', { name: 'Contacted' })).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Preview' }))
    await dialog.findByText('2 leads will move to Closed.')
    api.leads[0]!.stageId = 2
    fireEvent.click(dialog.getByRole('button', { name: 'Move 2 leads' }))
    expect(await dialog.findByText('1 lead moved to Closed.')).toBeDefined()
    expect(dialog.getByText('1 lead changed after the preview, so it was left alone: Dana Okafor')).toBeDefined()
  })

  it('asks once for the close reason and sends it with the move', async () => {
    const api = installFakeApi({
      leads: people(),
      stages: TEST_STAGES.map((stage) => (stage.id === 3 ? { ...stage, askFieldId: 7 } : stage)),
      fields: [
        {
          id: 7,
          funnelId: 1,
          key: 'close_reason',
          label: 'Close reason',
          type: 'select',
          options: [{ value: 'no_reply', label: 'No reply' }],
          intakeKeys: [],
          aiExcluded: false,
          position: 0,
          createdAt: '2026-07-01T12:00:00.000Z',
        },
      ],
    })
    show()
    await tick('Dana Okafor')
    click('Close…')
    fireEvent.change(await screen.findByRole('combobox', { name: 'Close reason' }), { target: { value: 'no_reply' } })
    click('Preview')
    fireEvent.click(await screen.findByRole('button', { name: 'Move 1 lead' }))
    await screen.findByText('1 lead moved to Closed.')
    expect(applied(api)[0]?.body).toMatchObject({ action: { type: 'move', stageId: 3, answer: 'no_reply' } })
  })

  it('shows each email as it would go out, and sends nothing when cancelled', async () => {
    const api = installFakeApi({ leads: people() })
    show()
    await screen.findByText('Dana Okafor')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select every lead on this page' }))
    click('Email…')
    fireEvent.change(await screen.findByLabelText('Subject'), { target: { value: 'Hi {{lead.name}}' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Still interested?' } })
    click('Preview')
    expect(await screen.findByText('2 emails will be sent. They cannot be taken back.')).toBeDefined()
    expect(screen.getByText('1 lead is left out: they have no email address.')).toBeDefined()
    expect(screen.getByText('Hi Dana Okafor')).toBeDefined()
    click('Next email')
    expect(screen.getByText('Hi Sam Reyes')).toBeDefined()

    // Back keeps what was written.
    click('Back')
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Hi {{lead.name}}')
    fireEvent.click(screen.getByRole('checkbox', { name: /Save as drafts/ }))
    click('Preview')
    expect(await screen.findByRole('button', { name: 'Save 2 drafts' })).toBeDefined()
    click('Cancel')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(applied(api)).toEqual([])
    expect(screen.getByText('3 selected')).toBeDefined()
  })

  it('selects everything the search matches, and drops the selection with the search', async () => {
    installFakeApi({ leads: Array.from({ length: 60 }, (_, index) => makeLead({ id: index + 1, name: `Lead ${index + 1}` })) })
    show()
    await tick('Lead 1')
    click('Select all 60')
    expect(await screen.findByText('60 selected')).toBeDefined()
    fireEvent.change(screen.getByRole('combobox', { name: 'Search' }), { target: { value: 'stage:new' } })
    await waitFor(() => expect(screen.queryByText('60 selected')).toBeNull())
  })
})
