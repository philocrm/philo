import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { installFakeApi, makeLead, TEST_EMAIL_TEMPLATES, TEST_STAGES, TEST_USER } from './support/fake-api.ts'

function applicant() {
  return makeLead({
    id: 5,
    name: 'Dana Okafor',
    phone: '555-0100',
    fields: { years_experience: 6, endorsements: ['hazmat', 'tanker'], owns_truck: false },
  })
}

function renderDetail(id = 5) {
  return render(<LeadDetail leadId={id} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
}

describe('LeadDetail', () => {
  it('renders the core fields and the submitted answers as labeled pairs', async () => {
    installFakeApi({ leads: [applicant()] })
    renderDetail()

    expect(await screen.findByRole('heading', { name: 'Dana Okafor' })).toBeDefined()
    expect(screen.getByRole('link', { name: 'lead5@example.com' }).getAttribute('href')).toBe(
      'mailto:lead5@example.com',
    )
    expect(screen.getByRole('link', { name: '555-0100' }).getAttribute('href')).toBe('tel:555-0100')

    expect(screen.getByText('Years experience')).toBeDefined()
    expect(screen.getByText('6')).toBeDefined()
    expect(screen.getByText('hazmat, tanker')).toBeDefined()
    expect(screen.getByText('Owns truck')).toBeDefined()
    expect(screen.getByText('No')).toBeDefined()
  })

  it('shows where the lead came from, and hides the panel when nothing was captured — ADR-0018', async () => {
    installFakeApi({
      leads: [
        makeLead({
          id: 5,
          name: 'Dana Okafor',
          attribution: { utmSource: 'facebook', utmCampaign: 'winter', referrerHost: 'm.social.example.com', fbclid: 'IwAR0' },
        }),
        makeLead({ id: 6, name: 'Sam Reyes' }),
      ],
    })
    const first = renderDetail(5)
    expect(await screen.findByRole('heading', { name: 'Where they came from' })).toBeDefined()
    expect(screen.getByText('facebook')).toBeDefined()
    expect(screen.getByText('winter')).toBeDefined()
    expect(screen.getByText('m.social.example.com')).toBeDefined()
    expect(screen.getByText('Meta ad click')).toBeDefined()
    expect(screen.getByTitle('IwAR0').textContent).toBe('Captured')
    first.unmount()

    renderDetail(6)
    await screen.findByRole('heading', { name: 'Sam Reyes' })
    expect(screen.queryByRole('heading', { name: 'Where they came from' })).toBeNull()
  })

  it('shows the timeline without leaking the intake form key', async () => {
    installFakeApi({ leads: [applicant()] })
    renderDetail()

    expect(await screen.findByText('Lead created')).toBeDefined()
    expect(screen.getByText('Intake form')).toBeDefined()
    expect(document.body.textContent).not.toContain('sekrit-form-key')
  })

  it('adds a note, clears the box, and puts it at the top of the timeline', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    const box = screen.getByLabelText('Add a note')
    fireEvent.change(box, { target: { value: 'Left a voicemail.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))

    expect(await screen.findByText('Left a voicemail.')).toBeDefined()
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''))

    const entries = screen.getAllByRole('listitem')
    expect(entries[0]?.textContent).toContain('Left a voicemail.')
    expect(entries[0]?.textContent).toContain('You')
    expect(api.leads[0]?.events.at(-1)?.type).toBe('note_added')
  })

  it('logs a backdated call as a contact and shows when it happened — ADR-0014', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    expect(screen.getByText('None logged')).toBeDefined()

    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'Talked through the route.' } })
    fireEvent.change(screen.getByLabelText('Contact'), { target: { value: 'call' } })
    fireEvent.change(screen.getByLabelText('When (blank for now)'), { target: { value: '2026-07-02T09:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))

    expect(await screen.findByText('Call logged')).toBeDefined()
    const sent = api.calls.find((call) => call.path.endsWith('/notes'))
    expect(sent?.body).toMatchObject({
      note: 'Talked through the route.',
      contact: 'call',
      contactedAt: new Date('2026-07-02T09:30').toISOString(),
    })
    expect(api.leads[0]?.lastContactAt).toBe(new Date('2026-07-02T09:30').toISOString())
    // The form goes back to a plain note.
    await waitFor(() => expect((screen.getByLabelText('Contact') as HTMLSelectElement).value).toBe(''))
    expect(screen.queryByText('None logged')).toBeNull()
  })

  it('sends a plain note with no contact fields', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'Seems keen.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))
    expect(await screen.findByText('Seems keen.')).toBeDefined()
    expect(api.calls.find((call) => call.path.endsWith('/notes'))?.body).toEqual({ note: 'Seems keen.' })
    expect(screen.getByText('Note added')).toBeDefined()
  })

  it('refuses to send an empty note', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: 'Add note' }).hasAttribute('disabled')).toBe(true)
    expect(api.calls.some((call) => call.path.endsWith('/notes'))).toBe(false)
  })

  it('moves the lead to another stage and records it on the timeline', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    // The lead's funnel's stages load after the lead does, so wait for them.
    await screen.findByRole('option', { name: 'Contacted' })

    fireEvent.change(screen.getByLabelText('Stage'), { target: { value: '2' } })

    expect(await screen.findByText('Stage changed')).toBeDefined()
    expect(screen.getByText('New → Contacted')).toBeDefined()
    expect(api.leads[0]?.stageName).toBe('Contacted')
  })

  describe('a stage with an email (ADR-0019)', () => {
    function withStageEmail() {
      return installFakeApi({
        leads: [applicant()],
        emailTemplates: [
          ...structuredClone(TEST_EMAIL_TEMPLATES),
          {
            trigger: 'stage_changed:2',
            subject: 'Next steps',
            body: '<p>Hello</p>',
            textBody: null,
            enabled: true,
            updatedAt: '',
          },
        ],
      })
    }

    async function pickContacted() {
      renderDetail()
      await screen.findByRole('heading', { name: 'Dana Okafor' })
      await screen.findByRole('option', { name: 'Contacted' })
      fireEvent.change(screen.getByLabelText('Stage'), { target: { value: '2' } })
      return screen.findByRole('dialog', { name: 'Send the Contacted email?' })
    }

    it('asks before moving, and moves without sending by default', async () => {
      const api = withStageEmail()
      const dialog = await pickContacted()
      expect(dialog.textContent).toContain('lead5@example.com')
      expect(dialog.textContent).toContain('Next steps')
      // Nothing has moved while the question is open.
      expect(api.leads[0]?.stageName).toBe('New')
      const skip = screen.getByRole('button', { name: 'Move without sending' })
      expect(document.activeElement).toBe(skip)

      fireEvent.click(skip)

      await waitFor(() => expect(api.leads[0]?.stageName).toBe('Contacted'))
      expect(api.stageEmailsSent).toEqual([])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('sends when the mover says so', async () => {
      const api = withStageEmail()
      await pickContacted()
      fireEvent.click(screen.getByRole('button', { name: 'Move and send' }))

      expect(await screen.findByText('Sending the Contacted email to lead5@example.com.')).toBeDefined()
      expect(api.leads[0]?.stageName).toBe('Contacted')
      expect(api.stageEmailsSent).toEqual([{ leadId: 5, stageId: 2, to: 'lead5@example.com' }])
    })

    it('leaves the lead where it was on cancel', async () => {
      const api = withStageEmail()
      await pickContacted()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.leads[0]?.stageName).toBe('New')
      expect(api.stageEmailsSent).toEqual([])
      expect((screen.getByLabelText('Stage') as HTMLSelectElement).value).toBe('1')
    })
  })

  describe('a stage that asks for a field on entry (ADR-0024)', () => {
    const reason = {
      id: 7,
      funnelId: 1,
      key: 'close_reason',
      label: 'Close reason',
      type: 'select' as const,
      options: [
        { value: 'no_cdl', label: 'No CDL' },
        { value: 'other_job', label: 'Took another job' },
      ],
      intakeKeys: [], aiExcluded: false,
      position: 0,
      createdAt: '2026-01-01T00:00:00Z',
    }

    function withCloseReason() {
      return installFakeApi({
        leads: [applicant()],
        fields: [reason],
        stages: TEST_STAGES.map((stage) => (stage.isTerminal ? { ...stage, askFieldId: reason.id } : { ...stage })),
      })
    }

    async function pickClosed() {
      renderDetail()
      await screen.findByRole('heading', { name: 'Dana Okafor' })
      await screen.findByRole('option', { name: 'Closed' })
      fireEvent.change(screen.getByLabelText('Stage'), { target: { value: '3' } })
      return screen.findByRole('dialog', { name: 'Moved to Closed' })
    }

    it('asks once the lead has moved, and saves the answer as a field edit', async () => {
      const api = withCloseReason()
      const dialog = await pickClosed()
      // The move is not held up by the question.
      expect(api.leads[0]?.stageName).toBe('Closed')
      const answer = within(dialog).getByLabelText('Close reason')
      expect(document.activeElement).toBe(answer)

      fireEvent.change(answer, { target: { value: 'other_job' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.leads[0]?.fieldValues).toEqual({ close_reason: 'other_job' })
    })

    it('can be skipped, leaving the lead moved and the field as it was', async () => {
      const api = withCloseReason()
      const dialog = await pickClosed()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Skip' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.leads[0]?.stageName).toBe('Closed')
      expect(api.leads[0]?.fieldValues).toEqual({})
    })

    it('starts from the value the lead already has', async () => {
      const api = withCloseReason()
      api.leads[0]!.fieldValues = { close_reason: 'no_cdl' }
      const dialog = await pickClosed()
      expect((within(dialog).getByLabelText('Close reason') as HTMLSelectElement).value).toBe('no_cdl')
    })

    it('does not ask on a move into a stage that names no field', async () => {
      const api = withCloseReason()
      renderDetail()
      await screen.findByRole('option', { name: 'Contacted' })
      fireEvent.change(screen.getByLabelText('Stage'), { target: { value: '2' } })
      await waitFor(() => expect(api.leads[0]?.stageName).toBe('Contacted'))
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  it('writes the lead an email and shows it in the thread (ADR-0019)', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Write an email' })
    const send = within(form).getByRole('button', { name: 'Send email' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)

    fireEvent.change(within(form).getByLabelText('Subject'), { target: { value: 'Your interview' } })
    fireEvent.change(within(form).getByLabelText('Message'), { target: { value: 'Tuesday at 10?' } })
    fireEvent.click(send)

    expect(await screen.findByText('Your interview')).toBeDefined()
    expect(api.messages).toHaveLength(1)
    expect(api.messages[0]).toMatchObject({ to: 'lead5@example.com', subject: 'Your interview', bodyText: 'Tuesday at 10?' })
    expect((within(form).getByLabelText('Subject') as HTMLInputElement).value).toBe('')
  })

  it("shows the lead's reply in the thread, and warns when it failed DMARC (ADR-0020)", async () => {
    installFakeApi({
      leads: [applicant()],
      messages: [
        {
          id: 1,
          leadId: 5,
          direction: 'in',
          status: 'received',
          kind: 'reply',
          channel: 'email',
          from: 'lead5@example.com',
          to: 'abcdefghij@reply.example.com',
          subject: 'Re: Your interview',
          bodyText: 'Tuesday works.',
          bodyHtml: null,
          attempts: 0,
          lastError: null,
          auto: false,
          flags: ['unverified'],
          actor: 'system',
          approvedBy: null,
          approvedAt: null,
          draftHash: null,
          createdAt: '2026-12-06T10:00:00.000Z',
          sentAt: '2026-12-06T10:00:00.000Z',
        },
      ],
    })
    renderDetail()
    fireEvent.click(await screen.findByRole('button', { name: /Re: Your interview/ }))
    expect(screen.getByText(/Reply from lead5@example\.com/)).toBeDefined()
    expect(screen.getByText('Tuesday works.')).toBeDefined()
    expect(screen.getByText(/did not vouch for this email/)).toBeDefined()
  })

  it('imports a .eml onto the thread with its own sender (roadmap 5.5)', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    const input = (await screen.findByLabelText(/Import an email/)) as HTMLInputElement
    const file = new File(['From: Dana <lead5@example.com>\r\nSubject: My availability\r\n\r\nFree all week.'], 'mail.eml', {
      type: 'message/rfc822',
    })
    fireEvent.change(input, { target: { files: [file] } })

    expect(await screen.findByText('Imported an email.')).toBeDefined()
    expect(api.messages[0]).toMatchObject({ kind: 'imported', direction: 'in', subject: 'My availability' })
    fireEvent.click(await screen.findByRole('button', { name: /My availability/ }))
    expect(screen.getByText(/Imported · from lead5@example\.com/)).toBeDefined()
    expect(screen.getByText('Free all week.')).toBeDefined()
  })

  it('holds an email for approval where the funnel asks, and approving sends it (ADR-0019)', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    api.funnels[0]!.approval = 'everyone'
    renderDetail()
    const form = await screen.findByRole('form', { name: 'Write an email' })
    fireEvent.change(within(form).getByLabelText('Subject'), { target: { value: 'Your interview' } })
    fireEvent.change(within(form).getByLabelText('Message'), { target: { value: 'Tuesday at 10?' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Send email' }))

    expect(await screen.findByText(/Saved as a draft/)).toBeDefined()
    const draft = await screen.findByRole('form', { name: 'Draft “Your interview”' })
    fireEvent.change(within(draft).getByLabelText('Message'), { target: { value: 'Tuesday at 11?' } })
    fireEvent.click(within(draft).getByRole('button', { name: 'Approve and send' }))

    await waitFor(() => expect(api.messages[0]).toMatchObject({ status: 'sent', bodyText: 'Tuesday at 11?' }))
  })

  it('promotes a quarantined lead and drops the spam banner', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Bot', isSpam: true })] })
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: 'Not spam' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Not spam' })).toBeNull())
    expect(api.leads[0]?.isSpam).toBe(false)
    expect(screen.getByText('System note')).toBeDefined()
  })

  it('still hands back to login when a 401 arrives behind an unrelated failure', async () => {
    const onSessionExpired = vi.fn()
    const api = installFakeApi({ leads: [applicant()], offline: /\/stages$/ })
    render(
      <LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={onSessionExpired} />,
    )
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    // The funnel request already failed for an ordinary reason; the session
    // ending afterwards must still win, or the reader is stranded here.
    api.expired = true
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'Called back.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }))

    await waitFor(() => expect(onSessionExpired).toHaveBeenCalled())
  })

  it('says so when the funnel fails to load, rather than a select that cannot move', async () => {
    installFakeApi({ leads: [applicant()], offline: /\/stages$/ })
    renderDetail()

    expect(await screen.findByRole('alert')).toBeDefined()
    // The lead itself loaded; it is stage movement that is unavailable.
    expect(screen.getByRole('heading', { name: 'Dana Okafor' })).toBeDefined()
  })

  it('says so when the lead is gone rather than showing an empty record', async () => {
    installFakeApi({ leads: [] })
    renderDetail(404)

    expect(await screen.findByRole('alert')).toBeDefined()
    expect(screen.getByText('That lead no longer exists.')).toBeDefined()
  })

  it('adds a detail, shows it, and removes it again', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' start_date ' } })
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'Nov 2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save detail' }))

    expect(await screen.findByText('Nov 2')).toBeDefined()
    expect(api.calls.at(-1)?.body).toEqual({ details: { start_date: 'Nov 2' } })
    expect(screen.getByText('Details updated')).toBeDefined()
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe(''))

    fireEvent.click(screen.getByRole('button', { name: 'Remove Start date' }))
    await waitFor(() => expect(screen.queryByText('Nov 2')).toBeNull())
    expect(api.leads[0]?.details).toEqual({})
  })

  it('uploads a file, lists it, and removes it after asking', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    const file = new File(['%PDF'], 'resume.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByLabelText('Attach a file'), { target: { files: [file] } })

    expect(await screen.findByRole('button', { name: 'resume.pdf' })).toBeDefined()
    const upload = api.calls.find((call) => call.method === 'POST' && call.path.endsWith('/attachments'))
    expect(upload?.query.get('filename')).toBe('resume.pdf')
    expect(upload?.contentType).toBe('application/pdf')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove resume.pdf' }))
    expect(api.leads[0]?.attachments).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Remove resume.pdf' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'resume.pdf' })).toBeNull())
    expect(api.leads[0]?.attachments).toEqual([])
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('refuses a file over the limit without sending it', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    const file = new File(['x'], 'huge.mov')
    Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 })
    fireEvent.change(screen.getByLabelText('Attach a file'), { target: { files: [file] } })

    expect((await screen.findByRole('alert')).textContent).toBeDefined()
    expect(api.calls.some((call) => call.path.endsWith('/attachments'))).toBe(false)
  })

  it('downloads a file through the API, under its own name', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })
    fireEvent.change(screen.getByLabelText('Attach a file'), {
      target: { files: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] },
    })
    const link = await screen.findByRole('button', { name: 'notes.txt' })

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
    fireEvent.click(link)

    await waitFor(() => expect(click).toHaveBeenCalled())
    const anchor = click.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('notes.txt')
    const saved = createObjectURL.mock.calls[0]![0]
    await expect(saved.text()).resolves.toBe('hello')
    // Never the stored type: an object URL carries none of the server's sandboxing.
    expect(saved.type).toBe('application/octet-stream')
    expect(api.calls.at(-1)?.authorization).toMatch(/^Bearer /)
  })

  it('names a removed detail and an attached file on the timeline', async () => {
    installFakeApi({
      leads: [
        makeLead({
          id: 5,
          events: [
            { id: 1, type: 'details_changed', payload: { keys: ['start_date'] }, actor: 'user:1', createdAt: '2026-07-01T12:00:00.000Z' },
            { id: 2, type: 'attachment_added', payload: { filename: 'offer.pdf' }, actor: 'user:1', createdAt: '2026-07-01T12:00:00.000Z' },
          ],
        }),
      ],
    })
    renderDetail()

    expect(await screen.findByText('Details updated')).toBeDefined()
    expect(screen.getByText('Start date')).toBeDefined()
    expect(screen.getByText('File attached')).toBeDefined()
    expect(screen.getByText('offer.pdf')).toBeDefined()
  })

  it('names a colleague on the timeline, and you as You', async () => {
    installFakeApi({
      leads: [
        makeLead({
          id: 5,
          events: [
            { id: 1, type: 'note_added', payload: { note: 'Called back' }, actor: 'user:8', createdAt: '2026-07-01T12:00:00.000Z' },
            { id: 2, type: 'note_added', payload: { note: 'Left a message' }, actor: `user:${TEST_USER.id}`, createdAt: '2026-07-01T12:00:00.000Z' },
          ],
        }),
      ],
    })
    renderDetail()

    expect(await screen.findByText('Sam Rivera')).toBeDefined()
    expect(screen.getByText('You')).toBeDefined()
  })

  it('deletes the lead only once "delete" is typed, then returns to the list', async () => {
    window.history.pushState(null, '', '/leads/5')
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    fireEvent.click(screen.getByRole('button', { name: 'Delete lead…' }))
    const confirm = screen.getByRole('button', { name: 'Delete for good' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type delete to confirm'), { target: { value: 'dele' } })
    expect(confirm.disabled).toBe(true)
    expect(api.leads).toHaveLength(1)

    fireEvent.change(screen.getByLabelText('Type delete to confirm'), { target: { value: 'delete' } })
    fireEvent.click(confirm)

    await waitFor(() => expect(window.location.pathname).toBe('/'))
    expect(api.leads).toEqual([])
    expect(api.calls.at(-1)?.method).toBe('DELETE')
  })

  it('backs out of deleting without touching the lead', async () => {
    const api = installFakeApi({ leads: [applicant()] })
    renderDetail()
    await screen.findByRole('heading', { name: 'Dana Okafor' })

    fireEvent.click(screen.getByRole('button', { name: 'Delete lead…' }))
    fireEvent.change(screen.getByLabelText('Type delete to confirm'), { target: { value: 'delete' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('button', { name: 'Delete for good' })).toBeNull()
    expect(api.leads).toHaveLength(1)
  })
})
