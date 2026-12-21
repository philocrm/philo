import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadList } from '../src/LeadList.tsx'
import { installFakeApi, makeLead } from './support/fake-api.ts'

// Search in plain words — ADR-0033, roadmap 12.4.

describe('AI search', () => {
  it('shows the model’s search as chips and runs it only when used', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiSearchAnswer = { status: 200, body: { query: 'no-contact:3d' } }
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)

    fireEvent.click(await screen.findByText('Search in plain words'))
    fireEvent.change(screen.getByLabelText('Describe the leads you want'), {
      target: { value: 'not called in 3 days' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Write search' }))

    const proposal = await screen.findByRole('group', { name: 'Suggested search' })
    expect(within(proposal).getByText('no-contact:3d')).toBeTruthy()
    expect(
      api.calls.some(
        (call) => call.path === '/api/v1/leads' && JSON.stringify(call.query ?? {}).includes('noContactOver'),
      ),
    ).toBe(false)

    fireEvent.click(within(proposal).getByRole('button', { name: 'Use this search' }))
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Search' }) as HTMLInputElement).value).toBe('no-contact:3d'))
  })

  it('will not use a search the list cannot run', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiSearchAnswer = { status: 200, body: { query: 'stage:"No such stage"' } }
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByText('Search in plain words'))
    fireEvent.change(screen.getByLabelText('Describe the leads you want'), { target: { value: 'ghosts' } })
    fireEvent.click(screen.getByRole('button', { name: 'Write search' }))
    const proposal = await screen.findByRole('group', { name: 'Suggested search' })
    await waitFor(() =>
      expect((within(proposal).getByRole('button', { name: 'Use this search' }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    )
  })

  it('is not offered while AI is off', async () => {
    installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana' })] })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana')
    expect(screen.queryByText('Search in plain words')).toBeNull()
  })
})
