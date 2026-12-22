import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ChecklistItem, FieldDefinition, StageRule } from '../src/api.ts'
import { actorLabel } from '../src/format.ts'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { ruleSentence } from '../src/FunnelRules.tsx'
import { installFakeApi, makeLead } from './support/fake-api.ts'

const HOUR = 3_600_000

function ago(hours: number): string {
  return new Date(Date.now() - hours * HOUR).toISOString()
}

function stageRule(overrides: Partial<StageRule> = {}): StageRule {
  return {
    id: 1,
    funnelId: 1,
    fromStageId: 1,
    toStageId: 2,
    condition: 'no_contact',
    hours: 48,
    visitPath: null,
    answers: [],
    enabled: false,
    createdAt: '2026-07-01T12:00:00.000Z',
    actor: 'user:1',
    ...overrides,
  }
}

describe('funnel rules settings', () => {
  it('adds a rule off, previews who would move, and turns it on against that count', async () => {
    const api = installFakeApi({
      leads: [
        makeLead({ id: 5, name: 'Dana Okafor', stageId: 1, stageEnteredAt: ago(60), lastContactAt: null }),
        makeLead({ id: 6, name: 'Sam Lee', stageId: 1, stageEnteredAt: ago(2), lastContactAt: null }),
      ],
    })
    render(<FunnelSettings section="rules" onSessionExpired={vi.fn()} />)
    expect(await screen.findByText('This funnel has no rules yet.')).toBeDefined()

    const form = screen.getByRole('form', { name: 'Add a rule' })
    fireEvent.click(within(form).getByRole('button', { name: 'Add rule' }))
    expect(await screen.findByText('Rule added. It is off until you turn it on.')).toBeDefined()
    expect(api.rules).toMatchObject([{ fromStageId: 1, toStageId: 2, condition: 'no_contact', hours: 48, enabled: false }])
    expect(await screen.findByText('After 48 hours with no contact in New, move to Contacted.')).toBeDefined()

    const preview = await screen.findByRole('region', { name: 'Rule preview' })
    expect(within(preview).getByText('1 lead would move as soon as you turn this on:')).toBeDefined()
    expect(within(preview).getByText(/Dana Okafor/)).toBeDefined()
    expect(within(preview).queryByText(/Sam Lee/)).toBeNull()

    fireEvent.click(within(preview).getByRole('button', { name: 'Turn on and move 1' }))
    expect(await screen.findByText('Rule turned on. It checks every minute.')).toBeDefined()
    expect(api.rules[0]!.enabled).toBe(true)

    fireEvent.click(await screen.findByRole('button', { name: /^Turn off:/ }))
    expect(await screen.findByText('Rule turned off.')).toBeDefined()
    expect(api.rules[0]!.enabled).toBe(false)
  })

  it('refuses to turn on when more leads would move than the preview showed, and refreshes it', async () => {
    const api = installFakeApi({
      rules: [stageRule()],
      leads: [makeLead({ id: 5, name: 'Dana Okafor', stageId: 1, stageEnteredAt: ago(60), lastContactAt: null })],
    })
    render(<FunnelSettings section="rules" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Preview:/ }))
    const preview = await screen.findByRole('region', { name: 'Rule preview' })
    expect(within(preview).getByText('1 lead would move as soon as you turn this on:')).toBeDefined()

    api.leads.push(makeLead({ id: 7, name: 'Ari Moss', stageId: 1, stageEnteredAt: ago(70), lastContactAt: null }))
    fireEvent.click(within(preview).getByRole('button', { name: 'Turn on and move 1' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'More leads would move now than the preview showed. Check the new preview before turning it on.',
    )
    await waitFor(() => expect(screen.getByText('2 leads would move as soon as you turn this on:')).toBeDefined())
    expect(api.rules[0]!.enabled).toBe(false)
  })

  it('deletes a rule', async () => {
    const api = installFakeApi({ rules: [stageRule({ enabled: true })] })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<FunnelSettings section="rules" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Delete:/ }))
    expect(await screen.findByText('Rule deleted.')).toBeDefined()
    expect(api.rules).toEqual([])
  })

  it('names a rule on the timeline as an automatic rule', () => {
    expect(actorLabel('rule:3', 1)).toBe('Automatic rule')
  })
})

