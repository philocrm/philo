import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { describeAction } from '../src/AuditLog.tsx'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi, TEST_USER } from './support/fake-api.ts'

// The audit log — ADR-0039, roadmap 18.4.

describe('Audit log', () => {
  it('lists who changed what, newest first, with field names only', async () => {
    installFakeApi()
    render(<Settings section="audit" isAdmin currentUserId={TEST_USER.id} onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('Changed settings › backups')).toBeTruthy()
    expect(screen.getByText(/hour, keep/)).toBeTruthy()
    expect(screen.getByText(/via an API key/)).toBeTruthy()
    expect(screen.getByText('Removed stages')).toBeTruthy()
    expect(screen.getByText(/stages 4/)).toBeTruthy()
  })

  it('reads routes in words', () => {
    expect(describeAction('GET /leads/export')).toBe('Exported the leads')
    expect(describeAction('POST /saved-replies')).toBe('Added saved replies')
  })
})
