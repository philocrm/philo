import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { LeadDetail } from '../src/LeadDetail.tsx'
import { actorLabel, describeEvent } from '../src/format.ts'
import { installFakeApi, makeLead, TEST_USER } from './support/fake-api.ts'

// Booking links in the app — ADR-0036, roadmap 15.2.

describe('Booking links settings', () => {
  it('adds a meeting type with its weekly hours', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="bookings" onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('No meeting types yet.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add a meeting type' }))
    const form = screen.getByRole('form', { name: 'New meeting type' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Intro call' } })
    expect((within(form).getByLabelText('Link name') as HTMLInputElement).value).toBe('intro-call')
    fireEvent.change(within(form).getByLabelText('Friday'), { target: { value: '' } })
    fireEvent.change(within(form).getByLabelText('Saturday'), { target: { value: '10:00-12:00' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Intro call')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'http://localhost:3000/b/intro-call' })).toBeTruthy()
    expect(api.bookingTypes[0]).toMatchObject({
      slug: 'intro-call',
      durationMinutes: 30,
      minNoticeMinutes: 240,
      availability: { '1': ['09:00-17:00'], '4': ['09:00-17:00'], '6': ['10:00-12:00'] },
    })
    expect(api.bookingTypes[0]!.availability['5']).toBeUndefined()
  })

  it('says when the link name is taken', async () => {
    const api = installFakeApi()
    api.bookingTypes.push({
      id: 9,
      funnelId: 99,
      slug: 'intro',
      name: 'Other funnel',
      durationMinutes: 30,
      bufferMinutes: 0,
      minNoticeMinutes: 240,
      horizonDays: 30,
      availability: {},
      location: '',
      hostUserId: null,
      stageId: null,
      caldavSet: false,
      enabled: true,
      url: 'http://localhost:3000/b/intro',
    })
    render(<FunnelSettings section="bookings" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a meeting type' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Intro' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/already uses that link name/)
  })
})

describe('Meetings on a lead', () => {
  it('lists meetings, cancels an upcoming one and copies the lead’s link', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    api.leadBookings[5] = [
      {
        id: 1,
        typeId: 1,
        typeName: 'Intro call',
        leadId: 5,
        startsAt: '2099-01-05T15:00:00.000Z',
        endsAt: '2099-01-05T15:30:00.000Z',
        status: 'booked',
        location: '',
        createdAt: '2026-12-21T14:00:00.000Z',
        cancelledAt: null,
      },
    ]
    api.leadBookingLinks[5] = [{ typeId: 1, name: 'Intro call', url: 'http://localhost:3000/b/intro?t=abc' }]
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    vi.spyOn(globalThis, 'confirm').mockReturnValue(true)

    render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByRole('heading', { name: 'Meetings' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy Intro call link' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/b/intro?t=abc')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel meeting' }))
    expect(await screen.findByText(/\(cancelled\)/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Cancel meeting' })).toBeNull()
  })

  it('shows nothing when there are no meeting types or meetings', async () => {
    installFakeApi({ leads: [makeLead({ id: 5, name: 'Dana Okafor' })] })
    render(<LeadDetail leadId={5} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('Dana Okafor')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Meetings' })).toBeNull()
  })

  it('labels the timeline events and who did them', () => {
    const base = { id: 1, leadId: 5, actor: 'booking:intro', createdAt: '2026-12-21T14:00:00.000Z' }
    expect(
      describeEvent({
        ...base,
        type: 'booking_created',
        payload: { type: 'Intro call', startsAt: '2099-01-05T15:00:00.000Z' },
      }),
    ).toMatchObject({
      label: 'Meeting booked',
      detail: expect.stringMatching(/^Intro call, /),
    })
    expect(describeEvent({ ...base, type: 'booking_cancelled', payload: { type: 'Intro call' } })).toMatchObject({
      label: 'Meeting cancelled',
      detail: 'Intro call',
    })
    expect(actorLabel('booking:intro', TEST_USER.id)).toBe('The lead')
    expect(actorLabel('sequence:3', TEST_USER.id)).toBe('Follow-ups')
  })
})

describe('Booking calendar setting', () => {
  it('stores a calendar address without showing it again, and can remove it', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="bookings" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a meeting type' }))
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'Intro' } })
    fireEvent.change(screen.getByLabelText(/^Calendar to check for busy times/), {
      target: { value: 'https://me:pw@cal.example.com/dav/' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Intro' }))
    expect(api.bookingTypes[0]!.caldavSet).toBe(true)
    const field = screen.getByLabelText(/^Calendar to check for busy times/) as HTMLInputElement
    expect(field.value).toBe('')
    expect(field.placeholder).toMatch(/A calendar is set/)
    fireEvent.click(screen.getByLabelText('Stop checking the calendar'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('button', { name: 'Edit Intro' })
    expect(api.bookingTypes[0]!.caldavSet).toBe(false)
  })
})
