import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// Reply drafts by AI — ADR-0033, roadmap 12.2.

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('AI reply drafts', () => {
  it('is not offered while AI is off', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    renderDetail()
    await screen.findByRole('form', { name: 'Write an email' })
    expect(screen.queryByRole('button', { name: 'Draft with AI' })).toBeNull()
  })

  it('puts the draft in the approval list, marked as written by AI for you', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    renderDetail()
    fireEvent.change(await screen.findByPlaceholderText('Ask when they can start'), {
      target: { value: 'ask when they can start' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Draft with AI' }))

    await screen.findByText('AI draft saved below. Read it, edit it if needed, and approve it to send.')
    const call = api.calls.find((entry) => entry.path === '/api/v1/ai/leads/5/reply')
    expect(call?.body).toEqual({ instruction: 'ask when they can start' })
    await waitFor(() => expect(screen.getByText('Next steps')).toBeTruthy())
    const item = screen.getByText('Next steps').closest('li')!
    expect(within(item).getByText(/AI, for you/)).toBeTruthy()
  })

  it('explains a refusal next to the button', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiReplyAnswer = {
      status: 502,
      body: { error: 'model_failed', detail: 'The model did not answer with a subject and a body.' },
    }
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Draft with AI' }))
    expect((await screen.findByText(/The model did not answer\./)).textContent).toBe(
      'The model did not answer. The model did not answer with a subject and a body.',
    )
  })
})
