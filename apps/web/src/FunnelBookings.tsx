import { translate, type TranslationKey } from './i18n/index.ts'
import { useCallback, useState, type FormEvent } from 'react'
import {
  bookingErrorMessage,
  createBookingType,
  deleteBookingType,
  fetchBookingTypes,
  fetchPeople,
  fetchStages,
  updateBookingType,
  type BookingType,
  type BookingTypeInput,
  type WeeklyAvailability,
} from './api.ts'
import { SettingsSection } from './SettingsLayout.tsx'
import { useResource, useSessionGuard } from './useResource.ts'

/** Monday first, as a week reads; the server keys days 0 (Sunday) to 6. */
const DAYS: ReadonlyArray<[string, TranslationKey<'bookingSettings'>]> = [
  ['1', 'mon'],
  ['2', 'tue'],
  ['3', 'wed'],
  ['4', 'thu'],
  ['5', 'fri'],
  ['6', 'sat'],
  ['0', 'sun'],
]

/** A meeting type as the form holds it: numbers and hours as typed. */
interface Draft {
  name: string
  slug: string
  durationMinutes: string
  bufferMinutes: string
  minNoticeHours: string
  horizonDays: string
  location: string
  hostUserId: string
  stageId: string
  enabled: boolean
  hours: Record<string, string>
  /** A new calendar URL; empty keeps whatever is stored. */
  calendar: string
  /** Whether a calendar URL is stored, and whether to remove it. */
  calendarSet: boolean
  removeCalendar: boolean
}

const WEEKDAYS: WeeklyAvailability = {
  '1': ['09:00-17:00'],
  '2': ['09:00-17:00'],
  '3': ['09:00-17:00'],
  '4': ['09:00-17:00'],
  '5': ['09:00-17:00'],
}

function hoursOf(availability: WeeklyAvailability): Record<string, string> {
  return Object.fromEntries(DAYS.map(([day]) => [day, (availability[day] ?? []).join(', ')]))
}

function toDraft(type: BookingType | undefined): Draft {
  if (type === undefined) {
    return {
      name: '',
      slug: '',
      durationMinutes: '30',
      bufferMinutes: '0',
      minNoticeHours: '4',
      horizonDays: '30',
      location: '',
      hostUserId: '',
      stageId: '',
      enabled: true,
      hours: hoursOf(WEEKDAYS),
      calendar: '',
      calendarSet: false,
      removeCalendar: false,
    }
  }
  return {
    name: type.name,
    slug: type.slug,
    durationMinutes: String(type.durationMinutes),
    bufferMinutes: String(type.bufferMinutes),
    minNoticeHours: String(type.minNoticeMinutes / 60),
    horizonDays: String(type.horizonDays),
    location: type.location,
    hostUserId: type.hostUserId === null ? '' : String(type.hostUserId),
    stageId: type.stageId === null ? '' : String(type.stageId),
    enabled: type.enabled,
    hours: hoursOf(type.availability),
    calendar: '',
    calendarSet: type.caldavSet,
    removeCalendar: false,
  }
}

function toInput(draft: Draft): BookingTypeInput & { slug: string; name: string; durationMinutes: number } {
  const availability: WeeklyAvailability = {}
  for (const [day] of DAYS) {
    const windows = (draft.hours[day] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
    if (windows.length > 0) availability[day] = windows
  }
  return {
    name: draft.name.trim(),
    slug: draft.slug.trim(),
    durationMinutes: Number(draft.durationMinutes),
    bufferMinutes: Number(draft.bufferMinutes),
    minNoticeMinutes: Math.round(Number(draft.minNoticeHours) * 60),
    horizonDays: Number(draft.horizonDays),
    location: draft.location.trim(),
    hostUserId: draft.hostUserId === '' ? null : Number(draft.hostUserId),
    stageId: draft.stageId === '' ? null : Number(draft.stageId),
    enabled: draft.enabled,
    availability,
    ...(draft.calendar.trim() !== ''
      ? { caldavUrl: draft.calendar.trim() }
      : draft.removeCalendar
        ? { caldavUrl: null }
        : {}),
  }
}

/** A link name from a meeting name: "Intro call" becomes "intro-call". */
function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 40)
}

export interface FunnelBookingsProps {
  funnelId: number
  onSessionExpired: () => void
}

