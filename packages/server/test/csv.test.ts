import { asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { parseCsv, unguardCell, writeCsv } from '../src/csv/csv.ts'
import { MAX_IMPORT_ROWS } from '../src/csv/import.ts'
import { funnelFields, leadEvents, leads, pipelines } from '../src/db/schema.ts'
import {
  cleanupTestApps,
  createPerson,
  createTestApp,
  jsonPost,
  operatorAuth,
  setupAdmin,
  type TestApp,
} from './support/app.ts'

// CSV import and export — DESIGN.md (CSV import and export).

afterEach(async () => {
  await cleanupTestApps()
})

describe('csv format', () => {
  it('reads quotes, doubled quotes, line breaks in a cell and CRLF', () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, y","say ""hi"""\n"two\nlines",\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['two\nlines', ''],
    ])
    expect(parseCsv('a,"open')).toBe('unterminated_quote')
  })

  it('writes what it reads, and guards formula cells but not phone numbers', () => {
    const rows = [
      ['name', 'note'],
      ['Dana, Jr.', '=HYPERLINK("x")'],
      ['+1 (555) 010-0100', '-12.5'],
      ['@cmd', '+SUM(A1)'],
    ]
    const text = writeCsv(rows)
    expect(text).toContain(`"'=HYPERLINK(""x"")"`)
    expect(text).toContain('+1 (555) 010-0100')
    expect(text).toContain("'@cmd")
    const back = parseCsv(text)
    expect(back === 'unterminated_quote' ? [] : back.map((row) => row.map(unguardCell))).toEqual(rows)
  })
})

async function setup() {
  const testApp = await createTestApp()
  const authorization = await setupAdmin(testApp)
  const [funnel] = await testApp.db.select({ id: pipelines.id }).from(pipelines).orderBy(asc(pipelines.id)).limit(1)
  return { testApp, authorization, funnelId: funnel!.id }
}

function importCsv(testApp: TestApp, authorization: string, funnelId: number, csv: string, dryRun = false) {
  return testApp.app.request(`/api/v1/funnels/${funnelId}/import${dryRun ? '?dryRun=true' : ''}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'text/csv' },
    body: csv,
  })
}

interface ImportAnswer {
  import: { dryRun: boolean; rows: number; created: number; errors: { row: number; error: string; key?: string }[] }
}

describe('CSV import', () => {
  it('files each row as a lead, with stage, date, typed fields and intake keys', async () => {
    const { testApp, authorization, funnelId } = await setup()
    await testApp.db.insert(funnelFields).values([
      {
        pipelineId: funnelId,
        key: 'years',
        label: 'Years',
        type: 'number',
        position: 0,
        intakeKeys: '["years_driving"]',
      },
      {
        pipelineId: funnelId,
        key: 'cdl',
        label: 'CDL',
        type: 'select',
        options: JSON.stringify([{ value: 'a', label: 'Class A' }]),
        position: 1,
      },
    ])
    const csv = [
      'Name,Email,Phone,Stage,created_at,years_driving,field:cdl,favorite',
      'Dana Reed,DANA@example.com,,contacted,2026-03-02,6,Class A,trucks',
      'Sam Cole,,555-0100,,2026-04-01T15:30:00Z,,,',
    ].join('\n')

    const res = await importCsv(testApp, authorization, funnelId, csv)
    expect(res.status).toBe(201)
    const { import: result } = (await res.json()) as ImportAnswer
    expect(result).toMatchObject({ dryRun: false, rows: 2, created: 2, errors: [] })

    const rows = await testApp.db.select().from(leads).orderBy(asc(leads.id))
    expect(rows.map((row) => [row.name, row.email, row.phone])).toEqual([
      ['Dana Reed', 'dana@example.com', null],
      ['Sam Cole', null, '555-0100'],
    ])
    expect(rows[0]!.createdAt.toISOString()).toBe('2026-03-02T00:00:00.000Z')
    expect(rows[1]!.createdAt.toISOString()).toBe('2026-04-01T15:30:00.000Z')
    expect(JSON.parse(rows[0]!.fieldValues)).toEqual({ years: 6, cdl: 'a' })
    expect(JSON.parse(rows[0]!.fields)).toEqual({ years_driving: '6', favorite: 'trucks' })
    expect(rows[0]!.source).toBe('CSV import')
    const [created] = await testApp.db.select().from(leadEvents).where(eq(leadEvents.leadId, rows[0]!.id))
    expect(JSON.parse(created!.payload)).toEqual({ via: 'import' })
    expect(created!.createdAt.toISOString()).toBe('2026-03-02T00:00:00.000Z')
  })

  it('checks every row and files nothing when any row is wrong', async () => {
    const { testApp, authorization, funnelId } = await setup()
    const csv = [
      'name,email,phone,stage,created_at,field:nope',
      'Ok,ok@example.com,,,,',
      'No contact,,,,,',
      'Bad stage,b@example.com,,Nowhere,,',
      'Future,f@example.com,,,2999-01-01,',
      'Unknown field,u@example.com,,,,x',
    ].join('\n')
    const res = await importCsv(testApp, authorization, funnelId, csv)
    expect(res.status).toBe(422)
    const { import: result } = (await res.json()) as ImportAnswer
    expect(result.created).toBe(0)
    expect(result.errors).toEqual([
      { row: 3, error: 'email_or_phone_required' },
      { row: 4, error: 'unknown_stage', key: 'Nowhere' },
      { row: 5, error: 'invalid_created_at' },
      { row: 6, error: 'unknown_field', key: 'nope' },
    ])
    expect(await testApp.db.select().from(leads)).toHaveLength(0)
  })

  it('files nothing when a value is too long, and names rows as a spreadsheet does past blank ones', async () => {
    const { testApp, authorization, funnelId } = await setup()
    const csv = ['name,email', 'Ok,ok@example.com', '', `Long,${'x'.repeat(400)}@example.com`].join('\n')
    const res = await importCsv(testApp, authorization, funnelId, csv)
    const { import: result } = (await res.json()) as ImportAnswer
    expect(result).toMatchObject({ created: 0, errors: [{ row: 4, error: 'invalid_contact' }] })
    expect(await testApp.db.select().from(leads)).toHaveLength(0)
  })

  it('files nothing on a dry run', async () => {
    const { testApp, authorization, funnelId } = await setup()
    const res = await importCsv(testApp, authorization, funnelId, 'email\na@example.com\nb@example.com\n', true)
    expect(res.status).toBe(200)
    const { import: result } = (await res.json()) as ImportAnswer
    expect(result).toMatchObject({ dryRun: true, rows: 2, created: 0, errors: [] })
    expect(await testApp.db.select().from(leads)).toHaveLength(0)
  })

  it('refuses a broken, empty, oversized or duplicate-column file, and a non-CSV body', async () => {
    const { testApp, authorization, funnelId } = await setup()
    const cases: [string, number, string][] = [
      ['email\n"open', 400, 'invalid_csv'],
      ['\n\n', 400, 'empty_csv'],
      ['email,Email\na@example.com,b@example.com', 400, 'duplicate_column'],
      [`email\n${'a@example.com\n'.repeat(MAX_IMPORT_ROWS + 1)}`, 400, 'too_many_rows'],
    ]
    for (const [csv, status, error] of cases) {
      const res = await importCsv(testApp, authorization, funnelId, csv)
      expect(res.status, error).toBe(status)
      expect(await res.json(), error).toEqual({ error })
    }
    const json = await testApp.app.request(
      `/api/v1/funnels/${funnelId}/import`,
      jsonPost({ email: 'a' }, { authorization }),
    )
    expect(json.status).toBe(415)
    expect((await importCsv(testApp, authorization, 999_999, 'email\na@example.com')).status).toBe(404)
  })

  it('is for admins only', async () => {
    const { testApp, funnelId } = await setup()
    const user = await operatorAuth(testApp, await createPerson(testApp))
    const res = await importCsv(testApp, user, funnelId, 'email\na@example.com')
    expect(res.status).toBe(403)
  })
})

describe('CSV export', () => {
  it('exports what the list query matches, and imports back', async () => {
    const { testApp, authorization, funnelId } = await setup()
    await testApp.db
      .insert(funnelFields)
      .values({ pipelineId: funnelId, key: 'years', label: 'Years', type: 'number', position: 0 })
    const filed = await importCsv(
      testApp,
      authorization,
      funnelId,
      'name,email,phone,field:years\n"Reed, Dana",dana@example.com,+1 555 0100,6\n=cmd,eve@example.com,,\n',
    )
    expect(filed.status).toBe(201)

    const user = await operatorAuth(testApp, await createPerson(testApp))
    const res = await testApp.app.request(`/api/v1/leads/export?funnel=${funnelId}&sort=created&order=asc`, {
      headers: { authorization: user },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="leads-\d{4}-\d{2}-\d{2}\.csv"$/)
    const text = await res.text()
    const rows = parseCsv(text)
    if (rows === 'unterminated_quote') throw new Error('bad csv')
    const [header, ...body] = rows
    expect(header!.slice(0, 7)).toEqual(['id', 'created_at', 'funnel', 'stage', 'name', 'email', 'phone'])
    expect(header).toContain('field:years')
    const at = (row: string[], column: string) => row[header!.indexOf(column)]
    expect(body.map((row) => at(row, 'name'))).toEqual(['Reed, Dana', "'=cmd"])
    expect(at(body[0]!, 'phone')).toBe('+1 555 0100')
    expect(at(body[0]!, 'field:years')).toBe('6')

    // The file goes back in as it came out.
    await testApp.db.delete(leads)
    const again = await importCsv(testApp, authorization, funnelId, text)
    expect(again.status).toBe(201)
    const back = await testApp.db.select().from(leads).orderBy(asc(leads.id))
    expect(back.map((row) => row.name)).toEqual(['Reed, Dana', '=cmd'])
    expect(JSON.parse(back[0]!.fieldValues)).toEqual({ years: 6 })
  })

  it('takes the list filters, and refuses a bad one', async () => {
    const { testApp, authorization, funnelId } = await setup()
    await importCsv(testApp, authorization, funnelId, 'email\na@example.com\nb@example.com\n')
    const res = await testApp.app.request(`/api/v1/leads/export?search=b%40example.com`, { headers: { authorization } })
    const rows = parseCsv(await res.text())
    expect(rows === 'unterminated_quote' ? 0 : rows.length).toBe(2)
    const bad = await testApp.app.request('/api/v1/leads/export?stage=x', { headers: { authorization } })
    expect(bad.status).toBe(400)
  })
})
