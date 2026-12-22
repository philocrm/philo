import { translate, type TranslationKey } from './i18n/index.ts'
import { useState, type ChangeEvent } from 'react'
import { apiErrorMessage, importLeadsCsv, type CsvImportResult } from './api.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useSessionGuard } from './useResource.ts'

/** Why a row was refused, in words — DESIGN.md (CSV import and export). */
const ROW_ERRORS: Record<string, TranslationKey<'importSettings'>> = {
  email_or_phone_required: 'rowNeedsContact',
  unknown_stage: 'rowUnknownStage',
  invalid_created_at: 'rowBadDate',
  unknown_field: 'rowUnknownField',
  invalid_field_value: 'rowBadValue',
}

const FILE_ERRORS: Record<string, TranslationKey<'importSettings'>> = {
  invalid_csv: 'fileInvalid',
  empty_csv: 'fileEmpty',
  too_many_rows: 'fileTooMany',
  duplicate_column: 'fileDupColumn',
  payload_too_large: 'fileTooLarge',
}

function rowErrorText(error: CsvImportResult['errors'][number]): string {
  const known = ROW_ERRORS[error.error]
  const reason = known === undefined ? error.error : translate('importSettings', known)
  return error.key === undefined
    ? translate('importSettings', 'row', { row: error.row, reason })
    : translate('importSettings', 'rowKey', { row: error.row, reason, key: error.key })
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
    error === undefined ? undefined : (errorCode !== undefined && FILE_ERRORS[errorCode] !== undefined && translate('importSettings', FILE_ERRORS[errorCode])) || apiErrorMessage(error)
  const clean = check !== undefined && check.errors.length === 0

  return (
    <SettingsSection
      title={translate('importSettings', 'title')}
      description={translate('importSettings', 'intro')}
    >
      <div className="panel">
        <label className="field">
          <span>{translate('importSettings', 'file')}</span>
          <input type="file" accept=".csv,text/csv" disabled={busy} onChange={handleFile} />
        </label>

        {busy && <p className="hint">{check === undefined ? translate('importSettings', 'checking') : translate('importSettings', 'importing')}</p>}
        {errorText !== undefined && (
          <p className="notice notice-error" role="alert">
            {errorText}
          </p>
        )}

        {check !== undefined && (
          <div className="import-check" aria-live="polite">
            {clean ? (
              <p>
                {translate('importSettings', 'ready', { count: check.rows })}
              </p>
            ) : (
              <>
                <p className="notice notice-error" role="alert">
                  {translate('importSettings', 'nothingImported', { count: check.errors.length })}
                </p>
                <ul className="import-errors">
                  {check.errors.slice(0, 50).map((rowError, index) => (
                    <li key={index}>{rowErrorText(rowError)}</li>
                  ))}
                </ul>
                {check.errors.length > 50 && <p className="hint">{translate('importSettings', 'andMore', { count: check.errors.length - 50 })}</p>}
              </>
            )}
            {check.ignoredColumns.length > 0 && (
              <p className="hint">{translate('importSettings', 'ignored', { columns: check.ignoredColumns.join(', ') })}</p>
            )}
            {clean && file !== undefined && (
              <button type="button" className="primary" disabled={busy} onClick={() => void run(file, false)}>
                {translate('importSettings', 'importN', { count: check.rows })}
              </button>
            )}
          </div>
        )}

        {done !== undefined && (
          <p className="notice" role="status">
            {translate('importSettings', 'imported', { count: done.created })}
          </p>
        )}
      </div>
    </SettingsSection>
  )
}