/** Meeting types leads of this funnel can book — ADR-0036. */
export function FunnelBookings({ funnelId, onSessionExpired }: FunnelBookingsProps) {
  const types = useResource(useCallback((signal: AbortSignal) => fetchBookingTypes(signal), []))
  useSessionGuard(types.error, onSessionExpired)
  const [editing, setEditing] = useState<number | 'new' | undefined>(undefined)
  const [error, setError] = useState<unknown>(undefined)
  const mine = (types.data ?? []).filter((type) => type.funnelId === funnelId)

  async function handleDelete(type: BookingType) {
    if (!globalThis.confirm(translate('bookingSettings', 'confirmDelete', { name: type.name })))
      return
    setError(undefined)
    try {
      await deleteBookingType(type.id)
      types.set((types.data ?? []).filter((row) => row.id !== type.id))
    } catch (caught) {
      setError(caught)
    }
  }

  function saved(type: BookingType) {
    const others = (types.data ?? []).filter((row) => row.id !== type.id)
    types.set([...others, type])
    setEditing(undefined)
  }

  return (
    <SettingsSection
      title={translate('bookingSettings', 'title')}
      description={translate('bookingSettings', 'intro')}
    >
      {types.data === undefined ? (
        <p className="empty">{translate('common', 'loading')}</p>
      ) : (
        <div className="panel">
          {mine.length === 0 && editing === undefined && <p className="hint">{translate('bookingSettings', 'none')}</p>}
          <ul className="booking-types">
            {mine.map((type) =>
              editing === type.id ? (
                <li key={type.id}>
                  <BookingTypeForm
                    funnelId={funnelId}
                    type={type}
                    onSaved={saved}
                    onCancel={() => setEditing(undefined)}
                    onSessionExpired={onSessionExpired}
                  />
                </li>
              ) : (
                <li key={type.id} className="booking-type">
                  <div>
                    <strong>{type.name}</strong>
                    {!type.enabled && <span className="hint"> {translate('common', 'off')}</span>}
                    <div className="hint">
                      {translate('bookingSettings', 'minutesShort', { count: type.durationMinutes })} <a href={type.url}>{type.url}</a>
                    </div>
                  </div>
                  <div className="row-actions">
                    <button type="button" onClick={() => setEditing(type.id)}>
                      {translate('bookingSettings', 'editNamed', { name: type.name })}
                    </button>
                    <button type="button" onClick={() => void handleDelete(type)}>
                      {translate('bookingSettings', 'deleteNamed', { name: type.name })}
                    </button>
                  </div>
                </li>
              ),
            )}
          </ul>
          {error !== undefined && (
            <p className="notice notice-error" role="alert">
              {bookingErrorMessage(error)}
            </p>
          )}
          {editing === 'new' ? (
            <BookingTypeForm
              funnelId={funnelId}
              type={undefined}
              onSaved={saved}
              onCancel={() => setEditing(undefined)}
              onSessionExpired={onSessionExpired}
            />
          ) : (
            <div className="stage-form-actions">
              <button type="button" onClick={() => setEditing('new')}>
                {translate('bookingSettings', 'add')}
              </button>
            </div>
          )}
          <p className="hint">
            {translate('bookingSettings', 'linkA')} <code>{'{{booking_link.<link name>}}'}</code>{' '}
            {translate('bookingSettings', 'linkB')}
          </p>
        </div>
      )}
    </SettingsSection>
  )
}

interface BookingTypeFormProps {
  funnelId: number
  type: BookingType | undefined
  onSaved: (type: BookingType) => void
  onCancel: () => void
  onSessionExpired: () => void
}

