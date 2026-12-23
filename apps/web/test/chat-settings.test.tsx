import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { describeEvent } from '../src/format.ts'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// Website chat settings — ADR-0038, roadmap 17.1.

describe('Website chat settings', () => {
  it('shows the tag to paste and saves the sites, greeting and when to ask for contact details', async () => {
    const api = installFakeApi()
    render(<Settings section="chat" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('<script src="http://localhost:3000/chat.js" async></script>')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Show the chat button'))
    fireEvent.change(screen.getByLabelText(/Your sites/), { target: { value: 'https://www.example.com' } })
    fireEvent.change(screen.getByLabelText('Greeting'), { target: { value: 'Hi there' } })
    fireEvent.change(screen.getByLabelText('Ask for a name and email or phone'), { target: { value: 'before' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/The chat button shows on your sites/)).toBeTruthy()
    await waitFor(() =>
      expect(api.chat).toMatchObject({
        enabled: true,
        origins: ['https://www.example.com'],
        greeting: 'Hi there',
        askContact: 'before',
      }),
    )
  })

  it('sets who answers and what the AI may answer from', async () => {
    const api = installFakeApi()
    render(<Settings section="chat" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    await screen.findByText('<script src="http://localhost:3000/chat.js" async></script>')
    expect(screen.queryByLabelText('What the AI may answer from')).toBeNull()
    fireEvent.change(screen.getByLabelText('Who answers'), { target: { value: 'ai_live' } })
    fireEvent.change(screen.getByLabelText('What the AI may answer from'), { target: { value: 'Open 9 to 5.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.chat).toMatchObject({ answerPolicy: 'ai_live', aiNotes: 'Open 9 to 5.' }))
  })

  it('offers no AI choice while the deployment locks AI off, and keeps the stored one', async () => {
    const api = installFakeApi()
    api.aiLocked = true
    api.chat = { ...api.chat, answerPolicy: 'ai_live', aiNotes: 'Open 9 to 5.' }
    render(<Settings section="chat" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    await waitFor(() => expect(screen.queryByRole('link', { name: 'AI' })).toBeNull())
    fireEvent.change(await screen.findByLabelText('Greeting'), { target: { value: 'Hi there' } })
    expect(screen.queryByLabelText('Who answers')).toBeNull()
    expect(screen.queryByLabelText('What the AI may answer from')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.chat).toMatchObject({ greeting: 'Hi there', answerPolicy: 'ai_live', aiNotes: 'Open 9 to 5.' }))
  })

  it('shows a too-long greeting as a plain message', async () => {
    installFakeApi()
    render(<Settings section="chat" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    await screen.findByText('<script src="http://localhost:3000/chat.js" async></script>')
    const greeting = screen.getByLabelText('Greeting')
    greeting.removeAttribute('maxlength')
    fireEvent.change(greeting, { target: { value: 'x'.repeat(301) } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Keep the greeting to 300 characters.')).toBeTruthy()
  })

  it('names a started chat on the timeline', () => {
    expect(
      describeEvent({
        id: 1,
        type: 'chat_started',
        payload: { chatId: 3, messages: 2 },
        actor: 'lead',
        createdAt: '2027-01-05T15:00:00.000Z',
      }),
    ).toMatchObject({ label: 'Started a chat on your website', detail: '2 messages so far' })
  })
})
