import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadPortalPanel } from '../src/LeadPortal.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// The lead portal — ADR-0041, roadmap 19.1a.

describe('Lead portal settings', () => {
  it('turns the portal on and sets how long a link works', async () => {
    const api = installFakeApi()
    render(<Settings section="portal" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Turn on the lead portal'))
    fireEvent.change(screen.getByLabelText('Days a link works'), { target: { value: '14' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Links in your messages now open the portal/)).toBeTruthy()
    expect(api.portal).toEqual({ enabled: true, linkDays: 14 })
  })

  it('says what is wrong with the number of days', async () => {
    installFakeApi()
    render(<Settings section="portal" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.change(await screen.findByLabelText('Days a link works'), { target: { value: '400' } })
    // Past the browser's own check, as an older browser would send it.
    fireEvent.submit(screen.getByRole('form', { name: 'Lead portal' }))
    expect((await screen.findByRole('alert')).textContent).toBe('A link can work for 1 to 365 days.')
  })
})

describe('a lead’s portal link', () => {
  it('stays hidden while the portal is off', async () => {
    installFakeApi()
    const { container } = render(<LeadPortalPanel leadId={7} />)
    await waitFor(() => expect(container.innerHTML).toBe(''))
  })

  it('makes, replaces and turns off a link', async () => {
    const api = installFakeApi()
    api.portal.enabled = true
    vi.spyOn(globalThis, 'confirm').mockReturnValue(true)
    render(<LeadPortalPanel leadId={7} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Make a link' }))
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy()
    expect(screen.getByText(/Not opened yet/)).toBeTruthy()
    const first = api.portalLinks[7]!.url
    fireEvent.click(screen.getByRole('button', { name: 'Replace link' }))
    await waitFor(() => expect(api.portalLinks[7]?.url).not.toBe(first))
    fireEvent.click(screen.getByRole('button', { name: 'Turn off link' }))
    expect(await screen.findByRole('button', { name: 'Make a link' })).toBeTruthy()
    expect(api.portalLinks[7]).toBeUndefined()
  })
})