function BookingTypeForm({ funnelId, type, onSaved, onCancel, onSessionExpired }: BookingTypeFormProps) {
  const stages = useResource(useCallback((signal: AbortSignal) => fetchStages(signal, funnelId), [funnelId]))
  const people = useResource(useCallback((signal: AbortSignal) => fetchPeople(signal), []))
  const [draft, setDraft] = useState<Draft>(() => toDraft(type))
  const [slugTouched, setSlugTouched] = useState(type !== undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  useSessionGuard(stages.error ?? error, onSessionExpired)

  function change(patch: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...patch }))
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      const input = toInput(draft)
      onSaved(
        type === undefined ? await createBookingType({ ...input, funnelId }) : await updateBookingType(type.id, input),
      )
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="booking-type-form"
      aria-label={type === undefined ? translate('bookingSettings', 'newType') : translate('bookingSettings', 'editNamed', { name: type.name })}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'name')}</span>
        <input
          required
          maxLength={100}
          value={draft.name}
          onChange={(event) =>
            change(
              slugTouched
                ? { name: event.target.value }
                : { name: event.target.value, slug: slugOf(event.target.value) },
            )
          }
        />
      </label>
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'slug')}</span>
        <input
          required
          maxLength={40}
          pattern="[a-z0-9][a-z0-9-]*[a-z0-9]"
          value={draft.slug}
          onChange={(event) => {
            setSlugTouched(true)
            change({ slug: event.target.value })
          }}
        />
      </label>
      <div className="booking-type-numbers">
        <label className="field">
          <span className="field-label">{translate('bookingSettings', 'length')}</span>
          <input
            type="number"
            min={5}
            max={480}
            required
            value={draft.durationMinutes}
            onChange={(event) => change({ durationMinutes: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('bookingSettings', 'gap')}</span>
          <input
            type="number"
            min={0}
            max={240}
            value={draft.bufferMinutes}
            onChange={(event) => change({ bufferMinutes: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('bookingSettings', 'notice')}</span>
          <input
            type="number"
            min={0}
            max={720}
            step="any"
            value={draft.minNoticeHours}
            onChange={(event) => change({ minNoticeHours: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">{translate('bookingSettings', 'horizon')}</span>
          <input
            type="number"
            min={1}
            max={365}
            value={draft.horizonDays}
            onChange={(event) => change({ horizonDays: event.target.value })}
          />
        </label>
      </div>
      <fieldset className="booking-hours">
        <legend>{translate('bookingSettings', 'weekly')}</legend>
        <p className="hint">{translate('bookingSettings', 'weeklyHint')}</p>
        {DAYS.map(([day, label]) => (
          <label key={day} className="field booking-hours-day">
            <span className="field-label">{translate('bookingSettings', label)}</span>
            <input
              value={draft.hours[day] ?? ''}
              placeholder={translate('bookingSettings', 'closed')}
              onChange={(event) => change({ hours: { ...draft.hours, [day]: event.target.value } })}
            />
          </label>
        ))}
      </fieldset>
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'where')}</span>
        <input maxLength={500} value={draft.location} onChange={(event) => change({ location: event.target.value })} />
      </label>
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'host')}</span>
        <select value={draft.hostUserId} onChange={(event) => change({ hostUserId: event.target.value })}>
          <option value="">{translate('bookingSettings', 'noOne')}</option>
          {(people.data?.users ?? [])
            .filter((person) => person.status === 'active' || String(person.id) === draft.hostUserId)
            .map((person) => (
              <option key={person.id} value={String(person.id)}>
                {person.name ?? person.email}
              </option>
            ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'moveTo')}</span>
        <select value={draft.stageId} onChange={(event) => change({ stageId: event.target.value })}>
          <option value="">{translate('bookingSettings', 'dontMove')}</option>
          {(stages.data ?? []).map((stage) => (
            <option key={stage.id} value={String(stage.id)}>
              {stage.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">{translate('bookingSettings', 'calendar')}</span>
        <input
          type="url"
          maxLength={2000}
          value={draft.calendar}
          placeholder={draft.calendarSet ? translate('bookingSettings', 'calendarSet') : 'https://'}
          onChange={(event) => change({ calendar: event.target.value })}
        />
        <span className="hint">
          {translate('bookingSettings', 'calendarHint')}
        </span>
      </label>
      {draft.calendarSet && (
        <label className="check">
          <input
            type="checkbox"
            checked={draft.removeCalendar}
            onChange={(event) => change({ removeCalendar: event.target.checked })}
          />
          <span>{translate('bookingSettings', 'stopCalendar')}</span>
        </label>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(event) => change({ enabled: event.target.checked })}
        />
        <span>{translate('bookingSettings', 'taking')}</span>
      </label>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {bookingErrorMessage(error)}
        </p>
      )}
      <div className="stage-form-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          {translate('common', 'cancel')}
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {translate('common', 'save')}
        </button>
      </div>
    </form>
  )
}
