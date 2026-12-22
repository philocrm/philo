import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { describeEvent } from '../src/format.ts'
import { LeadVisitsPanel } from '../src/LeadVisits.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// Website tracking settings — ADR-0037, roadmap 16.1.

describe('Website tracking settings', () => {
  it('shows the tag, turns tracking on for the listed sites', async () => {
    const api = installFakeApi()
    render(<Settings section="tracking" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('<script src="http://localhost:3000/t.js" async></script>')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Record page views'))
    fireEvent.change(screen.getByLabelText('Your sites, one per line'), {
      target: { value: 'https://www.example.com/home\nhttps://shop.example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Page views from these sites are recorded/)).toBeTruthy()
    expect(api.tracking).toMatchObject({
      enabled: true,
      origins: ['https://www.example.com', 'https://shop.example.com'],
    })
    expect((screen.getByLabelText('Your sites, one per line') as HTMLTextAreaElement).value).toBe(
      'https://www.example.com\nhttps://shop.example.com',
    )
  })

  it('says what is wrong with a site address', async () => {
    installFakeApi()
    render(<Settings section="tracking" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.change(await screen.findByLabelText('Your sites, one per line'), { target: { value: 'not a site' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/full address/)
  })
})

describe('a lead’s website visits', () => {
  it('lists the visits with their pages, and hides when there are none', async () => {
    const api = installFakeApi()
    api.leadVisits[7] = [
      {
        id: 2,
        startedAt: '2027-01-05T15:00:00.000Z',
        lastAt: '2027-01-05T15:04:00.000Z',
        landingPath: '/pricing',
        referrerHost: 'news.example.org',
        attribution: { utmCampaign: 'winter' },
        pageCount: 2,
        pages: [
          { path: '/pricing', at: '2027-01-05T15:00:00.000Z' },
          { path: '/apply', at: '2027-01-05T15:04:00.000Z' },
        ],
      },
    ]
    render(<LeadVisitsPanel leadId={7} version="a" />)
    const visit = await screen.findByRole('button', {
      name: /2 pages, landed on \/pricing from news\.example\.org \(winter\)/,
    })
    expect(screen.queryByText('/apply')).toBeNull()
    fireEvent.click(visit)
    expect(await screen.findByText('/apply')).toBeTruthy()

    const { container } = render(<LeadVisitsPanel leadId={8} version="a" />)
    await waitFor(() => expect(api.calls.some((call) => call.path.endsWith('/leads/8/visits'))).toBe(true))
    expect(container.innerHTML).toBe('')
  })

  it('names a visit on the timeline', () => {
    expect(
      describeEvent({
        id: 1,
        type: 'site_visited',
        payload: { landingPath: '/pricing', referrerHost: 'news.example.org', visitId: 2, alert: true },
        actor: 'lead',
        createdAt: '2027-01-05T15:00:00.000Z',
      }),
    ).toMatchObject({ label: 'Visited your website', detail: 'Landed on /pricing from news.example.org' })
  })
})
