import { fireEvent, render, screen, waitFor, waitForElementToBeRemoved, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LeadList } from '../src/LeadList.tsx'
import type { SavedView } from '../src/api.ts'
import { installFakeApi, makeLead } from './support/fake-api.ts'

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

/** Comfortably past the list's 250ms search debounce. */
const SETTLE_MS = 400

const searchBox = () => screen.getByRole('combobox', { name: 'Search' })
const typeSearch = (value: string) => fireEvent.change(searchBox(), { target: { value } })

function leads() {
  return [
    makeLead({ id: 1, name: 'Dana Okafor', phone: '555-0100', fields: { endorsements: 'hazmat' } }),
    makeLead({ id: 2, name: 'Sam Reyes', stageId: 2, stageName: 'Contacted' }),
  ]
}

function view(overrides: Partial<SavedView> & { id: number; name: string }): SavedView {
  return {
    query: '',
    sort: null,
    order: null,
    shared: false,
    createdBy: 7,
    canEdit: true,
    mine: true,
    createdAt: '2026-07-01T12:00:00.000Z',
    updatedAt: '2026-07-01T12:00:00.000Z',
    ...overrides,
  }
}
const tabs = () => within(screen.getByRole('navigation', { name: 'Saved views' }))
const sortBox = () => screen.getByRole('combobox', { name: 'Sort' }) as HTMLSelectElement

