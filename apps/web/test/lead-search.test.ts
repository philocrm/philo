import { describe, expect, it } from 'vitest'
import { removeToken, resolveSearch, suggest, tokenize, type SearchContext } from '../src/leadSearch.ts'
import type { FieldDefinition, FunnelRecord, StageRecord } from '../src/api.ts'

const funnel = (id: number, name: string, forms: string[] = []): FunnelRecord => ({
  id,
  name,
  isDefault: id === 1,
  fromName: '',
  fromAddress: '',
  replyTo: '',
  notifyRecipients: [],
  approval: 'off',
  leadCount: 0,
  spamCount: 0,
  createdAt: '2026-01-01T00:00:00Z',
  forms: forms.map((form, index) => ({ id: id * 10 + index, name: form, formKey: `k${id}${index}`, intakeUrl: '', hasPage: false, pageUrl: null })),
})

const stage = (id: number, name: string): StageRecord => ({ id, name, position: id, isTerminal: false, askFieldId: null, portalLabel: null, portalMessage: null, portalRequests: { fields: [], files: [], meetings: [] }, leadCount: 0 })

const field = (key: string, label: string, type: FieldDefinition['type'] = 'text'): FieldDefinition => ({
  id: 1,
  funnelId: 1,
  key,
  label,
  type,
  options: type === 'select' ? [{ value: 'hazmat', label: 'Hazmat' }, { value: 'tanker', label: 'Tanker' }] : [],
  intakeKeys: [], aiExcluded: false,
  position: 0,
  createdAt: '2026-01-01T00:00:00Z',
})

const NOW = new Date('2026-12-07T12:00:00Z')

const one: SearchContext = {
  isSpam: false,
  funnels: [funnel(1, 'Drivers', ['Website'])],
  selectedFunnelId: 1,
  stages: [stage(1, 'New'), stage(2, 'Phone screen')],
  fields: [field('years', 'Years driving', 'number'), field('endorsement', 'Endorsement', 'select')],
  checklist: [{ id: 1, funnelId: 1, key: 'cdl', question: 'Has a CDL?', position: 0, createdAt: '' }],
  now: NOW,
}

const two: SearchContext = {
  ...one,
  funnels: [funnel(1, 'Drivers', ['Website']), funnel(2, 'Owner operators', ['Website', 'Lease'])],
}

