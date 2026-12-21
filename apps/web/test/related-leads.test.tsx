import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// The repeat-applicant hint — DESIGN.md (Repeat applicants).

function show(id: number) {
  return render(<LeadDetail leadId={id} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('repeat-applicant hint', () => {
  it('names other leads with the same email or phone, linking to each', async () => {
    installFakeApi({
      leads: [
        makeLead({ id: 1, name: 'Dana Okafor', email: 'dana@example.com', phone: '(555) 201-4410' }),
        makeLead({ id: 2, name: 'Dana O.', email: 'dana@example.com', phone: null }),
        makeLead({ id: 3, name: 'D. Okafor', email: null, phone: '+1 555 201 4410' }),
        makeLead({ id: 4, name: 'Sam Reyes', email: 'sam@example.com', phone: '555-301-7777' }),
      ],
    })
    show(1)
    expect(await screen.findByText('2 other leads have the same contact details:')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Dana O.' }).getAttribute('href')).toBe('/leads/2')
    expect(screen.getByRole('link', { name: 'D. Okafor' }).getAttribute('href')).toBe('/leads/3')
    expect(screen.getByText(/same email\)/)).toBeTruthy()
    expect(screen.getByText(/same phone\)/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Sam Reyes' })).toBeNull()
  })

  it('shows nothing for a first-time lead', async () => {
    installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana Okafor', email: 'dana@example.com' })] })
    show(1)
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    expect(screen.queryByText(/same contact details/)).toBeNull()
  })
})
