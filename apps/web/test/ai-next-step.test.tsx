import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// A proposed next step on the lead page — ADR-0033, roadmap 12.5.

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('AI next step', () => {
  it('fills the next-step form with the proposal, and saves only when the person does', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiNextStepAnswer = {
      status: 200,
      body: { suggestion: { at: '2027-01-12T14:30', note: 'Call about start date', reason: 'She asked for Tuesday.' } },
    }
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest with AI' }))

    expect(((await screen.findByLabelText('Date')) as HTMLInputElement).value).toBe('2027-01-12')
    expect((screen.getByLabelText('Time (optional)') as HTMLInputElement).value).toBe('14:30')
    expect((screen.getByLabelText('What is owed') as HTMLInputElement).value).toBe('Call about start date')
    expect(screen.getByText(/Suggested by AI: She asked for Tuesday\./)).toBeTruthy()
    expect(api.calls.some((call) => call.method === 'PATCH')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.calls.some((call) => call.method === 'PATCH')).toBe(true))
  })

  it('says so when nothing is owed', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest with AI' }))
    expect(await screen.findByText('AI sees nothing owed to this lead right now.')).toBeTruthy()
  })

  it('is not offered while AI is off', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    renderDetail()
    await screen.findByRole('button', { name: 'Set a next step' })
    expect(screen.queryByRole('button', { name: 'Suggest with AI' })).toBeNull()
  })
})
