import { useState, type ChangeEvent } from 'react'
import { apiErrorMessage, importLeadsCsv, type CsvImportResult } from './api.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useSessionGuard } from './useResource.ts'

/** Why a row was refused, in words — DESIGN.md (CSV import and export). */
const ROW_ERRORS: Record<string, string> = {
  email_or_phone_required: 'needs an email or a phone number',
  unknown_stage: 'names a stage this funnel does not have',
  invalid_created_at: 'has a created_at that is not a date, or is in the future',
  unknown_field: 'names a field this funnel does not have',
  invalid_field_value: 'has a value its field cannot hold',
}

const FILE_ERRORS: Record<string, string> = {
  invalid_csv: 'The file is not valid CSV: a quoted value is never closed.',
  empty_csv: 'The file has a header row but no leads.',
  too_many_rows: 'The file has more than 2,000 rows. Split it and import each part.',
  duplicate_column: 'Two columns have the same name.',
  payload_too_large: 'The file is larger than 2 MB. Split it and import each part.',
}

function rowErrorText(error: CsvImportResult['errors'][number]): string {
  const reason = ROW_ERRORS[error.error] ?? error.error
  return error.key === undefined ? `Row ${error.row} ${reason}.` : `Row ${error.row} ${reason} (${error.key}).`
}

export interface FunnelImportProps {
  funnelId: number
  onSessionExpired: () => void
}

/**
 * Files a CSV's rows into this funnel. The file is checked first and nothing is
 * filed until the check is clean and the admin confirms, so a wrong file never
 * leaves half its rows behind.
 */
export function FunnelImport({ funnelId, onSessionExpired }: FunnelImportProps) {
  const [file, setFile] = useState<File | undefined>(undefined)
  const [check, setCheck] = useState<CsvImportResult | undefined>(undefined)
  const [done, setDone] = useState<CsvImportResult | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(error, onSessionExpired)

  async function run(chosen: File, dryRun: boolean) {
    setBusy(true)
    setError(undefined)
    try {
      const result = await importLeadsCsv(funnelId, chosen, dryRun)
      if (dryRun) setCheck(result)
      else {
        setDone(result)
        setCheck(undefined)
        setFile(undefined)
      }
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0]
    setFile(chosen)
    setCheck(undefined)
    setDone(undefined)
    if (chosen !== undefined) void run(chosen, true)
  }

  const errorCode = (error as { code?: string } | undefined)?.code
  const errorText =
    error === undefined ? undefined : (errorCode !== undefined && FILE_ERRORS[errorCode]) || apiErrorMessage(error)
  const clean = check !== undefined && check.errors.length === 0

  return (
    <SettingsSection
      title="Import leads"
      description="Add leads from a CSV file. Columns name, email, phone, source, stage and created_at are read by name; field:<key> fills a field; any other column is kept as an intake answer and fills the field that lists it. No emails are sent."
    >
      <div className="panel">
        <label className="field">
          <span>CSV file</span>
          <input type="file" accept=".csv,text/csv" disabled={busy} onChange={handleFile} />
        </label>

        {busy && <p className="hint">{check === undefined ? 'Checking the file…' : 'Importing…'}</p>}
        {errorText !== undefined && (
          <p className="notice notice-error" role="alert">
            {errorText}
          </p>
        )}

        {check !== undefined && (
          <div className="import-check" aria-live="polite">
            {clean ? (
              <p>
                {check.rows} {check.rows === 1 ? 'lead is' : 'leads are'} ready to import.
              </p>
            ) : (
              <>
                <p className="notice notice-error" role="alert">
                  Nothing was imported: {check.errors.length} {check.errors.length === 1 ? 'row needs' : 'rows need'}{' '}
                  fixing first.
                </p>
                <ul className="import-errors">
                  {check.errors.slice(0, 50).map((rowError, index) => (
                    <li key={index}>{rowErrorText(rowError)}</li>
                  ))}
                </ul>
                {check.errors.length > 50 && <p className="hint">And {check.errors.length - 50} more.</p>}
              </>
            )}
            {check.ignoredColumns.length > 0 && (
              <p className="hint">Not imported (Philo sets these itself): {check.ignoredColumns.join(', ')}.</p>
            )}
            {clean && file !== undefined && (
              <button type="button" className="primary" disabled={busy} onClick={() => void run(file, false)}>
                Import {check.rows} {check.rows === 1 ? 'lead' : 'leads'}
              </button>
            )}
          </div>
        )}

        {done !== undefined && (
          <p className="notice" role="status">
            Imported {done.created} {done.created === 1 ? 'lead' : 'leads'}.
          </p>
        )}
      </div>
    </SettingsSection>
  )
}
