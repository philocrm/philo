import { translate } from './i18n/index.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { bookingErrorMessage, cancelBooking, fetchLeadBookingLinks, fetchLeadBookings, type Booking } from './api.ts'
import { formatDateTime } from './format.ts'
import { useResource } from './useResource.ts'

export interface LeadBookingsPanelProps {
  leadId: number
  /** Changes whenever the lead might have booked or cancelled, to reload. */
  version: string
}

/**
 * The lead's meetings and their own booking links — ADR-0036. Hidden when the
 * business has no meeting types and the lead has never booked.
 */
export function LeadBookingsPanel({ leadId, version }: LeadBookingsPanelProps) {
  const bookings = useResource(useCallback((signal: AbortSignal) => fetchLeadBookings(leadId, signal), [leadId]))
  const links = useResource(useCallback((signal: AbortSignal) => fetchLeadBookingLinks(leadId, signal), [leadId]))
  const { refresh } = bookings
  const first = useRef(version)
  useEffect(() => {
    if (version !== first.current) refresh()
  }, [version, refresh])
  const [busy, setBusy] = useState<number | undefined>(undefined)
  const [error, setError] = useState<unknown>(undefined)
  const [copied, setCopied] = useState<number | undefined>(undefined)

  const meetings = bookings.data ?? []
  const own = links.data ?? []
  if (meetings.length === 0 && own.length === 0) return null

  async function handleCancel(booking: Booking) {
    if (
      !globalThis.confirm(
        translate('bookings', 'cancelConfirm', { type: booking.typeName, when: formatDateTime(booking.startsAt) }),
      )
    )
      return
    setBusy(booking.id)
    setError(undefined)
    try {
      const cancelled = await cancelBooking(booking.id)
      bookings.set(meetings.map((row) => (row.id === cancelled.id ? cancelled : row)))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(undefined)
    }
  }

  async function handleCopy(typeId: number, url: string) {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(typeId)
    } catch {
      setCopied(undefined)
    }
  }

  const now = Date.now()
  return (
    <div className="panel lead-bookings">
      <h2>{translate('bookings', 'title')}</h2>
      {meetings.length > 0 && (
        <ul className="lead-bookings-list">
          {meetings.map((booking) => {
            const upcoming = booking.status === 'booked' && new Date(booking.endsAt).getTime() > now
            return (
              <li key={booking.id}>
                <span>
                  {booking.typeName}, {formatDateTime(booking.startsAt)}
                  {booking.status === 'cancelled' ? ' (cancelled)' : upcoming ? '' : ' (past)'}
                </span>
                {upcoming && (
                  <button type="button" disabled={busy !== undefined} onClick={() => void handleCancel(booking)}>
                    {translate('bookings', 'cancel')}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {bookingErrorMessage(error)}
        </p>
      )}
      {own.length > 0 && (
        <>
          <p className="hint">{translate('bookings', 'ownLinks')}</p>
          <ul className="lead-bookings-links">
            {own.map((link) => (
              <li key={link.typeId}>
                <span>{link.name}</span>
                <button type="button" onClick={() => void handleCopy(link.typeId, link.url)}>
                  {copied === link.typeId
                    ? translate('bookings', 'copied')
                    : translate('bookings', 'copyLink', { name: link.name })}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
