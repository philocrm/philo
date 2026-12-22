import { fireEvent, render, screen, waitFor, waitForElementToBeRemoved, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FunnelBoard, withCardMoved, withStagePlaced } from '../src/FunnelBoard.tsx'
import { LIFT_DELAY_MS } from '../src/touchDrag.ts'
import { installFakeApi, makeLead, type FakeApi } from './support/fake-api.ts'

/** New holds two, Contacted and Closed are empty — see TEST_STAGES. */
function leads() {
  return [
    makeLead({ id: 1, name: 'Dana Okafor' }),
    makeLead({ id: 2, name: 'Sam Reyes' }),
  ]
}

function column(name: string) {
  return screen.getByRole('region', { name })
}

/** The stage a lead sits in, read back off the fake's own state. */
function stageOf(api: FakeApi, id: number): string | undefined {
  return api.leads.find((lead) => lead.id === id)?.stageName
}

/** Opens a column's options menu, where rename, reorder and delete live. */
function openOptions(name: string) {
  fireEvent.click(screen.getByRole('button', { name: `${name} options` }))
}

/** A column's drag handle: decorative to a screen reader, which reorders from the menu. */
function gripOf(name: string): HTMLElement {
  return column(name).querySelector('.column-grip') as HTMLElement
}

/** jsdom builds no DataTransfer, and dragstart writes to one. */
function dragStart(card: HTMLElement) {
  fireEvent.dragStart(card, { dataTransfer: { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: 'none' } })
}

function cardOf(name: string): HTMLElement {
  return screen.getByText(name).closest('li')!
}

/** jsdom does no layout, so "what is under the finger" is answered by the test. */
function fingerOver(element: Element | null) {
  document.elementFromPoint = () => element
  document.elementsFromPoint = () => (element === null ? [] : [element])
}

const lift = () => new Promise((resolve) => setTimeout(resolve, LIFT_DELAY_MS + 50))

describe('dragging with a finger', () => {
  it('lifts a held card and drops it on the column under the finger', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    const dana = cardOf('Dana Okafor')

    fireEvent.pointerDown(dana, { pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 10 })
    await lift()
    expect(dana.classList.contains('is-lifted')).toBe(true)

    fingerOver(column('Closed'))
    fireEvent.pointerMove(dana, { pointerType: 'touch', pointerId: 1, clientX: 300, clientY: 40 })
    await waitFor(() => expect(column('Closed').classList.contains('is-over')).toBe(true))
    fireEvent.pointerUp(dana, { pointerType: 'touch', pointerId: 1, clientX: 300, clientY: 40 })

    await waitFor(() => expect(within(column('Closed')).getByText('Dana Okafor')).toBeDefined())
    await waitFor(() => expect(stageOf(api, 1)).toBe('Closed'))
  })

  it('treats a finger that moves before the lift as a scroll', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    const dana = cardOf('Dana Okafor')

    fireEvent.pointerDown(dana, { pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerMove(dana, { pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 80 })
    await lift()

    expect(dana.classList.contains('is-lifted')).toBe(false)
    fingerOver(column('Closed'))
    fireEvent.pointerUp(dana, { pointerType: 'touch', pointerId: 1, clientX: 300, clientY: 40 })
    expect(api.calls.some((call) => call.path === '/api/v1/leads/1/stage')).toBe(false)
  })

  it('puts the card back when it is let go over no column', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    const dana = cardOf('Dana Okafor')

    fireEvent.pointerDown(dana, { pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 10 })
    await lift()
    fingerOver(document.body)
    fireEvent.pointerUp(dana, { pointerType: 'touch', pointerId: 1, clientX: 5, clientY: 900 })

    expect(dana.classList.contains('is-lifted')).toBe(false)
    expect(dana.style.transform).toBe('')
    expect(api.calls.some((call) => call.path === '/api/v1/leads/1/stage')).toBe(false)
  })
})

function stageRecord(id: number, name: string) {
  return { id, name, position: id, isTerminal: false, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0 }
}

describe('withCardMoved', () => {
  it('moves the card to the top of its new column and fixes both counts', () => {
    const [dana, sam] = leads()
    const columns = [
      { stage: stageRecord(1, 'New'), leads: [dana!, sam!], total: 2 },
      { stage: stageRecord(2, 'Contacted'), leads: [], total: 0 },
    ]

    const moved = withCardMoved(columns, 2, 2)

    expect(moved[0]!.leads.map((lead) => lead.id)).toEqual([1])
    expect(moved[0]!.total).toBe(1)
    expect(moved[1]!.leads.map((lead) => [lead.id, lead.stageName])).toEqual([[2, 'Contacted']])
    expect(moved[1]!.total).toBe(1)
    expect(withCardMoved(columns, 2, 1)).toBe(columns)
  })
})