describe('LeadList', () => {
  it('lists leads with their contact details and stage', async () => {
    installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)

    expect(await screen.findByText('Dana Okafor')).toBeDefined()
    expect(screen.getByText('lead1@example.com · 555-0100')).toBeDefined()
    expect(within(screen.getByRole('table')).getByText('Contacted')).toBeDefined()
    expect(screen.getByText('2 leads')).toBeDefined()
  })

  it('searches the API rather than filtering what it already has', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    typeSearch('hazmat')

    await waitForElementToBeRemoved(() => screen.queryByText('Sam Reyes'))
    expect(screen.getByText('Dana Okafor')).toBeDefined()
    const searched = api.calls.filter((call) => call.query.get('search') === 'hazmat')
    expect(searched.length).toBeGreaterThan(0)
    expect(searched[0]?.query.get('spam')).toBe('false')
  })

  it('filters by stage', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    typeSearch('stage:contacted')

    await waitForElementToBeRemoved(() => screen.queryByText('Dana Okafor'))
    expect(screen.getByText('Sam Reyes')).toBeDefined()
    expect(api.calls.some((call) => call.query.get('stage') === '2')).toBe(true)
  })

  it('shows time in stage and last contact, and filters by time without contact — ADR-0014', async () => {
    const api = installFakeApi({
      leads: [
        makeLead({ id: 1, name: 'Dana Okafor', stageEnteredAt: hoursAgo(30), lastContactAt: hoursAgo(2), lastReplyAt: hoursAgo(5) }),
        makeLead({ id: 2, name: 'Sam Reyes', stageEnteredAt: hoursAgo(24 * 9), lastContactAt: null }),
      ],
    })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    const table = within(screen.getByRole('table'))
    expect(table.getByText('30h')).toBeDefined()
    expect(table.getByText('2h ago')).toBeDefined()
    expect(table.getByText('9d')).toBeDefined()
    // Sam has neither a contact nor a reply; Dana replied five hours ago (ADR-0019).
    expect(table.getAllByText('None')).toHaveLength(2)
    expect(table.getByText('5h ago')).toBeDefined()

    typeSearch('no-contact:24h')
    await waitForElementToBeRemoved(() => screen.queryByText('Dana Okafor'))
    expect(screen.getByText('Sam Reyes')).toBeDefined()
    expect(api.calls.some((call) => call.query.get('noContactOver') === '24')).toBe(true)

    typeSearch('no-reply:2d')
    await waitFor(() => expect(api.calls.some((call) => call.query.get('noReplyOver') === '48')).toBe(true))

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'longestInStage' } })
    await waitFor(() =>
      expect(api.calls.some((call) => call.query.get('sort') === 'stageEntered' && call.query.get('order') === 'asc')).toBe(true),
    )
  })

  it('promotes a quarantined lead out of the spam view', async () => {
    const api = installFakeApi({
      leads: [makeLead({ id: 3, name: 'Bot Submission', isSpam: true })],
    })
    render(<LeadList isSpam onSessionExpired={vi.fn()} />)
    await screen.findByText('Bot Submission')

    fireEvent.click(screen.getByRole('button', { name: 'Not spam' }))

    await waitForElementToBeRemoved(() => screen.queryByText('Bot Submission'))
    expect(api.leads[0]?.isSpam).toBe(false)
    expect(screen.getByText('Nothing is quarantined.')).toBeDefined()
  })

  it('pages through a list longer than one screenful', async () => {
    const many = Array.from({ length: 60 }, (_, index) => makeLead({ id: index + 1 }))
    const api = installFakeApi({ leads: many })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)

    expect(await screen.findByText('1–50 of 60')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Previous' }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('51–60 of 60')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true)
    expect(api.calls.some((call) => call.query.get('offset') === '50')).toBe(true)
  })

  it('steps back a page when promoting empties the one being read', async () => {
    const many = Array.from({ length: 51 }, (_, index) => makeLead({ id: index + 1, isSpam: true }))
    installFakeApi({ leads: many })
    render(<LeadList isSpam onSessionExpired={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Next' }))
    expect(await screen.findByText('51–51 of 51')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Not spam' }))

    // The last row on page two is gone, so page two is gone with it — without
    // the step-back the reader would be left looking at an empty table.
    expect(await screen.findByText('Lead 1')).toBeDefined()
    expect(screen.getByText('50 leads')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull()
  })

  it('stays on the page being read once the debounce has settled', async () => {
    const many = Array.from({ length: 60 }, (_, index) => makeLead({ id: index + 1 }))
    installFakeApi({ leads: many })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('1–50 of 60')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('51–60 of 60')

    // The search debounce must not fire on mount; if it does, it resets the
    // page under the reader a quarter-second after they turned it.
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
    expect(screen.getByText('51–60 of 60')).toBeDefined()
  })

  it('labels the rows on screen, not the page being fetched', async () => {
    const many = Array.from({ length: 60 }, (_, index) => makeLead({ id: index + 1 }))
    const api = installFakeApi({ leads: many })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('1–50 of 60')

    let release: (() => void) | undefined
    api.hold = new Promise<void>((resolve) => {
      release = resolve
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    // Page two is still in flight, so the label must still describe page one.
    expect(screen.getByText('1–50 of 60')).toBeDefined()
    api.hold = undefined
    release?.()
    expect(await screen.findByText('51–60 of 60')).toBeDefined()
  })

  it('says so when the funnel itself fails to load', async () => {
    installFakeApi({ leads: leads(), offline: /\/stages$/ })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)

    expect(await screen.findByRole('alert')).toBeDefined()
    // The leads themselves still arrived; it is the filter that is broken.
    expect(await screen.findByText('Dana Okafor')).toBeDefined()
  })

  it('does not fetch the funnel for a view that has no stage filter', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 3, isSpam: true })] })
    render(<LeadList isSpam onSessionExpired={vi.fn()} />)
    await screen.findByRole('button', { name: 'Not spam' })

    expect(api.calls.some((call) => call.path === '/api/v1/stages')).toBe(false)
  })

  it('hands back to the login screen when the session has expired', async () => {
    const onSessionExpired = vi.fn()
    installFakeApi({ leads: leads(), expired: true })
    render(<LeadList isSpam={false} onSessionExpired={onSessionExpired} />)

    await waitFor(() => expect(onSessionExpired).toHaveBeenCalled())
  })

  it('filters by ad source and campaign through the API — ADR-0018', async () => {
    const api = installFakeApi({
      leads: [
        makeLead({ id: 1, name: 'Dana Okafor', attribution: { utmSource: 'Facebook', utmCampaign: 'winter' } }),
        makeLead({ id: 2, name: 'Sam Reyes', attribution: { utmSource: 'google', utmCampaign: 'winter' } }),
        makeLead({ id: 3, name: 'Kim Lee' }),
      ],
    })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Kim Lee')

    typeSearch(' source:facebook ')
    await waitForElementToBeRemoved(() => screen.queryByText('Sam Reyes'), { timeout: SETTLE_MS * 3 })
    expect(screen.getByText('Dana Okafor')).toBeDefined()
    expect(screen.queryByText('Kim Lee')).toBeNull()
    expect(api.calls.some((call) => call.query.get('utmSource') === 'facebook')).toBe(true)

    typeSearch('campaign:WINTER')
    expect(await screen.findByText('Sam Reyes', {}, { timeout: SETTLE_MS * 3 })).toBeDefined()
    expect(screen.queryByText('Kim Lee')).toBeNull()
    expect(api.calls.some((call) => call.query.get('utmCampaign') === 'WINTER' && !call.query.has('utmSource'))).toBe(true)
  })

  it('does not run a search with a mistake in it, and says what is wrong — ADR-0022', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')
    const before = api.calls.filter((call) => call.path === '/api/v1/leads').length

    typeSearch('hazmat stage:nowhere')

    expect(await screen.findByText(/has no stage named “nowhere”/, {}, { timeout: SETTLE_MS * 3 })).toBeDefined()
    // The list keeps what it had rather than showing a broader one than asked for.
    expect(screen.getByText('Sam Reyes')).toBeDefined()
    expect(api.calls.filter((call) => call.path === '/api/v1/leads')).toHaveLength(before)

    typeSearch('hazmat stag:contacted')
    expect(await screen.findByText(/There is no stag: filter. Did you mean stage:\?/, {}, { timeout: SETTLE_MS * 3 })).toBeDefined()
  })

  it('shows each filter as a chip that removes it', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    typeSearch('dana no-contact:2d')
    expect(await screen.findByText('No contact for 2 days')).toBeDefined()
    await waitFor(() =>
      expect(api.calls.some((call) => call.query.get('noContactOver') === '48' && call.query.get('search') === 'dana')).toBe(true),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Remove No contact for 2 days' }))
    expect((searchBox() as HTMLInputElement).value).toBe('dana')
    await waitFor(() => {
      const last = api.calls.findLast((call) => call.path === '/api/v1/leads')
      expect(last?.query.get('search')).toBe('dana')
      expect(last?.query.has('noContactOver')).toBe(false)
    })
  })

  it('keeps the search in the URL, and opens on it', async () => {
    const api = installFakeApi({ leads: leads() })
    window.history.replaceState(null, '', '/leads?q=hazmat')
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)

    expect((searchBox() as HTMLInputElement).value).toBe('hazmat')
    await screen.findByText('Dana Okafor')
    expect(api.calls.filter((call) => call.path === '/api/v1/leads').every((call) => call.query.get('search') === 'hazmat')).toBe(true)

    typeSearch('stage:Contacted')
    await waitFor(() => expect(window.location.search).toBe('?q=stage%3AContacted'))
    typeSearch('')
    await waitFor(() => expect(window.location.search).toBe(''))
  })

  it('offers operators, then their values, as it is typed', async () => {
    installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    const box = searchBox() as HTMLInputElement
    box.focus()
    fireEvent.change(box, { target: { value: 'sta', selectionStart: 3 } })
    const listbox = await screen.findByRole('listbox', { name: 'Suggestions' })
    expect(within(listbox).getByRole('option', { name: /stage:/ })).toBeDefined()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(box.value).toBe('stage:')

    fireEvent.change(box, { target: { value: 'stage:con', selectionStart: 9 } })
    const option = await screen.findByRole('option', { name: 'Contacted' })
    fireEvent.mouseDown(option)
    expect(box.value).toBe('stage:Contacted ')
    expect(await screen.findByText('Stage: Contacted')).toBeDefined()
  })

  it('lists the operators under Filters, and adds one when picked', async () => {
    installFakeApi({ leads: leads() })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByRole('button', { name: 'next:overdue' }))
    expect((searchBox() as HTMLInputElement).value).toBe('next:')
  })

  it('takes typed-field and checklist filters the toolbar never had — ADR-0014', async () => {
    const api = installFakeApi({ leads: leads() })
    api.fields.push({
      id: 1,
      funnelId: 1,
      key: 'years',
      label: 'Years driving',
      type: 'number',
      options: [],
      intakeKeys: [], aiExcluded: false,
      position: 0,
      createdAt: new Date().toISOString(),
    })
    render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    typeSearch('f.years>=2 has:issues')
    expect(await screen.findByText('Years driving ≥ 2')).toBeDefined()
    await waitFor(() =>
      expect(api.calls.some((call) => call.query.get('f.years.gte') === '2' && call.query.get('fieldIssues') === 'true')).toBe(true),
    )

    typeSearch('f.nope:1')
    expect(await screen.findByText(/has no field “nope”/, {}, { timeout: SETTLE_MS * 3 })).toBeDefined()
  })

  it('takes words and dates in the spam view, and nothing that needs a stage', async () => {
    const api = installFakeApi({ leads: [makeLead({ id: 3, name: 'Bot Submission', isSpam: true })] })
    render(<LeadList isSpam onSessionExpired={vi.fn()} />)
    await screen.findByText('Bot Submission')

    typeSearch('stage:new')
    expect(await screen.findByText(/not available in Spam/, {}, { timeout: SETTLE_MS * 3 })).toBeDefined()

    typeSearch('after:2026-01-01')
    await waitFor(() => expect(api.calls.some((call) => call.query.has('createdAfter'))).toBe(true))
    expect(api.calls.some((call) => call.path === '/api/v1/stages')).toBe(false)
  })

  describe('saved views — ADR-0024', () => {
    it('opens a view as one click: its search and sort, applied at once', async () => {
      const api = installFakeApi({
        leads: leads(),
        views: [view({ id: 1, name: 'Contacted', query: 'stage:contacted', sort: 'lastContact', order: 'desc', shared: true })],
      })
      window.history.replaceState(null, '', '/')
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')
      expect(tabs().getByRole('button', { name: 'All leads' }).getAttribute('aria-pressed')).toBe('true')

      fireEvent.click(await tabs().findByRole('button', { name: 'Contacted Shared' }))

      expect((searchBox() as HTMLInputElement).value).toBe('stage:contacted')
      expect(sortBox().value).toBe('recentContact')
      await waitForElementToBeRemoved(() => screen.queryByText('Dana Okafor'))
      const last = api.calls.findLast((call) => call.path === '/api/v1/leads')
      expect(last?.query.get('stage')).toBe('2')
      expect(last?.query.get('sort')).toBe('lastContact')
      expect(tabs().getByRole('button', { name: 'Contacted Shared' }).getAttribute('aria-pressed')).toBe('true')
      expect(window.location.search).toBe('?q=stage%3Acontacted')

      fireEvent.click(tabs().getByRole('button', { name: 'All leads' }))
      expect((searchBox() as HTMLInputElement).value).toBe('')
      expect(sortBox().value).toBe('newest')
      expect(await screen.findByText('Dana Okafor')).toBeDefined()
    })

    it('saves the search in the box as a view, shared if asked', async () => {
      const api = installFakeApi({ leads: leads() })
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')
      expect(tabs().queryByRole('button', { name: 'Save view' })).toBeNull()

      typeSearch('hazmat no-contact:2d')
      fireEvent.change(sortBox(), { target: { value: 'nextStep' } })
      fireEvent.click(await tabs().findByRole('button', { name: 'Save view' }, { timeout: SETTLE_MS * 3 }))
      fireEvent.change(screen.getByRole('textbox', { name: 'View name' }), { target: { value: 'Hazmat, quiet' } })
      fireEvent.click(screen.getByRole('checkbox', { name: 'Share with everyone' }))
      fireEvent.click(within(screen.getByRole('form', { name: 'Save view' })).getByRole('button', { name: 'Save view' }))

      const saved = await tabs().findByRole('button', { name: 'Hazmat, quiet Shared' })
      await waitFor(() => expect(saved.getAttribute('aria-pressed')).toBe('true'))
      const post = api.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/views')
      expect(post?.body).toEqual({
        name: 'Hazmat, quiet',
        query: 'hazmat no-contact:2d',
        sort: 'nextStep',
        order: 'asc',
        shared: true,
      })
      expect(within(saved).getByText('Shared')).toBeDefined()
      expect(tabs().queryByRole('button', { name: 'Save view' })).toBeNull()
    })

    it('offers to save a changed search back to the view it came from', async () => {
      const api = installFakeApi({ leads: leads(), views: [view({ id: 4, name: 'Hazmat', query: 'hazmat' })] })
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')
      fireEvent.click(await tabs().findByRole('button', { name: 'Hazmat' }))

      typeSearch('hazmat stage:new')
      fireEvent.click(await tabs().findByRole('button', { name: 'Save to “Hazmat”' }, { timeout: SETTLE_MS * 3 }))

      await waitFor(() => expect(tabs().getByRole('button', { name: 'Hazmat' }).getAttribute('aria-pressed')).toBe('true'))
      const patch = api.calls.find((call) => call.method === 'PATCH' && call.path === '/api/v1/views/4')
      expect(patch?.body).toEqual({ query: 'hazmat stage:new', sort: null, order: null })
    })

    it('shows the mistake for a view naming a stage that is gone, and does not run it', async () => {
      const api = installFakeApi({ leads: leads(), views: [view({ id: 2, name: 'Old stage', query: 'stage:"Phone screen"' })] })
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Sam Reyes')
      const before = api.calls.filter((call) => call.path === '/api/v1/leads').length

      fireEvent.click(await tabs().findByRole('button', { name: 'Old stage' }))

      expect(await screen.findByText(/has no stage named “Phone screen”/)).toBeDefined()
      expect(api.calls.filter((call) => call.path === '/api/v1/leads')).toHaveLength(before)
      // A search that does not run is not offered for saving.
      expect(tabs().queryByRole('button', { name: /^Save/ })).toBeNull()
    })

    it('renames and deletes the open view from its menu', async () => {
      const api = installFakeApi({ leads: leads(), views: [view({ id: 3, name: 'Mine', query: 'hazmat' })] })
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')
      fireEvent.click(await tabs().findByRole('button', { name: 'Mine' }))

      fireEvent.click(tabs().getByRole('button', { name: 'Mine options' }))
      fireEvent.click(screen.getByRole('button', { name: 'Rename…' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'View name' }), { target: { value: 'Hazmat drivers' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await tabs().findByRole('button', { name: 'Hazmat drivers' })).toBeDefined()
      expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ name: 'Hazmat drivers' })

      fireEvent.click(tabs().getByRole('button', { name: 'Hazmat drivers options' }))
      fireEvent.click(screen.getByRole('button', { name: 'Delete view' }))
      await waitFor(() => expect(tabs().queryByRole('button', { name: 'Hazmat drivers' })).toBeNull())
      expect(api.views).toEqual([])
    })

    it('leaves a shared view it may not change without a menu', async () => {
      installFakeApi({
        leads: leads(),
        views: [view({ id: 5, name: 'Team', query: 'hazmat', shared: true, canEdit: false, mine: false, createdBy: 2 })],
      })
      render(<LeadList isSpam={false} onSessionExpired={vi.fn()} />)
      fireEvent.click(await tabs().findByRole('button', { name: 'Team Shared' }))
      await waitFor(() => expect(tabs().getByRole('button', { name: 'Team Shared' }).getAttribute('aria-pressed')).toBe('true'))
      expect(tabs().queryByRole('button', { name: 'Team options' })).toBeNull()
    })

    it('has no tabs in the spam or follow-up views', async () => {
      const api = installFakeApi({ leads: leads() })
      const { unmount } = render(<LeadList isSpam onSessionExpired={vi.fn()} />)
      await waitFor(() => expect(api.calls.some((call) => call.path === '/api/v1/leads')).toBe(true))
      expect(screen.queryByRole('navigation', { name: 'Saved views' })).toBeNull()
      unmount()
      render(<LeadList isSpam={false} followUps onSessionExpired={vi.fn()} />)
      await waitFor(() => expect(api.calls.filter((call) => call.path === '/api/v1/leads').length).toBeGreaterThan(1))
      expect(screen.queryByRole('navigation', { name: 'Saved views' })).toBeNull()
      expect(api.calls.some((call) => call.path === '/api/v1/views')).toBe(false)
    })
  })
})
