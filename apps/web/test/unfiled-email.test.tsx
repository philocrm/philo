import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { LeadMessage } from '../src/api.ts'
import { UnfiledEmail } from '../src/UnfiledEmail.tsx'
import { installFakeApi, makeLead } from './support/fake-api.ts'

function queued(id: number, from: string, subject: string): LeadMessage {
  return {
    id,
    leadId: null,
    direction: 'in',
    status: 'unmatched',
    kind: 'reply',
    channel: 'email',
    from,
    to: 'inbox@reply.example.com',
    subject,
    bodyText: `Body of ${subject}`,
    bodyHtml: null,
    attempts: 0,
    lastError: null,
    auto: false,
    flags: [],
    actor: 'system',
    approvedBy: null,
    approvedAt: null,
    draftHash: null,
    createdAt: '2026-12-06T10:00:00.000Z',
    sentAt: '2026-12-06T10:00:00.000Z',
  }
}

describe('Unfiled email (ADR-0019 review queue)', () => {
  it('files a queued email on the suggested lead', async () => {
    const api = installFakeApi({
      leads: [makeLead({ id: 7, email: 'dana@example.com' })],
      messages: [queued(1, 'dana@example.com', 'Question about the job')],
    })
    render(<UnfiledEmail onSessionExpired={vi.fn()} />)

    const form = await screen.findByRole('form', { name: 'File “Question about the job”' })
    expect(screen.getByText('Body of Question about the job')).toBeDefined()
    expect((within(form).getByLabelText('Lead number') as HTMLInputElement).value).toBe('7')
    fireEvent.click(within(form).getByRole('button', { name: 'File on lead' }))

    expect(await screen.findByText('Nothing waiting to be filed.')).toBeDefined()
    expect(api.messages[0]).toMatchObject({ leadId: 7, status: 'received' })
  })

  it('lists attachments held with a queued email and downloads one (roadmap 5.5)', async () => {
    const api = installFakeApi({ messages: [queued(1, 'someone@example.com', 'My resume')] })
    api.heldAttachments.push({ id: 3, messageId: 1, filename: 'resume.pdf', contentType: 'application/pdf', size: 2048, data: new Blob(['pdf']) })
    render(<UnfiledEmail onSessionExpired={vi.fn()} />)
    expect(await screen.findByText(/added to the lead when you file this/)).toBeDefined()

    const createObjectURL = vi.fn((_blob: Blob) => 'blob:fake')
    // A subclass, so unstubGlobals puts the real URL back untouched.
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = createObjectURL
        static override revokeObjectURL = vi.fn()
      },
    )
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fireEvent.click(screen.getByRole('button', { name: 'resume.pdf' }))
    await waitFor(() => expect(click).toHaveBeenCalled())
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('resume.pdf')
  })

  it('marks an email that looks sensitive without hiding it (ADR-0019, D1)', async () => {
    installFakeApi({ messages: [{ ...queued(1, 'someone@example.com', 'My details'), flags: ['sensitive', 'id_number', 'document'] }] })
    render(<UnfiledEmail onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('This email looks like it contains an ID number and a document or photo. Handle it with care.')).toBeDefined()
    expect(screen.getByText('Body of My details')).toBeDefined()
  })

  it('discards only after a second click', async () => {
    const api = installFakeApi({ messages: [queued(1, 'someone@example.com', 'Newsletter')] })
    render(<UnfiledEmail onSessionExpired={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    expect(api.messages).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Discard for good' }))
    await waitFor(() => expect(api.messages).toHaveLength(0))
  })

  it('says when the number names no lead', async () => {
    installFakeApi({ messages: [queued(1, 'someone@example.com', 'Hello')] })
    render(<UnfiledEmail onSessionExpired={vi.fn()} />)

    const form = await screen.findByRole('form', { name: 'File “Hello”' })
    fireEvent.change(within(form).getByLabelText('Lead number'), { target: { value: '99' } })
    fireEvent.click(within(form).getByRole('button', { name: 'File on lead' }))
    expect((await screen.findByRole('alert')).textContent).toBe('There is no lead with that number.')
  })
})