describe('withStagePlaced', () => {
  it('lands after a column to the right and before one to the left', () => {
    expect(withStagePlaced([1, 2, 3], 1, 3)).toEqual([2, 3, 1])
    expect(withStagePlaced([1, 2, 3], 3, 1)).toEqual([3, 1, 2])
    expect(withStagePlaced([1, 2, 3], 2, 1)).toEqual([2, 1, 3])
    expect(withStagePlaced([1, 2, 3], 2, 2)).toBeUndefined()
    expect(withStagePlaced([1, 2, 3], 4, 1)).toBeUndefined()
  })
})

describe('FunnelBoard', () => {
  it('shows a column per stage with its cards and its non-spam count', async () => {
    installFakeApi({
      leads: [...leads(), makeLead({ id: 3, name: 'Bot Submission', isSpam: true })],
    })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)

    const newStage = await screen.findByRole('region', { name: 'New' })
    expect(within(newStage).getByText('Dana Okafor')).toBeDefined()
    expect(within(newStage).getByText('Sam Reyes')).toBeDefined()
    // Three leads sit in New; the quarantined one is not on the board, so it is
    // not in the number either.
    expect(within(newStage).getByText('2')).toBeDefined()
    expect(within(newStage).queryByText('Bot Submission')).toBeNull()
    expect(within(column('Contacted')).getByText('No leads here.')).toBeDefined()
  })

  it('marks the terminal stage', async () => {
    installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)

    const closed = await screen.findByRole('region', { name: 'Closed' })
    expect(within(closed).getByText('Terminal')).toBeDefined()
    expect(within(column('New')).queryByText('Terminal')).toBeNull()
  })

  it('moves a card to another stage from the card itself', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.change(screen.getByRole('combobox', { name: 'Move Dana Okafor to another stage' }), {
      target: { value: '2' },
    })

    await waitFor(() => expect(within(column('Contacted')).getByText('Dana Okafor')).toBeDefined())
    expect(stageOf(api, 1)).toBe('Contacted')
    expect(api.calls.some((call) => call.path === '/api/v1/leads/1/stage')).toBe(true)
  })

  it('records the move on the lead timeline', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Sam Reyes')

    fireEvent.change(screen.getByRole('combobox', { name: 'Move Sam Reyes to another stage' }), {
      target: { value: '3' },
    })

    await waitFor(() => expect(stageOf(api, 2)).toBe('Closed'))
    const moved = api.leads[1]?.events.at(-1)
    expect(moved?.type).toBe('stage_changed')
    expect(moved?.payload['to']).toEqual({ id: 3, name: 'Closed' })
  })

  it('moves a card dropped on another column', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    const card = (await screen.findByText('Dana Okafor')).closest('li')
    expect(card).not.toBeNull()

    dragStart(card as HTMLElement)
    fireEvent.dragOver(column('Closed'))
    fireEvent.drop(column('Closed'))

    await waitFor(() => expect(within(column('Closed')).getByText('Dana Okafor')).toBeDefined())
    expect(stageOf(api, 1)).toBe('Closed')
  })

  it('ignores a card dropped back on the column it came from', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    const card = (await screen.findByText('Dana Okafor')).closest('li')

    dragStart(card as HTMLElement)
    fireEvent.dragOver(column('New'))
    // The column it came from must not light up as a drop target either — an
    // accent border offering a drop that the drop handler refuses is a lie.
    expect(column('New').className).not.toContain('is-over')

    fireEvent.drop(column('New'))

    // The request would have gone out on the drop, so there is nothing to wait
    // for — either it is in `calls` by now or it was never made.
    expect(api.calls.some((call) => call.path.endsWith('/stage'))).toBe(false)
    expect(stageOf(api, 1)).toBe('New')
  })

  it('adds a stage to the end of the funnel', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.click(screen.getByRole('button', { name: 'New stage' }))
    fireEvent.change(screen.getByPlaceholderText('Stage name'), { target: { value: 'Screening' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add stage' }))

    expect(await screen.findByRole('region', { name: 'Screening' })).toBeDefined()
    expect(api.stages.at(-1)?.name).toBe('Screening')
    // Folded away on success, and the next one starts from an empty name.
    expect(screen.queryByPlaceholderText('Stage name')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New stage' }))
    expect((screen.getByPlaceholderText('Stage name') as HTMLInputElement).value).toBe('')
  })

  it('adds a lead straight into the column it was started from', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.click(screen.getByRole('button', { name: 'Add a lead to Contacted' }))
    const form = screen.getByRole('form', { name: 'New lead in Contacted' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Riley Moss' } })
    fireEvent.change(within(form).getByLabelText('Phone'), { target: { value: '555-0100' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add lead' }))

    await waitFor(() => expect(within(column('Contacted')).getByText('Riley Moss')).toBeDefined())
    const created = api.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/leads')
    expect(created?.body).toEqual({ name: 'Riley Moss', phone: '555-0100', funnelId: 1, stageId: 2 })
    expect(screen.queryByRole('form', { name: 'New lead in Contacted' })).toBeNull()
  })

  it('asks the column form for a way to reach the lead before sending anything', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.click(screen.getByRole('button', { name: 'Add a lead to New' }))
    const form = screen.getByRole('form', { name: 'New lead in New' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Nobody' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add lead' }))

    expect((await within(form).findByRole('alert')).textContent).toContain('email or a phone number')
    expect(api.calls.some((call) => call.method === 'POST' && call.path === '/api/v1/leads')).toBe(false)
  })

  it('reorders the board by dragging a column by its grip', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    dragStart(gripOf('Closed'))
    fireEvent.dragOver(column('New'))
    expect(column('New').className).toContain('is-place-before')
    fireEvent.drop(column('New'))

    await waitFor(() => {
      const labels = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))
      expect(labels).toEqual(['Closed', 'New', 'Contacted', 'Add a stage'])
    })
    const reorder = api.calls.find((call) => call.path === '/api/v1/stages/reorder')
    expect(reorder?.body).toEqual({ stageIds: [3, 1, 2] })
  })

  it('reorders the board by holding a column’s grip with a finger', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    const closed = column('Closed')

    fireEvent.pointerDown(gripOf('Closed'), { pointerType: 'touch', pointerId: 7, clientX: 600, clientY: 20 })
    await lift()
    expect(closed.classList.contains('is-lifted')).toBe(true)

    // Captured on the column at the lift, so the moves and the drop land on it, not the grip.
    fingerOver(column('New'))
    fireEvent.pointerMove(closed, { pointerType: 'touch', pointerId: 7, clientX: 40, clientY: 40 })
    await waitFor(() => expect(column('New').className).toContain('is-place-before'))
    fireEvent.pointerUp(closed, { pointerType: 'touch', pointerId: 7, clientX: 40, clientY: 40 })

    await waitFor(() => {
      const labels = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))
      expect(labels).toEqual(['Closed', 'New', 'Contacted', 'Add a stage'])
    })
    expect(api.calls.find((call) => call.path === '/api/v1/stages/reorder')?.body).toEqual({ stageIds: [3, 1, 2] })
    expect(column('Closed').classList.contains('is-lifted')).toBe(false)
    expect(column('New').className).not.toContain('is-place')
  })

  it('lifts no column for a finger held on a card in it', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    fireEvent.pointerDown(cardOf('Dana Okafor'), { pointerType: 'touch', pointerId: 8, clientX: 10, clientY: 10 })
    await lift()

    expect(column('New').classList.contains('is-lifted')).toBe(false)
    expect(cardOf('Dana Okafor').classList.contains('is-lifted')).toBe(true)
    fingerOver(document.body)
    fireEvent.pointerUp(cardOf('Dana Okafor'), { pointerType: 'touch', pointerId: 8, clientX: 5, clientY: 900 })
    expect(api.calls.some((call) => call.path === '/api/v1/stages/reorder')).toBe(false)
  })

  it('does not treat a dragged card as a column', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')
    dragStart(cardOf('Dana Okafor'))
    fireEvent.dragOver(column('Closed'))
    expect(column('Closed').className).not.toContain('is-place')
    fireEvent.drop(column('Closed'))

    await waitFor(() => expect(stageOf(api, 1)).toBe('Closed'))
    expect(api.calls.some((call) => call.path === '/api/v1/stages/reorder')).toBe(false)
  })

  it('renames a stage, and the leads in it follow', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    openOptions('New')
    fireEvent.click(screen.getByRole('button', { name: 'Rename or change type' }))
    fireEvent.change(screen.getByLabelText('Stage name'), { target: { value: 'Applied' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('region', { name: 'Applied' })).toBeDefined()
    expect(api.stages[0]?.name).toBe('Applied')
    expect(stageOf(api, 1)).toBe('Applied')
  })

  it('marks a stage terminal from the rename form', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    const contacted = column('Contacted')
    openOptions('Contacted')
    fireEvent.click(within(contacted).getByRole('button', { name: 'Rename or change type' }))
    // Scoped: the add-stage form carries a checkbox by the same name.
    fireEvent.click(within(contacted).getByLabelText('Terminal stage'))
    fireEvent.click(within(contacted).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(within(column('Contacted')).getByText('Terminal')).toBeDefined())
    expect(api.stages[1]?.isTerminal).toBe(true)
  })

  describe('a stage that asks for a field on entry (ADR-0024)', () => {
    const reason = {
      id: 7,
      funnelId: 1,
      key: 'close_reason',
      label: 'Close reason',
      type: 'select' as const,
      options: [
        { value: 'no_cdl', label: 'No CDL' },
        { value: 'other_job', label: 'Took another job' },
      ],
      intakeKeys: [], aiExcluded: false,
      position: 0,
      createdAt: '2026-01-01T00:00:00Z',
    }

    it('is chosen in the stage form, from the funnel\'s fields', async () => {
      const api = installFakeApi({ leads: leads(), fields: [reason] })
      render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')

      const closed = column('Closed')
      openOptions('Closed')
      fireEvent.click(within(closed).getByRole('button', { name: 'Rename or change type' }))
      const ask = (await within(closed).findByLabelText('Ask for when a lead moves in')) as HTMLSelectElement
      expect(ask.value).toBe('')
      expect(within(closed).getByText(/On a terminal stage this is the close reason/)).toBeDefined()
      fireEvent.change(ask, { target: { value: '7' } })
      fireEvent.click(within(closed).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(api.stages[2]?.askFieldId).toBe(7))
    })

    it('sets what the lead portal asks for in the stage form', async () => {
      const api = installFakeApi({ leads: leads(), fields: [reason] })
      api.bookingTypes = [
        {
          id: 40,
          funnelId: 1,
          slug: 'lease-signing',
          name: 'Lease signing',
          durationMinutes: 30,
          bufferMinutes: 0,
          minNoticeMinutes: 240,
          horizonDays: 30,
          availability: {},
          location: '',
          hostUserId: null,
          stageId: null,
          caldavSet: false,
          enabled: true,
          url: 'http://localhost:3000/b/lease-signing',
        },
      ]
      render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')

      const closed = column('Closed')
      openOptions('Closed')
      fireEvent.click(within(closed).getByRole('button', { name: 'Rename or change type' }))
      fireEvent.click(await within(closed).findByRole('checkbox', { name: reason.label }))
      fireEvent.click(within(closed).getByRole('button', { name: 'Add a file request' }))
      fireEvent.change(within(closed).getByLabelText('What to send'), { target: { value: 'Signed lease' } })
      fireEvent.click(await within(closed).findByRole('checkbox', { name: 'Lease signing' }))
      fireEvent.click(within(closed).getByRole('button', { name: 'Save' }))

      await waitFor(() =>
        expect(api.stages[2]?.portalRequests).toEqual({
          fields: [reason.key],
          files: [{ id: 'document', label: 'Signed lease', help: null, accept: 'documents' }],
          meetings: [40],
        }),
      )
    })

    it('is asked when a card moves in, and the answer is saved on the lead', async () => {
      const api = installFakeApi({ leads: leads(), fields: [reason] })
      api.stages = api.stages.map((stage) => (stage.isTerminal ? { ...stage, askFieldId: reason.id } : stage))
      render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')

      fireEvent.change(screen.getByRole('combobox', { name: 'Move Dana Okafor to another stage' }), {
        target: { value: '3' },
      })
      const dialog = await screen.findByRole('dialog', { name: 'Moved to Closed' })
      expect(stageOf(api, 1)).toBe('Closed')
      fireEvent.change(within(dialog).getByLabelText('Close reason'), { target: { value: 'no_cdl' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.leads.find((lead) => lead.id === 1)?.fieldValues).toEqual({ close_reason: 'no_cdl' })
      await waitFor(() => expect(within(column('Closed')).getByText('Dana Okafor')).toBeDefined())
    })

    it('offers no choice to someone who cannot edit stages', async () => {
      const api = installFakeApi({ leads: leads(), fields: [reason] })
      render(<FunnelBoard canConfigure={false} onSessionExpired={vi.fn()} />)
      await screen.findByText('Dana Okafor')
      expect(api.calls.some((call) => call.path.endsWith('/fields'))).toBe(false)
    })
  })

  it('reorders the board and persists the whole new order', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    openOptions('Contacted')
    fireEvent.click(screen.getByRole('button', { name: 'Move Contacted earlier' }))

    await waitFor(() => {
      const labels = screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))
      expect(labels).toEqual(['Contacted', 'New', 'Closed', 'Add a stage'])
    })
    const reorder = api.calls.find((call) => call.path === '/api/v1/stages/reorder')
    // The complete funnel, not just the pair that swapped — a partial order
    // leaves two stages claiming the same position.
    expect(reorder?.body).toEqual({ stageIds: [2, 1, 3] })
  })

  it('cannot move the first stage earlier or the last one later', async () => {
    installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    openOptions('New')
    openOptions('Closed')
    expect(screen.getByRole('button', { name: 'Move New earlier' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Move Closed later' }).hasAttribute('disabled')).toBe(true)
  })

  it('deletes an empty stage and refuses a stage holding leads', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    // New holds two leads, so its delete is not offered at all.
    openOptions('New')
    expect(screen.getByRole('button', { name: 'Delete New' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Only an empty stage can be deleted.')).toBeDefined()

    openOptions('Contacted')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Contacted' }))

    await waitForElementToBeRemoved(() => screen.queryByRole('region', { name: 'Contacted' }))
    expect(api.stages.map((stage) => stage.name)).toEqual(['New', 'Closed'])
  })

  it('keeps delete off a stage whose only leads are quarantined', async () => {
    installFakeApi({
      leads: [makeLead({ id: 4, stageId: 2, stageName: 'Contacted', isSpam: true })],
    })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)

    const contacted = await screen.findByRole('region', { name: 'Contacted' })
    // The board shows none of them, so the column counts zero — but the stage
    // is not empty and the server would refuse the delete. A column that looks
    // empty and refuses to go has to say why, in the column itself: a `title`
    // on the disabled button would never be shown.
    expect(within(contacted).getByText('0')).toBeDefined()
    expect(within(contacted).getByText('Holds 1 quarantined lead.')).toBeDefined()
    openOptions('Contacted')
    expect(screen.getByRole('button', { name: 'Delete Contacted' }).hasAttribute('disabled')).toBe(true)
  })

  it('says why the last stage of a funnel cannot be deleted', async () => {
    installFakeApi({
      stages: [{ id: 1, name: 'New', position: 0, isTerminal: false, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0 }],
      leads: [],
    })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)

    const only = await screen.findByRole('region', { name: 'New' })
    expect(within(only).getByText('A funnel keeps its last stage.')).toBeDefined()
    openOptions('New')
    expect(screen.getByRole('button', { name: 'Delete New' }).hasAttribute('disabled')).toBe(true)
  })

  it('explains a rejected stage edit in the funnel’s own words', async () => {
    const api = installFakeApi({ leads: leads() })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)
    await screen.findByText('Dana Okafor')

    // The stage is gone by the time the rename lands — the message has to be
    // about a stage, not about the lead code of the same name.
    api.stages = api.stages.filter((stage) => stage.id !== 2)
    openOptions('Contacted')
    fireEvent.click(screen.getByRole('button', { name: 'Rename or change type' }))
    fireEvent.change(screen.getByLabelText('Stage name'), { target: { value: 'Reached' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'That stage no longer exists. Reload and try again.',
    )
  })

  it('says how many cards a column is not showing', async () => {
    const many = Array.from({ length: 30 }, (_, index) => makeLead({ id: index + 1 }))
    installFakeApi({ leads: many })
    render(<FunnelBoard canConfigure onSessionExpired={vi.fn()} />)

    expect(await screen.findByText('Showing 25 of 30')).toBeDefined()
  })

  it('hands back to the login screen when the session has expired', async () => {
    const onSessionExpired = vi.fn()
    installFakeApi({ leads: leads(), expired: true })
    render(<FunnelBoard canConfigure onSessionExpired={onSessionExpired} />)

    await waitFor(() => expect(onSessionExpired).toHaveBeenCalled())
  })
})
