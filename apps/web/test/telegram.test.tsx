import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// Telegram in the app — ADR-0034, roadmap 13.2.

const CAPABILITIES = {
  subject: false,
  html: false,
  attachments: false,
  firstContact: 'lead_first' as const,
  replyWindowHours: null,
  templates: false,
}

function renderDetail() {
  return render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('Telegram settings', () => {
  it('connects a bot and shows which one, with the token never shown back', async () => {
    const api = installFakeApi()
    render(<Settings section="telegram" currentUserId={7} isAdmin onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('Not connected.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Bot token'), {
      target: { value: '123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('@example_jobs_bot')).toBeTruthy()
    expect((screen.getByLabelText('Replace the token') as HTMLInputElement).value).toBe('')
    expect(api.telegram.connected).toBe(true)
  })

  it('says when Telegram refuses the token', async () => {
    installFakeApi()
    render(<Settings section="telegram" currentUserId={7} isAdmin onSessionExpired={vi.fn()} />)
    fireEvent.change(await screen.findByLabelText('Bot token'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Telegram did not accept that token')
  })
})

describe('Telegram on the lead page', () => {
  it('offers a start link until the lead is on Telegram', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadChannels = [{ channel: 'telegram', capabilities: CAPABILITIES, address: null, optedOut: false }]
    renderDetail()
    const section = await screen.findByRole('region', { name: 'Telegram' })
    fireEvent.click(within(section).getByRole('button', { name: 'Get a start link' }))
    expect(await within(section).findByText('https://t.me/example_jobs_bot?start=abcdefghjk')).toBeTruthy()
    expect(within(section).queryByRole('form')).toBeNull()
  })

  it('writes on Telegram once the lead started a chat', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadChannels = [{ channel: 'telegram', capabilities: CAPABILITIES, address: '555', optedOut: false }]
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Write on Telegram' })
    fireEvent.change(within(form).getByLabelText('Message'), { target: { value: 'Tuesday works.' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Send on Telegram' }))
    expect(await screen.findByText('Telegram message')).toBeTruthy()
    await waitFor(() =>
      expect(api.messages.at(-1)).toMatchObject({ channel: 'telegram', to: '555', bodyText: 'Tuesday works.' }),
    )
  })

  it('says so when the lead opted out, and shows nothing when no channel is connected', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadChannels = [{ channel: 'telegram', capabilities: CAPABILITIES, address: '555', optedOut: true }]
    const { unmount } = renderDetail()
    expect(await screen.findByText(/opted out of Telegram/)).toBeTruthy()
    unmount()
    api.leadChannels = []
    renderDetail()
    await screen.findByRole('form', { name: 'Write an email' })
    expect(screen.queryByRole('region', { name: 'Telegram' })).toBeNull()
  })
})
