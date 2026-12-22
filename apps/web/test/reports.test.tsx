import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { formatDuration } from '../src/format.ts'
import { changeText, Reports, shiftDay } from '../src/Reports.tsx'
import { installFakeApi, makeLead } from './support/fake-api.ts'

// The Reports screen — ADR-0031.

function reportCalls(api: ReturnType<typeof installFakeApi>) {
  return api.calls.filter((call) => call.path.endsWith('/report'))
}

describe('Reports', () => {
  it('shows the default 90 days, then compares with the 90 days before', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1, name: 'Dana Okafor' }), makeLead({ id: 2, name: 'Sam' })] })
    render(<Reports onSessionExpired={vi.fn()} />)

    await waitFor(() => expect(document.querySelector('.report-total')?.textContent).toBe('2 new leads'))
    await waitFor(() => expect(reportCalls(api)).toHaveLength(2))
    const [first, before] = reportCalls(api)
    expect(first!.query.get('from')).toBeNull()
    expect(before!.query.get('from')).toBe('2026-06-25')
    expect(before!.query.get('to')).toBe('2026-09-22')
    expect(await screen.findByText(/Same as the previous 90 days/)).toBeTruthy()
  })

  it('asks for a dated range counted back from the business day', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1 })] })
    render(<Reports onSessionExpired={vi.fn()} />)
    await waitFor(() => expect(document.querySelector('.report-total')?.textContent).toBe('1 new lead'))

    fireEvent.change(screen.getByLabelText('Range'), { target: { value: '30' } })
    await waitFor(() => expect(reportCalls(api).some((call) => call.query.get('from') === '2026-11-22')).toBe(true))
    const dated = reportCalls(api).find((call) => call.query.get('from') === '2026-11-22')
    expect(dated!.query.get('to')).toBe('2026-12-21')
  })

  it('adds a conversion column for a target stage, and sends the breakdown', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1 })] })
    render(<Reports onSessionExpired={vi.fn()} />)
    await waitFor(() => expect(document.querySelector('.report-total')?.textContent).toBe('1 new lead'))

    fireEvent.change(screen.getByLabelText('Break down by'), { target: { value: 'utm_source' } })
    fireEvent.change(screen.getByLabelText('Conversion to'), { target: { value: '1' } })
    const heading = await screen.findByRole('columnheader', { name: 'Reached New' })
    expect(heading).toBeTruthy()
    // The comparison request asks for neither: it reads only the total.
    const last = reportCalls(api).findLast((call) => call.query.get('target') !== null)!
    expect(last.query.get('by')).toBe('utm_source')
    expect(last.query.get('target')).toBe('1')
    const table = heading.closest('table')!
    expect(within(table).getByText('100%')).toBeTruthy()
  })

  it('offers credit across website visits for a UTM breakdown, not for forms', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 1 })] })
    render(<Reports onSessionExpired={vi.fn()} />)
    await waitFor(() => expect(document.querySelector('.report-total')?.textContent).toBe('1 new lead'))
    expect(screen.queryByLabelText('Credit')).toBeNull()
    fireEvent.change(screen.getByLabelText('Break down by'), { target: { value: 'utm_campaign' } })
    fireEvent.change(screen.getByLabelText('Credit'), { target: { value: 'linear' } })
    expect(await screen.findByText(/Shared credit splits each lead evenly/)).toBeTruthy()
    expect(reportCalls(api).some((call) => call.query.get('model') === 'linear')).toBe(true)
  })

  it('lists close reasons and who moved leads', async () => {
    installFakeApi({
      leads: [makeLead({ id: 1 })],
      reportPatch: (report) => ({
        ...report,
        moves: { person: 3, rule: 2, agent: 1, system: 0 },
        closeReasons: [
          {
            stageId: 3,
            stageName: 'Closed',
            fieldId: 9,
            fieldKey: 'reason',
            fieldLabel: 'Reason',
            counts: [
              { value: 'Price', leads: 2 },
              { value: '(no answer)', leads: 1 },
            ],
          },
        ],
      }),
    })
    render(<Reports onSessionExpired={vi.fn()} />)

    const reasons = await screen.findByRole('region', { name: 'Reason in Closed' })
    expect(within(reasons).getByText('Price')).toBeTruthy()
    const moves = screen.getByRole('region', { name: 'Who moved leads' })
    expect(within(moves).getByText('Rules').nextElementSibling?.textContent).toBe('2')
  })

  it('says so when the report fails', async () => {
    const api = installFakeApi({ offline: /\/report$/ })
    render(<Reports onSessionExpired={vi.fn()} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(api.calls.some((call) => call.path.endsWith('/report'))).toBe(true)
  })
})

describe('report helpers', () => {
  it('moves days across months and years', () => {
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28')
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('describes the change on the previous period', () => {
    expect(changeText(12, 10, 30)).toBe('+20% on the previous 30 days (10)')
    expect(changeText(5, 10, 365)).toBe('-50% on the previous 12 months (10)')
    expect(changeText(3, 0, 90)).toBe('None in the previous 90 days')
    expect(changeText(0, 0, 90)).toBe('None in the previous 90 days either')
  })

  it('formats durations', () => {
    expect(formatDuration(30)).toBe('<1m')
    expect(formatDuration(45 * 60)).toBe('45m')
    expect(formatDuration(6 * 3600)).toBe('6h')
    expect(formatDuration(3 * 86_400)).toBe('3d')
  })
})
