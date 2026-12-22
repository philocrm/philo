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
const DAYS: ReadonlyArray<[string, string]> = [
  ['1', 'Monday'],
  ['2', 'Tuesday'],
  ['3', 'Wednesday'],
  ['4', 'Thursday'],
  ['5', 'Friday'],
  ['6', 'Saturday'],
  ['0', 'Sunday'],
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
    if (!globalThis.confirm(`Delete “${type.name}”? Its booking page stops working and its past meetings are removed.`))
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
      title="Booking links"
      description="Meeting types a lead can book from a link. A booking sets the lead's next step to the meeting, can move them to a stage, and emails a calendar invite to the lead and the host. Times are on the business's clock; the page shows them in the visitor's own time zone."
    >
      {types.data === undefined ? (
        <p className="empty">Loading…</p>
      ) : (
        <div className="panel">
          {mine.length === 0 && editing === undefined && <p className="hint">No meeting types yet.</p>}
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
                    {!type.enabled && <span className="hint"> (off)</span>}
                    <div className="hint">
                      {type.durationMinutes} minutes · <a href={type.url}>{type.url}</a>
                    </div>
                  </div>
                  <div className="row-actions">
                    <button type="button" onClick={() => setEditing(type.id)}>
                      Edit {type.name}
                    </button>
                    <button type="button" onClick={() => void handleDelete(type)}>
                      Delete {type.name}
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
                Add a meeting type
              </button>
            </div>
          )}
          <p className="hint">
            In a stage email or follow-up step, {'{{booking_link.<link name>}}'} becomes the lead's own link, which
            books as them without asking for their details.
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
      aria-label={type === undefined ? 'New meeting type' : `Edit ${type.name}`}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <label className="field">
        <span className="field-label">Name</span>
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
        <span className="field-label">Link name</span>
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
          <span className="field-label">Length (minutes)</span>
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
          <span className="field-label">Gap between meetings (minutes)</span>
          <input
            type="number"
            min={0}
            max={240}
            value={draft.bufferMinutes}
            onChange={(event) => change({ bufferMinutes: event.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Earliest booking (hours ahead)</span>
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
          <span className="field-label">Bookable up to (days ahead)</span>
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
        <legend>Weekly hours</legend>
        <p className="hint">Times like 09:00-12:00, 13:00-17:00. Leave a day empty when you don't take meetings.</p>
        {DAYS.map(([day, label]) => (
          <label key={day} className="field booking-hours-day">
            <span className="field-label">{label}</span>
            <input
              value={draft.hours[day] ?? ''}
              placeholder="Closed"
              onChange={(event) => change({ hours: { ...draft.hours, [day]: event.target.value } })}
            />
          </label>
        ))}
      </fieldset>
      <label className="field">
        <span className="field-label">Where (address, phone number or video link)</span>
        <input maxLength={500} value={draft.location} onChange={(event) => change({ location: event.target.value })} />
      </label>
      <label className="field">
        <span className="field-label">Host</span>
        <select value={draft.hostUserId} onChange={(event) => change({ hostUserId: event.target.value })}>
          <option value="">No one</option>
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
        <span className="field-label">Move the lead to</span>
        <select value={draft.stageId} onChange={(event) => change({ stageId: event.target.value })}>
          <option value="">Don't move</option>
          {(stages.data ?? []).map((stage) => (
            <option key={stage.id} value={String(stage.id)}>
              {stage.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">Calendar to check for busy times (optional)</span>
        <input
          type="url"
          maxLength={2000}
          value={draft.calendar}
          placeholder={draft.calendarSet ? 'A calendar is set. Paste a new address to replace it.' : 'https://'}
          onChange={(event) => change({ calendar: event.target.value })}
        />
        <span className="hint">
          A CalDAV calendar address, or a calendar app's private iCal address. Put a username and password in the
          address if it needs them (https://name:password@…). Philo only reads it, and never shows it again.
        </span>
      </label>
      {draft.calendarSet && (
        <label className="check">
          <input
            type="checkbox"
            checked={draft.removeCalendar}
            onChange={(event) => change({ removeCalendar: event.target.checked })}
          />
          <span>Stop checking the calendar</span>
        </label>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(event) => change({ enabled: event.target.checked })}
        />
        <span>Taking bookings</span>
      </label>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {bookingErrorMessage(error)}
        </p>
      )}
      <div className="stage-form-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
      </div>
    </form>
  )
}
