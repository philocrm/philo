import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_PASSWORD, TEST_USER } from './support/fake-api.ts'

// Two-step sign-in — ADR-0039, roadmap 18.3.

describe('Two-step sign-in', () => {
  it('turns on with the password and a code, then shows the recovery codes once', async () => {
    const api = installFakeApi()
    render(<Settings section="two-step" isAdmin={false} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: TEST_PASSWORD } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('JBSWY3DPEHPK3PXP')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Code from the app'), { target: { value: '000000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(/That code is not right/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Code from the app'), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('code0-xxxxx')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'I saved them' }))
    expect(await screen.findByText(/On\. 10 recovery codes left/)).toBeTruthy()
    expect(api.secondFactor.totp).toBe(true)
    // Only admins see the switch for everyone.
    expect(screen.queryByText('Require two-step sign-in')).toBeNull()
  })

  it('lets an admin require it only once their own is on', async () => {
    installFakeApi()
    render(<Settings section="two-step" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    const box = (await screen.findByLabelText('Require two-step sign-in')) as HTMLInputElement
    expect(box.disabled).toBe(true)
    expect(screen.getByText('Turn it on for yourself first.')).toBeTruthy()
  })

  it('requires it for everyone', async () => {
    const api = installFakeApi()
    api.secondFactor.totp = true
    api.secondFactor.recoveryCodesLeft = 10
    render(<Settings section="two-step" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Require two-step sign-in'))
    await waitFor(() => expect(api.secondFactor.required).toBe(true))
  })

  it('says when the organization’s sign-in service handles it', async () => {
    const api = installFakeApi()
    api.builtInIdp = false
    render(<Settings section="two-step" isAdmin={false} currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText(/sign-in service handles this/)).toBeTruthy()
  })

  it('lets an admin turn off a person’s two-step sign-in', async () => {
    const api = installFakeApi()
    const other = api.people.find((person) => person.id !== TEST_USER.id)!
    api.secondFactorIds = [other.id]
    render(<Settings section="people" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`Turn off two-step sign-in for`) }))
    await waitFor(() => expect(api.secondFactorIds).toEqual([]))
  })
})
