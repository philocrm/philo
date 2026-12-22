import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// Backups — ADR-0039, roadmap 18.1.

describe('Backup settings', () => {
  it('saves the schedule and takes a backup now', async () => {
    const api = installFakeApi()
    render(<Settings section="backups" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('/data/backups')).toBeTruthy()
    expect(screen.getByText('No backups yet.')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Back up every day'))
    fireEvent.change(screen.getByLabelText('At'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Backups to keep'), { target: { value: '14' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Saved. A backup runs every day at 02:00.')).toBeTruthy()
    await waitFor(() => expect(api.backups).toMatchObject({ enabled: true, hour: 2, keep: 14 }))

    fireEvent.click(screen.getByRole('button', { name: 'Back up now' }))
    expect(await screen.findByText('philo-20260301-030000Z.philo.gz')).toBeTruthy()
    expect(screen.getByText(/checked\./)).toBeTruthy()
  })

  it('says when the server has nowhere to put backups', async () => {
    const api = installFakeApi()
    api.backups.target = null
    render(<Settings section="backups" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText(/This server has nowhere to put backups/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Back up now' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
