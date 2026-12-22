# 0036 — Booking links: availability in Philo, a page per meeting type

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Roadmap phase 15. After the first reply, the next thing most leads need is a
time to talk: an interview, a call, a site visit. Today that is a thread of
"does Tuesday work?". Calendly made the booking link the norm, and HubSpot
Meetings, Close and Pipedrive's Scheduler each build one into the CRM so the
meeting lands on the record. Their shared shape: meeting types with a
duration, weekly availability, a minimum notice and a horizon, a public page
showing open slots in the visitor's time zone, a confirmation email with a
calendar invite, and cancel or reschedule links.

Philo is self-contained (open core) and has no owner on a lead (ADR-0012).
Two-way calendar sync with Google or Microsoft is a hosted module (ROADMAP
phase 15); the core must work with no outside calendar at all.

## Options considered

### Whose availability

- **Per person** (Calendly, HubSpot). Con: leads have no owner (ADR-0012),
  so "whose link" has no answer; round-robin needs presence Philo lacks.
- **Per meeting type, for the business.** A type names its hours; it may name
  a person as the host, who gets the invite too. Chosen.

### What blocks a slot

- **Only Philo's own bookings.** Pro: no outside dependency. Con: a host's
  other meetings double-book.
- **Plus an optional CalDAV free/busy URL per type.** Pro: standard, works
  with Nextcloud, Fastmail, iCloud and most self-hosted calendars, read only.
  Chosen, and fetched through the webhook sender's address guard. Google and
  Microsoft sync stays hosted.

### How the booking reaches calendars

- **Invite by email** (an iCalendar `REQUEST` the lead's and host's mail apps
  add), and a `CANCEL` when cancelled. Chosen: no calendar account needed.

### Who may book

- **Only a known lead, from a link carrying their reply token.** Con: no use
  as a website "book a call" button.
- **Anyone; an unknown visitor becomes a lead in the type's funnel**, through
  the same spam checks as a form (ADR-0032). Chosen. A link with the lead's
  token books as that lead without asking again.

## Decision

### Shape

- `booking_types (id, funnel_id, slug, name, duration_minutes,
  buffer_minutes, min_notice_minutes, horizon_days, availability, location,
  host_user_id, stage_id, caldav_url, enabled)`. `slug` is unique per
  business. `availability` is JSON: per weekday (0 Sunday to 6 Saturday) a
  list of `HH:MM-HH:MM` windows in the business's time zone. `stage_id`, when
  set, is a stage of the same funnel the lead moves to on booking.
  `caldav_url` is write-only to the API (it may carry credentials).
- `bookings (id, type_id, lead_id, starts_at, ends_at, status, uid,
  cancel_token, created_at, cancelled_at)`. `status` is `booked` or
  `cancelled`. `uid` is the iCalendar UID. One booked meeting per slot and
  type, enforced in a transaction.

### Booking

- `GET /b/{slug}` serves a page (no JavaScript needed, like ADR-0032) that
  lists open days and slots for the coming horizon in the visitor's time zone
  when the browser says it, else the business's. Slots are the windows cut
  into `duration` steps, less minimum notice, buffers around booked
  meetings, and busy times from CalDAV (cached a minute, ignored on error).
- Posting a slot books it: with `?t=<reply token>` as that lead, else with
  name and email (and optional phone), filing a new lead in the type's
  funnel the way intake does, or matching an existing lead by email.
- On booking, in one transaction: the booking row, the lead's next step set
  to the start time with the type's name as its note (ADR-0017), the move to
  `stage_id` if set (which starts that stage's sequence, ADR-0035), and the
  event `booking_created`. Then, best-effort, a confirmation email to the lead
  (and the host) with an iCalendar `REQUEST`, and a cancel link
  `/b/cancel/{token}`.
- Cancelling sets `cancelled`, writes `booking_cancelled`, clears the next
  step if it still points at the meeting, and sends a `CANCEL`. Rescheduling
  is cancel and book again, from the same link.

### Surfaces

- REST: `/booking-types` (admin to edit, any user to read), `GET
  /leads/{id}/bookings`, `POST /bookings/{id}/cancel`, and a
  `{{booking_link.<slug>}}` placeholder in email and sequence templates that
  gives the lead's own link.
- SDK and MCP: list types, a lead's bookings, cancel, and the lead's link.
- PWA: Settings → Booking with types and weekly hours, and the lead page
  showing upcoming and past meetings with cancel.

## Consequences

- A lead can pick a time without a back-and-forth, and the meeting lands on
  the lead as its next step and, if chosen, a stage move.
- No outside calendar is required; CalDAV read-only covers most self-hosted
  calendars, and Google or Microsoft sync stays a hosted module.
- The page is public like a form, so it gets the same rate limits and spam
  checks.

## Order of work

1. **15.0** This ADR.
2. **15.1** Tables, slot computation, booking page, confirmation with
   iCalendar, cancel, REST, SDK, MCP, template placeholder.
3. **15.2** PWA settings and bookings on the lead.
4. **15.3** CalDAV free/busy.