describe('the lead search box — ADR-0022', () => {
  it('splits words, operators and quoted values, and knows where each sits', () => {
    expect(tokenize('dana  stage:"Phone screen" f.years>=2 "re:invoice"')).toEqual([
      { start: 0, end: 4, op: undefined, cmp: undefined, value: 'dana', quoted: false },
      { start: 6, end: 26, op: 'stage', cmp: ':', value: 'Phone screen', quoted: true },
      { start: 27, end: 37, op: 'f.years', cmp: '>=', value: '2', quoted: false },
      { start: 38, end: 50, op: undefined, cmp: undefined, value: 're:invoice', quoted: true },
    ])
    expect(removeToken('dana stage:New  hazmat', { start: 5, end: 14 })).toBe('dana hazmat')
  })

  it('turns operators into the query the API already takes', () => {
    const { query, errors } = resolveSearch(
      'dana hazmat stage:"phone screen" form:website source:Facebook campaign:winter no-contact:2d no-reply:1w in-stage:36h next:overdue checklist:flag check.cdl:pass',
      one,
    )
    expect(errors).toEqual([])
    expect(query).toEqual({
      search: 'dana hazmat',
      stageId: 2,
      formId: 10,
      utmSource: 'Facebook',
      utmCampaign: 'winter',
      noContactOver: 48,
      noReplyOver: 168,
      inStageOver: 36,
      nextStep: 'overdue',
      checklist: 'flag',
      checks: [{ key: 'cdl', result: 'pass' }],
    })
  })

  it('reads typed-field conditions', () => {
    const { query, chips, errors } = resolveSearch(
      'f.years>=2 f.years:<=10 f.endorsement:hazmat,tanker has:f.endorsement no:f.years has:issues',
      one,
    )
    expect(errors).toEqual([])
    expect(query.fields).toEqual([
      { key: 'years', gte: '2' },
      { key: 'years', lte: '10' },
      { key: 'endorsement', in: ['hazmat', 'tanker'] },
      { key: 'endorsement', empty: false },
      { key: 'years', empty: true },
    ])
    expect(query.fieldIssues).toBe(true)
    expect(chips.map((chip) => chip.label)).toContain('Endorsement is hazmat or tanker')
    // Quoted, a comma is part of the value.
    expect(resolveSearch('f.notes:"a, b"', { ...one, fields: [field('notes', 'Notes')] }).query.fields).toEqual([
      { key: 'notes', equals: 'a, b' },
    ])
    // A choice is named by its value or its label, in any case; the server reads it the same way.
    expect(resolveSearch('f.endorsement:HAZMAT', one).query.fields).toEqual([{ key: 'endorsement', equals: 'HAZMAT' }])
    expect(resolveSearch('f.endorsement:Tanker,hazmat', one).query.fields).toEqual([{ key: 'endorsement', in: ['Tanker', 'hazmat'] }])
  })

  it('names a value that does not suit the field’s type instead of sending it', () => {
    const typed: SearchContext = {
      ...one,
      fields: [
        ...one.fields!,
        field('cdl', 'Has a CDL', 'boolean'),
        field('hired', 'Hired on', 'date'),
        field('notes', 'Notes'),
      ],
    }
    const mistakes: [string, string][] = [
      ['f.years:two', 'Years driving is a number field, so it takes a number such as 3 or 2.5.'],
      ['f.years>=two', 'Years driving is a number field, so it takes a number such as 3 or 2.5.'],
      ['f.years:<=1e3', 'Years driving is a number field, so it takes a number such as 3 or 2.5.'],
      ['f.years:1,2', 'Years driving takes one value. To match a comma, put the value in quotes.'],
      ['f.cdl:yes', 'Has a CDL is a yes/no field, so it takes true or false.'],
      ['f.hired:yesterday', 'Hired on is a date field, so it takes a date as YYYY-MM-DD.'],
      ['f.hired>=2026-02-30', 'Hired on is a date field, so it takes a date as YYYY-MM-DD.'],
      ['f.notes:a,b', 'Notes takes one value. To match a comma, put the value in quotes.'],
      ['f.notes>=b', 'Notes is not a number or date field, so it takes no >= or <=.'],
      ['f.endorsement:<=hazmat', 'Endorsement is not a number or date field, so it takes no >= or <=.'],
      ['f.endorsement:doubles', 'Endorsement has no choice named doubles.'],
      ['f.endorsement:hazmat,doubles', 'Endorsement has no choice named doubles.'],
    ]
    for (const [text, error] of mistakes) {
      const result = resolveSearch(text, typed)
      expect(result.errors, text).toEqual([error])
      expect(result.query.fields, text).toBeUndefined()
      expect(result.chips[0]?.error, text).toBe(error)
    }

    // Values that suit their type still go through, booleans lower-cased as the server reads them.
    const { query, errors } = resolveSearch(
      'f.years:-2.5 f.cdl:TRUE f.hired>=2026-02-01 f.hired:<=2026-02-28 f.notes:"a, b"',
      typed,
    )
    expect(errors).toEqual([])
    expect(query.fields).toEqual([
      { key: 'years', equals: '-2.5' },
      { key: 'cdl', equals: 'true' },
      { key: 'hired', gte: '2026-02-01' },
      { key: 'hired', lte: '2026-02-28' },
      { key: 'notes', equals: 'a, b' },
    ])

    // With the funnel's fields unknown, the server is left to judge.
    expect(resolveSearch('f.years:two', { ...one, fields: null }).query.fields).toEqual([
      { key: 'years', equals: 'two' },
    ])
  })

  it('sends dates as days for the server to read on the business clock, and spans back from now', () => {
    // The day itself, never an instant in the reader's zone: the server reads a
    // bare day as that whole day in the business's time zone, so a shared view
    // lists the same leads for everyone, as the API does for an agent.
    const { query } = resolveSearch('after:2026-11-01 before:2026-11-30', one)
    expect(query.createdAfter).toBe('2026-11-01')
    expect(query.createdBefore).toBe('2026-11-30')
    expect(resolveSearch('newer:7d', one).query.createdAfter).toBe('2026-11-30T12:00:00.000Z')
    expect(resolveSearch('older:2w', one).query.createdBefore).toBe('2026-11-23T12:00:00.000Z')
  })

  it('names every mistake, and runs none of a query that has one', () => {
    const mistakes = [
      ['stage:nowhere', /no stage named/],
      ['stag:new', /no stag: filter\. Did you mean stage:/],
      ['no-contact:2', /span like 48h/],
      ['no-contact:400d', /up to a year/],
      ['after:2026-02-30', /YYYY-MM-DD/],
      ['next:soon', /due, overdue, set or none/],
      ['stage:new stage:"phone screen"', /cannot both be used/],
      ['after:2026-01-01 newer:7d', /cannot both be used/],
      ['source:""', /needs a value/],
      ['f.unknown:1', /no field “unknown”/],
      ['check.cdl:yes', /pass, flag or unknown/],
      ['has:attachment', /f\.<key> or issues/],
      ['funnel:nope', /No funnel is named/],
    ] as const
    for (const [text, message] of mistakes) {
      const { errors } = resolveSearch(text, one)
      expect(errors.join(' '), text).toMatch(message)
    }
  })

  it('narrows to one funnel, and needs one for stages and fields', () => {
    expect(resolveSearch('', two).query.funnelId).toBe(1)
    expect(resolveSearch('funnel:all', two).query.funnelId).toBeUndefined()
    expect(resolveSearch('funnel:"owner operators"', two).query.funnelId).toBe(2)
    expect(resolveSearch('funnel:all stage:new', two).errors.join()).toMatch(/needs one funnel/)
    expect(resolveSearch('funnel:all form:website', two).errors.join()).toMatch(/Several funnels/)
    expect(resolveSearch('funnel:all form:lease', two).query.formId).toBe(21)
    // A one-funnel instance never sends a funnel at all.
    expect(resolveSearch('', one).query).toEqual({})
    // An operator still being typed is left out, not a mistake.
    expect(resolveSearch('dana stage:', one)).toMatchObject({ query: { search: 'dana' }, errors: [] })
  })

  it('waits for what it needs rather than calling a name unknown', () => {
    expect(resolveSearch('stage:new', { ...one, stages: undefined }).pending).toBe(true)
    expect(resolveSearch('f.years:2', { ...one, fields: undefined }).pending).toBe(true)
    // Fields that could not load leave the key for the server to judge.
    expect(resolveSearch('f.anything:2', { ...one, fields: null }).errors).toEqual([])
  })

  it('takes only words and dates in spam', () => {
    const spam = { ...one, isSpam: true }
    expect(resolveSearch('bot after:2026-01-01', spam).errors).toEqual([])
    expect(resolveSearch('stage:new', spam).errors.join()).toMatch(/not available in Spam/)
  })

  it('suggests operators, then values, for the token at the caret', () => {
    const ops = suggest('dana sta', 8, one)
    expect(ops?.items.map((item) => item.insert)).toEqual(['stage:'])
    expect(ops?.start).toBe(5)

    const stages = suggest('stage:ph', 8, one)
    expect(stages?.items.map((item) => item.insert)).toEqual(['stage:"Phone screen"'])

    expect(suggest('f.', 2, one)?.items.map((item) => item.insert)).toContain('f.years:')
    expect(suggest('f.endorsement:', 14, one)?.items.map((item) => item.label)).toEqual(['hazmat', 'tanker'])
    expect(suggest('next:', 5, one)?.items).toHaveLength(4)
    // Nothing for a plain word, or a value that is finished.
    expect(suggest('dana', 4, one)).toBeUndefined()
    expect(suggest('stage:"Phone screen"', 20, one)).toBeUndefined()
  })
})
