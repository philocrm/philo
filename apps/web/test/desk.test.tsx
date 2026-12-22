import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Desk } from '../src/Desk.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER, type FakeApi } from './support/fake-api.ts'

// The desk — ADR-0038, roadmap 17.2.

function withConversations(api: FakeApi) {
  api.desk = {
    items: [
      {
        key: 'chat:3',
        kind: 'chat',
        leadId: null,
        chatId: 3,
        name: null,
        channel: 'webchat',
        lastAt: new Date().toISOString(),
        waiting: true,
        preview: 'Do you ship to Canada?',
        claim: null,
      },
      {
        key: 'lead:7',
        kind: 'lead',
        leadId: 7,
        chatId: null,
        name: 'Avery',
        channel: 'email',
        lastAt: new Date(Date.now() - 3_600_000).toISOString(),
        waiting: true,
        preview: 'Is the price negotiable?',
        claim: { userId: 99, name: 'Pat', at: new Date().toISOString() },
      },
    ],
    people: [],
  }
  api.chats[3] = {
    chat: {
      id: 3,
      status: 'open',
      leadId: null,
      origin: 'https://www.example.com',
      createdAt: '',
      lastAt: '',
      watched: true,
      aiPaused: false,
    },
    messages: [{ id: 'w1', direction: 'in', body: 'Do you ship to Canada?', at: '' }],
  }
  api.savedReplies = [{ id: 1, title: 'Shipping', body: 'We ship everywhere{{lead.name}}.', updatedAt: '' }]
}

describe('The desk', () => {
  it('lists open conversations with who has them, and who else is here', async () => {
    const api = installFakeApi()
    withConversations(api)
    render(<Desk currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    const list = await screen.findByRole('list', { name: 'Open conversations' })
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(2))
    expect(within(list).getAllByRole('button')[0]!.textContent).toContain('Website visitor')
    expect(within(list).getByText('Pat has it')).toBeTruthy()
    await waitFor(() => expect(api.deskStreams).toHaveLength(1))
    act(() => api.deskStreams[0]!({ type: 'presence', people: [{ userId: 99, name: 'Pat' }] }))
    expect(await screen.findByText('Also here: Pat')).toBeTruthy()
  })

  it('answers a chat with a saved reply, shows the visitor writing, and claims it', async () => {
    const api = installFakeApi()
    withConversations(api)
    render(<Desk currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Website visitor/ }))
    expect(
      await screen.findByText('Anonymous until they leave an email or phone number.', { exact: false }),
    ).toBeTruthy()

    await waitFor(() => expect(api.chatStreams[3]).toHaveLength(1))
    act(() => api.chatStreams[3]![0]!({ type: 'typing', who: 'visitor' }))
    expect(await screen.findByText('The visitor is writing…')).toBeTruthy()
    act(() =>
      api.chatStreams[3]![0]!({ type: 'message', message: { id: 'w2', direction: 'in', body: 'Hello?', at: '' } }),
    )
    expect(await screen.findByText('Hello?')).toBeTruthy()

    fireEvent.change(await screen.findByLabelText('Saved reply'), { target: { value: '1' } })
    await waitFor(() =>
      expect((screen.getByLabelText('Reply') as HTMLTextAreaElement).value).toBe('We ship everywhere.'),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(api.chatReplies).toEqual([{ chatId: 3, text: 'We ship everywhere.' }]))

    fireEvent.click(screen.getByRole('button', { name: "I've got this" }))
    expect(await screen.findByRole('button', { name: 'Let go' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Close chat' }))
    await waitFor(() => expect(api.closedChats).toEqual([3]))
  })

  it('puts an AI suggestion in the reply box when AI is on, and says when the AI stopped', async () => {
    const api = installFakeApi()
    withConversations(api)
    api.aiSettings.enabled = true
    api.chats[3]!.chat.aiPaused = true
    render(<Desk currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Website visitor/ }))
    expect(await screen.findByText('AI stopped here', { exact: false })).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Suggest a reply' }))
    await waitFor(() =>
      expect((screen.getByLabelText('Reply') as HTMLTextAreaElement).value).toBe('Our hours are 9 to 5.'),
    )
    expect(api.chatReplies).toEqual([])
  })

  it('sends a lead conversation to the lead page', async () => {
    const api = installFakeApi()
    withConversations(api)
    render(<Desk currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Avery/ }))
    expect((await screen.findByRole('link', { name: 'Answer on the lead page' })).getAttribute('href')).toBe('/leads/7')
    expect(screen.getByRole('button', { name: 'Take over from Pat' })).toBeTruthy()
  })
})

describe('Saved replies settings', () => {
  it('adds and removes a saved reply', async () => {
    const api = installFakeApi()
    render(<Settings section="saved-replies" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'New saved reply' })
    fireEvent.change(within(form).getByLabelText('Title'), { target: { value: 'Hours' } })
    fireEvent.change(within(form).getByLabelText('Text'), { target: { value: 'We are open 9 to 5.' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add' }))
    const saved = await screen.findByRole('form', { name: 'Saved reply Hours' })
    expect(api.savedReplies.map((reply) => reply.title)).toEqual(['Hours'])
    fireEvent.click(within(saved).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.savedReplies).toEqual([]))
  })
})
