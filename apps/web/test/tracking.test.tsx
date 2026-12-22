import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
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
