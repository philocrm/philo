import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { FieldDefinition } from '../src/api.ts'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// Field suggestions on the lead page — ADR-0033, roadmap 12.3.

const YEARS: FieldDefinition = {
  id: 1,
  funnelId: 1,
  key: 'years',
  label: 'Years driving',
  type: 'number',
  options: [],
  intakeKeys: [],
  aiExcluded: false,
  position: 0,
  createdAt: '2026-07-01T12:00:00.000Z',
}

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('AI field suggestions', () => {
  it('fills the input from a suggestion, and saves only when the person does', async () => {
    const api = installFakeApi({ fields: [YEARS], leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    api.aiFieldsAnswer = {
      status: 200,
      body: { suggestions: [{ field: 'years', label: 'Years driving', value: 7, quote: '7 years on the road' }] },
    }
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest from messages' }))
    const list = await screen.findByRole('list', { name: 'AI suggestions' })
    expect(list.textContent).toContain('from “7 years on the road”')
    fireEvent.click(within(list).getByRole('button', { name: 'Use' }))

    const form = screen.getByRole('form', { name: 'Fields' })
    expect((within(form).getByLabelText('Years driving') as HTMLInputElement).value).toBe('7')
    expect(api.calls.some((call) => call.method === 'PATCH')).toBe(false)
    fireEvent.click(within(form).getByRole('button', { name: 'Save fields' }))
    await waitFor(() => expect(api.leads[0]?.fieldValues).toEqual({ years: 7 }))
  })

  it('says so when there is nothing to suggest, and is not offered while AI is off', async () => {
    const api = installFakeApi({ fields: [YEARS], leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.aiSettings = { ...api.aiSettings, enabled: true }
    const { unmount } = renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest from messages' }))
    expect(await screen.findByText(/Nothing to suggest/)).toBeTruthy()
    unmount()

    installFakeApi({ fields: [YEARS], leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    renderDetail()
    await screen.findByRole('form', { name: 'Fields' })
    expect(screen.queryByRole('button', { name: 'Suggest from messages' })).toBeNull()
  })
})
