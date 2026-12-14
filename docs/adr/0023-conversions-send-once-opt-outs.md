# 0023 — Conversions: send each lead once, an opt-out list, and which identifiers go

- **Status:** Accepted (the event id of a website lead's first Meta event, and `contactFields` for Meta, amended by [0026](0026-meta-website-lead-event.md))
- **Date:** 2026-12-08
- **Amends:** [0015](0015-conversion-tracking-integrations.md) (delivery, `sendContact`, the event id, the skip rules)

## Context

ADR-0015 sends a conversion every time a lead enters a reported stage, with
an event id built from the change (`philo-<lead id>-<change event id>`). A
lead moved out of a reported stage and back in gets a fresh event id, so the
platform cannot deduplicate it and counts the conversion twice. Nothing in
Philo remembers that a lead was already reported (#149).

The only per-lead gate is `consentKey`, an answer the lead's own form gave
once. A person who later asks not to be shared with ad platforms can only be
honored by deleting their lead, and a new submission from the same address is
sent again (#149).

And `sendContact` covers email and phone together. An operator whose policy
is "email only" cannot say so: an empty `phoneCountryCode` only drops numbers
written without a `+` or `00` prefix, so whether a phone hash leaves depends
on how the applicant typed it (#150).

## Decision

### Send each lead once per connection and event

- A `conversion_sends` table records `(connection_id, lead_id, event_name)`,
  primary key on all three, with `sent_at` (null while a send is in flight).
  Both ids cascade on delete, so deleting a lead or a connection drops its
  rows (ADR-0015, Erasure).
- Before a conversion is queued, dispatch claims its row. If the row already
  exists, the conversion is skipped and counted like any other skip. A
  successful send stamps `sent_at`. A send that finally fails, or is dropped
  (lead gone, too old, connection turned off), releases the claim, so a later
  entry can try again. Claims still unsent at boot are released, since the
  in-memory queue they belonged to is gone.
- The event id is stable per connection, lead and event:
  `philo-<lead id>-<first 16 hex digits of sha256("<connection id>:<event name>")>`.
  A retry or a race still deduplicates on the platform's side.
- Two stages mapped to the same event name report it once: the first entry
  wins.
- **No backfill**, as ADR-0015 already said: turning a connection on,
  turning it back on, or adding a stage sends only from the next stage
  change. `lead.updated` never sends.
- There is no "resend" button. Deleting and recreating a connection is the
  deliberate way to start its record over.

### An opt-out list, checked before every send

- An instance-wide `conversion_suppressions` table: `id`, `kind` (`email` or
  `phone`), `hash`, `actor`, `created_at`, unique on `(kind, hash)`. It holds
  **hashes only**: no plaintext address, number or lead id. It has no link
  to `leads`, so an entry outlives the lead it came from, which is its point.
- **Email** is hashed as SHA-256 of the core's normalization (trimmed,
  lowercased) with Google's Gmail rule always applied (no dots, nothing after
  a `+`, for `gmail.com` and `googlemail.com`). Applying the stricter rule for
  every connection only ever matches more, never less, which is the right
  direction for an opt-out.
- **Phone** is hashed as SHA-256 of the E.164 digits, the same form the core
  sends. A number written with `+` or `00` gives one entry. A number written
  without one is hashed once with each distinct `phoneCountryCode` the
  instance's connections use, and is refused with `phone_needs_country_code`
  when there is none and no `countryCode` was given.
- **The check** runs for every connection, before anything else: before
  `consentKey`, before ids are read, and whatever `contactFields` says. A
  lead whose email or phone (normalized with that connection's country code)
  is on the list sends nothing at all, not even a platform id. It is checked
  again just before each send and retry, against the lead as it now stands,
  so an entry added while a conversion waits stops it.
- **Who adds.** Any signed-in user, because an entry only narrows what
  leaves: `POST /conversions/suppressions` with `{ email }`, `{ phone,
  countryCode? }` or `{ leadId }` (the lead's email and phone, one action from
  the lead's page). Admins list (`GET`) and remove (`DELETE
  /conversions/suppressions/{id}`) entries, from Settings > Ad opt-outs. MCP:
  `suppress_conversions`, `list_conversion_suppressions`,
  `delete_conversion_suppression`.
- Not built: a public unsubscribe link. It would be a new unauthenticated
  surface, and an operator who wants one can call the API from their site.

### Which identifiers a connection sends

- `contactFields`, a list of `"email"` and `"phone"`, replaces `sendContact`.
  Only the listed identifiers are normalized and hashed. With `["email"]`
  `normalizePhone` is never called, whatever the prefix. `phoneCountryCode`
  keeps its meaning when phone is listed.
- The migration maps `send_contact = true` to `["email","phone"]` and false
  to `[]`, so existing connections behave as before. The API still accepts
  `sendContact` on create and update, with the same mapping, and answers
  only `contactFields`. A new connection defaults to both.
- An empty list with no platform id left is the existing "nothing to match
  on" skip.

## Consequences

- One lead is one conversion per event per connection, however often it moves.
  A lead that comes back months later as a new submission is a new lead and
  can be reported again, unless it is on the opt-out list.
- Honoring "don't share me with ad platforms" no longer means deleting the
  lead, and survives the lead's deletion.
- The ledger and the list are two small tables. Neither holds plaintext
  contact details; the list's hashes are still personal data in the sense
  ADR-0015 already names, and the docs say so.
- A phone opt-out written without a prefix only covers the country codes the
  instance's connections used when it was added.