describe('rule sentences', () => {
  const stages = [
    { id: 1, name: 'New' },
    { id: 2, name: 'Declined' },
  ] as unknown as Parameters<typeof ruleSentence>[1]
  const fields = [
    field({ key: 'years', label: 'Years of experience', type: 'number' }),
    field({ key: 'licence', label: 'Licence', type: 'select', options: [{ value: 'a', label: 'Class A' }, { value: 'b', label: 'Class B' }] }),
    field({ key: 'truck', label: 'Owns a truck', type: 'boolean' }),
  ]
  const items = [item({ key: 'refs', question: 'References checked?' })]

  it('spells out answer conditions, with or without a wait — ADR-0016', () => {
    const years = { field: 'years', op: 'lt' as const, value: 2 }
    expect(ruleSentence(stageRule({ condition: null, hours: null, answers: [years] }), stages, fields, items)).toBe(
      'In New, when Years of experience is under 2, move to Declined.',
    )
    expect(
      ruleSentence(
        stageRule({ condition: 'time_in_stage', hours: 24, answers: [{ checklist: 'flag' }, { check: 'refs', result: 'unknown' }] }),
        stages,
        fields,
        items,
      ),
    ).toBe('After 24 hours in the stage in New, if the checklist is flagged and “References checked?” is not answered, move to Declined.')
    expect(
      ruleSentence(
        stageRule({
          condition: null,
          hours: null,
          answers: [
            { field: 'licence', op: 'in', value: ['a', 'b'] },
            { field: 'truck', op: 'eq', value: false },
            { field: 'years', op: 'empty' },
          ],
        }),
        stages,
        fields,
        items,
      ),
    ).toBe('In New, when Licence is any of Class A or Class B, Owns a truck is no and Years of experience has no answer, move to Declined.')
    expect(ruleSentence(stageRule(), stages)).toBe('After 48 hours with no contact in New, move to Declined.')
  })
})

describe('the answer condition editor', () => {
  it('adds a no-wait rule on a field and the checklist — ADR-0016', async () => {
    const api = installFakeApi({
      fields: [field({ key: 'years', label: 'Years of experience', type: 'number' })],
      checklistItems: [item({ key: 'refs', question: 'References checked?' })],
    })
    render(<FunnelSettings section="rules" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Add a rule' })
    await within(form).findByRole('option', { name: 'No wait: act on the conditions below' })
    fireEvent.change(within(form).getByLabelText('Wait'), { target: { value: 'none' } })
    expect(within(form).queryByLabelText('Hours')).toBeNull()
    expect(within(form).getByText('With no wait, add at least one condition or a page to view.')).toBeDefined()
    expect((within(form).getByRole('button', { name: 'Add rule' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(within(form).getByRole('button', { name: 'Add a condition' }))
    const first = within(form).getByRole('group', { name: 'Condition 1' })
    fireEvent.change(within(first).getByLabelText('Test'), { target: { value: 'lt' } })
    expect(within(form).getByText('Finish each condition, or remove it.')).toBeDefined()
    fireEvent.change(within(first).getByLabelText('Value'), { target: { value: '2' } })

    fireEvent.click(within(form).getByRole('button', { name: 'Add a condition' }))
    const second = within(form).getByRole('group', { name: 'Condition 2' })
    fireEvent.change(within(second).getByLabelText('Condition 2'), { target: { value: 'check:refs' } })
    fireEvent.change(within(second).getByLabelText('Is'), { target: { value: 'flag' } })

    fireEvent.click(within(form).getByRole('button', { name: 'Add rule' }))
    expect(await screen.findByText('Rule added. It is off until you turn it on.')).toBeDefined()
    expect(api.rules).toMatchObject([
      {
        condition: null,
        hours: null,
        answers: [
          { field: 'years', op: 'lt', value: 2 },
          { check: 'refs', result: 'flag' },
        ],
        enabled: false,
      },
    ])
    expect(await screen.findByText('In New, when Years of experience is under 2 and “References checked?” is flagged, move to Contacted.')).toBeDefined()
  })

  it('offers no answer conditions in a funnel with no fields or checklist, but still a visit', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="rules" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Add a rule' })
    expect(within(form).queryByRole('button', { name: 'Add a condition' })).toBeNull()
    fireEvent.change(within(form).getByLabelText('Wait'), { target: { value: 'none' } })
    const page = within(form).getByLabelText(/^Only once the lead views a page/)
    fireEvent.change(page, { target: { value: 'pricing' } })
    expect(within(form).getByText('A page starts with / and has no ? or # in it.')).toBeDefined()
    fireEvent.change(page, { target: { value: '/pricing' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(api.rules.at(-1)).toMatchObject({ condition: null, visitPath: '/pricing' }))
  })
})

function field(overrides: Partial<FieldDefinition> & Pick<FieldDefinition, 'key' | 'label' | 'type'>): FieldDefinition {
  return { id: 1, funnelId: 1, options: [], intakeKeys: [], aiExcluded: false, position: 0, createdAt: '2026-07-01T12:00:00.000Z', ...overrides }
}

function item(overrides: Partial<ChecklistItem> & Pick<ChecklistItem, 'key' | 'question'>): ChecklistItem {
  return { id: 1, funnelId: 1, position: 0, createdAt: '2026-07-01T12:00:00.000Z', ...overrides }
}

describe('a rule on website visits', () => {
  it('describes a visit condition in words', () => {
    const stages = [
      { id: 1, name: 'New' },
      { id: 2, name: 'Hot' },
    ] as never
    expect(
      ruleSentence({ fromStageId: 1, toStageId: 2, condition: null, hours: null, answers: [], visitPath: '/pricing' }, stages),
    ).toBe('In New, when the lead views a page under /pricing, move to Hot.')
    expect(
      ruleSentence({ fromStageId: 1, toStageId: 2, condition: 'time_in_stage', hours: 24, visitPath: '/' }, stages),
    ).toBe('After 24 hours in the stage in New, if the lead visits your website, move to Hot.')
  })
})
