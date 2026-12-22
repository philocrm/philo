import type { PortalFileRequest } from '@philo/sdk'
import { useEffect, useState } from 'react'
import { fetchBookingTypes, type BookingType, type FieldDefinition, type PortalRequests } from './api.ts'
import { translate } from './i18n/index.ts'

/*
 * What a stage asks a lead for on the portal — ADR-0041, 19.1b: some of the
 * funnel's fields, and named files. The lead sees each only while missing.
 */

const ACCEPTS: PortalFileRequest['accept'][] = ['documents', 'images', 'any']
const MAX_FILES = 10

/** A stable id from the label, unique in the list: it names the request in the timeline. */
function idFor(label: string, taken: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+|_+$/g, '')
      .slice(0, 32) || 'file'
  let id = base
  for (let n = 2; taken.has(id); n += 1) id = `${base}_${n}`
  return id
}

export function PortalRequestsEditor({
  stageId,
  fields,
  value,
  onChange,
}: {
  stageId: number
  fields: FieldDefinition[] | undefined
  value: PortalRequests
  onChange: (next: PortalRequests) => void
}) {
  const chosen = new Set(value.fields)
  const [types, setTypes] = useState<BookingType[]>([])

  useEffect(() => {
    const controller = new AbortController()
    // Meeting types are optional here: without them the section just does not show.
    fetchBookingTypes(controller.signal).then(setTypes, () => setTypes([]))
    return () => controller.abort()
  }, [])

  function toggleMeeting(id: number, on: boolean) {
    const ids = on ? [...value.meetings, id] : value.meetings.filter((candidate) => candidate !== id)
    onChange({ ...value, meetings: ids })
  }

  function toggleField(key: string, on: boolean) {
    const keys = on ? [...value.fields, key] : value.fields.filter((candidate) => candidate !== key)
    onChange({ ...value, fields: keys })
  }

  function editFile(index: number, patch: Partial<PortalFileRequest>) {
    onChange({ ...value, files: value.files.map((file, at) => (at === index ? { ...file, ...patch } : file)) })
  }

  function addFile() {
    const taken = new Set(value.files.map((file) => file.id))
    const label = translate('portal', 'fileDefault')
    onChange({ ...value, files: [...value.files, { id: idFor(label, taken), label, help: null, accept: 'documents' }] })
  }

  return (
    <div className="portal-requests">
      {fields !== undefined && fields.length > 0 && (
        <fieldset className="field">
          <legend className="field-label">{translate('portal', 'askFields')}</legend>
          {fields.map((field) => (
            <label key={field.id} className="choice">
              <input
                type="checkbox"
                checked={chosen.has(field.key)}
                onChange={(event) => toggleField(field.key, event.target.checked)}
              />
              {field.label}
            </label>
          ))}
        </fieldset>
      )}
      {types.length > 0 && (
        <fieldset className="field">
          <legend className="field-label">{translate('portal', 'offerMeetings')}</legend>
          {types.map((type) => (
            <label key={type.id} className="choice">
              <input
                type="checkbox"
                checked={value.meetings.includes(type.id)}
                onChange={(event) => toggleMeeting(type.id, event.target.checked)}
              />
              {type.name}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className="field">
        <legend className="field-label">{translate('portal', 'askFiles')}</legend>
        {value.files.map((file, index) => (
          <div key={file.id} className="portal-file">
            <input
              value={file.label}
              maxLength={200}
              aria-label={translate('portal', 'fileLabel')}
              onChange={(event) => editFile(index, { label: event.target.value })}
            />
            <select
              value={file.accept}
              aria-label={translate('portal', 'fileAccept')}
              onChange={(event) => editFile(index, { accept: event.target.value as PortalFileRequest['accept'] })}
            >
              {ACCEPTS.map((accept) => (
                <option key={accept} value={accept}>
                  {translate(
                    'portal',
                    accept === 'documents' ? 'acceptDocuments' : accept === 'images' ? 'acceptImages' : 'acceptAny',
                  )}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label={translate('portal', 'removeFile', { label: file.label })}
              onClick={() => onChange({ ...value, files: value.files.filter((_, at) => at !== index) })}
            >
              {translate('portal', 'remove')}
            </button>
          </div>
        ))}
        {value.files.length < MAX_FILES && (
          <button type="button" onClick={addFile} aria-describedby={`stage-files-hint-${stageId}`}>
            {translate('portal', 'addFile')}
          </button>
        )}
        <span className="hint" id={`stage-files-hint-${stageId}`}>
          {translate('portal', 'requestsHint')}
        </span>
      </fieldset>
    </div>
  )
}
