import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// The AI brief on the lead page — ADR-0033, roadmap 12.1.

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('AI brief', () => {
  it('is not offered while AI is off', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    expect(screen.queryByRole('region', { name: 'AI brief' })).toBeNull()
  })

  it('writes a brief on request and says it is the model’s', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    renderDetail()
    const button = await screen.findByRole('button', { name: 'Write a brief' })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    expect((await screen.findByText(/Applied this week/)).textContent).toBe('- Applied this week.\n- No call yet.')
    expect(screen.getByText(/Written by AI on/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Rewrite' })).toBeTruthy()
  })

  it('shows a stored brief as out of date once the lead has changed, and explains a refusal', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiBriefs[5] = { text: '- Old brief.', model: 'm', createdAt: '2026-07-01T12:00:00.000Z', stale: true }
    api.aiBriefAnswer = { status: 429, body: { error: 'limit_reached' } }
    renderDetail()
    expect(await screen.findByText(/The lead has changed since/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Rewrite' }))
    expect((await screen.findByRole('alert')).textContent).toBe("Today's AI limit is reached. It resets at midnight.")
  })
})
