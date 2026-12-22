import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { describeEvent } from '../src/format.ts'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// Follow-up sequences in the app — ADR-0035, roadmap 14.2.

describe('Follow-ups settings', () => {
  it('adds steps, previews them, and saves the sequence on', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="sequences" onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('No steps yet.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add a step' }))
    const step = screen.getByRole('group', { name: 'Step 1' })
    fireEvent.change(within(step).getByLabelText('Subject'), { target: { value: 'Hi {{lead.name}}' } })
    fireEvent.change(within(step).getByLabelText('Message'), { target: { value: 'Still interested?' } })
    fireEvent.click(screen.getByLabelText('On'))

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await within(step).findByText('Hi Sample Applicant')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Leads that enter this stage from now on/)).toBeTruthy()
    const saved = Object.values(api.sequences)[0]!
    expect(saved).toMatchObject({
      enabled: true,
      steps: [{ delayMinutes: 0, subject: 'Hi {{lead.name}}', sendMode: 'draft' }],
    })
  })

  it('names the step the server refused', async () => {
    installFakeApi()
    render(<FunnelSettings section="sequences" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a step' }))
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'No subject here' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Step 1 is not complete/)
  })

  it('hides the subject for a chat step', async () => {
    installFakeApi()
    render(<FunnelSettings section="sequences" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a step' }))
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'telegram' } })
    expect(screen.queryByLabelText('Subject')).toBeNull()
  })
})

describe('Follow-ups on a lead', () => {
  it('shows the run and lets a person stop it', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadRuns[5] = {
      id: 1,
      stageId: 2,
      status: 'active',
      stepsTaken: 1,
      steps: 3,
      nextAt: '2026-12-23T14:00:00.000Z',
      stopReason: null,
      startedAt: '2026-12-21T14:00:00.000Z',
      endedAt: null,
    }
    render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect((await screen.findByText(/1 of 3 steps done/)).textContent).toMatch(/Next step/)
    fireEvent.click(screen.getByRole('button', { name: 'Stop follow-ups' }))
    expect(await screen.findByText(/Stopped because someone stopped it/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop follow-ups' })).toBeNull()
  })

  it('shows nothing for a lead that never had one', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('Dana Okafor')).toBeTruthy()
    expect(screen.queryByText('Follow-ups')).toBeNull()
  })

  it('labels the timeline events', () => {
    const base = { id: 1, leadId: 5, actor: 'system', createdAt: '2026-12-21T14:00:00.000Z' }
    expect(describeEvent({ ...base, type: 'sequence_step', payload: { step: 2, of: 3, draft: true } })).toMatchObject({
      label: 'Follow-up step 2 of 3',
      detail: 'Drafted for approval',
    })
    expect(describeEvent({ ...base, type: 'sequence_stopped', payload: { reason: 'replied' } })).toMatchObject({
      label: 'Follow-ups stopped',
      detail: 'The lead replied',
    })
  })
})
