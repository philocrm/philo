import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { LeadList } from '../src/LeadList.tsx'
import { installFakeApi, makeLead } from './support/fake-api.ts'

// CSV import and export — DESIGN.md.

const saved = vi.hoisted(() => [] as { blob: Blob; filename: string }[])
vi.mock('../src/saveBlob.ts', () => ({
  saveBlob: (blob: Blob, filename: string) => saved.push({ blob, filename }),
}))

function chooseFile(text: string) {
  const input = screen.getByLabelText('CSV file') as HTMLInputElement
  const file = new File([text], 'leads.csv', { type: 'text/csv' })
  fireEvent.change(input, { target: { files: [file] } })
}

function importCalls(api: ReturnType<typeof installFakeApi>) {
  return api.calls.filter((call) => call.path.endsWith('/import'))
}

describe('CSV export', () => {
  it('downloads the leads the list shows, with its filters', async () => {
    saved.length = 0
    const api = installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana Okafor' }), makeLead({ id: 2, name: 'Sam' })] })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0]!.filename).toMatch(/^leads-\d{4}-\d{2}-\d{2}\.csv$/)
    expect(await saved[0]!.blob.text()).toContain('Dana Okafor')
    const call = api.calls.find((entry) => entry.path === '/api/v1/leads/export')!
    expect(call.query.get('limit')).toBeNull()
    expect(call.query.get('offset')).toBeNull()
  })

  it('cannot export an empty list', async () => {
    installFakeApi({ leads: [] })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('0 leads')).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Export CSV' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('CSV import', () => {
  it('checks the file first, then imports on confirm', async () => {
    const api = installFakeApi({ leads: [] })
    render(<FunnelSettings section="import" onSessionExpired={vi.fn()} />)
    await screen.findByLabelText('CSV file')

    chooseFile('id,name,email\n,Dana,dana@example.com\n,Sam,sam@example.com\n')
    expect(await screen.findByText('2 leads are ready to import.')).toBeTruthy()
    expect(screen.getByText(/Not imported \(Philo sets these itself\): id\./)).toBeTruthy()
    expect(importCalls(api)).toHaveLength(1)
    expect(importCalls(api)[0]!.query.get('dryRun')).toBe('true')
    expect(importCalls(api)[0]!.contentType).toBe('text/csv')

    fireEvent.click(screen.getByRole('button', { name: 'Import 2 leads' }))
    expect(await screen.findByText('Imported 2 leads.')).toBeTruthy()
    expect(importCalls(api)).toHaveLength(2)
    expect(importCalls(api)[1]!.query.get('dryRun')).toBeNull()
  })

  it('lists the rows to fix and offers no import', async () => {
    installFakeApi({ leads: [] })
    render(<FunnelSettings section="import" onSessionExpired={vi.fn()} />)
    await screen.findByLabelText('CSV file')

    chooseFile('name,email\nDana,dana@example.com\nNobody,\n')
    expect(await screen.findByText(/Nothing was imported: 1 row needs fixing first\./)).toBeTruthy()
    expect(screen.getByText('Row 3 needs an email or a phone number.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Import \d/ })).toBeNull()
  })

  it('says why a whole file was refused', async () => {
    installFakeApi({ leads: [] })
    render(<FunnelSettings section="import" onSessionExpired={vi.fn()} />)
    await screen.findByLabelText('CSV file')

    chooseFile('name,email\n')
    expect(await screen.findByText('The file has a header row but no leads.')).toBeTruthy()
  })
})
