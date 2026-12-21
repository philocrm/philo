import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// The message gateway in the app — ADR-0034, roadmap 13.3.

describe('Message gateway', () => {
  it('connects and shows the signing secret once, with both addresses', async () => {
    installFakeApi()
    render(<Settings section="gateway" currentUserId={7} isAdmin onSessionExpired={vi.fn()} />)
    fireEvent.change(await screen.findByLabelText('Gateway address'), {
      target: { value: 'https://gateway.example.com/philo' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('shown-once-secret')).toBeTruthy()
    expect(screen.getByText('https://crm.example.com/api/channels/webhook/k3y')).toBeTruthy()
  })

  it('lets a person set the lead’s address, then write there', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadChannels = [
      {
        channel: 'webhook',
        capabilities: {
          subject: false,
          html: false,
          attachments: false,
          firstContact: 'any',
          replyWindowHours: null,
          templates: false,
        },
        address: null,
        optedOut: false,
      },
    ]
    render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Address on gateway' })
    fireEvent.change(within(form).getByLabelText('Their address on gateway'), { target: { value: '+15550100' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('form', { name: 'Write on gateway' })).toBeTruthy()
  })
})
