import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// Server status — ADR-0039, roadmap 18.2.

describe('Server status', () => {
  it('shows the version, a newer release, storage, backups and jobs', async () => {
    installFakeApi()
    render(<Settings section="status" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText(/Philo 0\.12\.0/)).toBeTruthy()
    expect(screen.getByText(/Version 0\.13\.0 is out/)).toBeTruthy()
    expect(screen.getByText('SQLite')).toBeTruthy()
    expect(screen.getByText('46 of 46')).toBeTruthy()
    expect(screen.getByText('No backup yet.')).toBeTruthy()
    expect(screen.getByText(/Stage rules/)).toBeTruthy()
  })
})
