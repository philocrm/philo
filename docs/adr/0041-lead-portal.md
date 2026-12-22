# 0041 — Lead portal: one link per lead, status, requests, bookings and messages

- **Status:** Accepted
- **Date:** 2026-12-22
- **Builds on:** [ADR-0032](0032-hosted-forms.md) (form controls),
  [ADR-0036](0036-booking-links.md) (bookings),
  [ADR-0038](0038-live-chat-and-desk.md) (web chat), [ADR-0040](0040-translations.md)

## Context

Roadmap phase 19. After a lead applies, the questions that come back are the
same few: "where am I in the process?", "what else do you need from me?",
"can I move my interview?". Today each one is an email thread. Recruiting
tools (Workable, Fountain, Breezy) give applicants a status page; service
CRMs (HubSpot's customer portal, Zoho's) give customers a place to upload
documents and see open requests. Their common shape: a page the lead reaches
without a password, a plain status the business chose to show, a short list
of what is still missing, and a way to talk to the business.

The guardrail still holds: no compliance-mandated forms, and no PII columns.
The portal asks only for what the operator set up (fields and files), lands
it where intake lands it, and records no consent trail (ADR-0019, D2).

## Options considered

### How a lead gets in

- **Account with a password.** Con: leads apply once and never come back to
  log in; a password reset flow for leads is a second identity system.
- **Email code at each visit.** Con: fails for leads reached only by phone or
  Telegram, and adds a step every time.
- **A magic link per lead, sent through Philo's own messages.** Pro: works on
  every channel Philo sends on (email, Telegram, chat), no account. Con: a
  forwarded link lets someone else in. Chosen, with the page showing nothing
  the lead did not already give or the business did not choose to show, so a
  leaked link exposes little.

### What "status" shows

- **The stage name.** Con: stage names are internal ("Background check
  pending", "Maybe later") and were never written for leads.
- **An optional lead-facing label and message per stage.** Chosen. A stage
  with no label shows a neutral line ("We have your details and will be in
  touch"), so turning the portal on never leaks an internal name.

### What the lead can be asked for

- **Any form, linked from the portal.** Con: answers would file a second
  lead through intake, and duplicates what fields already describe.
- **Per stage, a list of the funnel's fields and of named file requests.**
  Chosen. Shown only while still empty, so the list is "what's missing".
  Answers fill the lead's fields and attachments directly, with the same
  validation the form page uses (ADR-0032).

## Decision

### Links

- New table `portal_links(id, lead_id, token, created_at, expires_at,
  last_used_at, revoked_at)`. The token is 32 random bytes, base64url, under
  a unique index. It is kept as issued, not hashed, because later messages
  must carry the same link (the lead's reply token, ADR-0019, is
  kept the same way). One live link per lead: issuing a new one revokes the
  old.
- A link lives `portal.link_days` (default 30, 1 to 365) after the last
  message that carried it: rendering `{{portal_link}}` moves `expires_at`
  forward, and renders a fresh link if the old one expired or was revoked.
  Visiting does not extend it.
- The merge tag `{{portal_link}}` renders the lead's link in templates,
  sequences and saved replies, reusing the lazy context pattern of
  `{{booking_link}}`. With the portal off, it renders empty.
- `GET /p/{token}` is the portal. Unknown, expired and revoked tokens get one
  "this link no longer works" page, rate limited per caller like the account
  link pages. Every portal response sends `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer` (the token is in the path), `noindex`, and a
  CSP with a nonce.

### The page

Server-rendered HTML in the business's lead language, working without
JavaScript, built from the same pieces as the form and booking pages:

1. **Status.** The current stage's `portal_label` and `portal_message`, or
   the neutral line. Won and lost stages show their own labels the same way.
2. **What we still need.** The current stage's requests that are still
   empty: funnel fields (control by type, as on the form page) and file
   requests (`{ id, label, help, accept }`, at most 5 files each). One form,
   one submit. The page never shows a field's existing value.
3. **Your meetings.** Upcoming bookings with Cancel (the existing cancel
   token) and "Pick another time" (cancel, then the meeting type's booking
   page). Meeting types the stage lists are offered as "Book a time".
4. **Message us.** The web chat widget (ADR-0038), already tied to this lead,
   so no contact question; staff answer from the desk. Shown only when chat
   is on.

### Answers

- `POST /p/{token}` takes `multipart/form-data`. Answers are validated per
  field type; files go through the attachment path with its quotas. Only
  requests of the current stage are accepted; anything else is dropped.
- Accepted answers write the fields and attachments, an event
  `portal_answered` (keys only, never values, in its payload), publish
  `lead.updated`, and alert staff the way a new chat does. Rules that watch
  fields see the change as they would any other edit.

### Settings and staff surfaces

- `portal.enabled` (default off) and `portal.link_days` in Settings, "Lead
  portal".
- Stages gain `portal_label`, `portal_message`, `portal_requests` (JSON:
  field keys, file requests, meeting type ids), edited in funnel settings
  under each stage.
- Lead page: "Portal link" with copy and revoke. API: `POST
  /leads/{id}/portal-link` (issue, returns the URL), `DELETE` (revoke), and
  the link state on the lead. SDK and MCP get the same.

## Consequences

- Leads can answer for themselves, which removes the most common follow-up
  emails, on every channel Philo already sends on.
- A forwarded link lets someone else see the status line and send answers.
  The page shows no stored values, and staff can revoke a link at any time.
- Answers arrive outside intake, so they are not deduplicated: they belong
  to a lead that already exists.
- No portal for leads without a channel Philo can send on, unless staff copy
  the link by hand.

## Order of work

- **19.1a** Links, `{{portal_link}}`, settings, the status page, API and lead
  page link.
- **19.1b** Requests: stage settings, the "still needed" form, answers.
- **19.1c** Meetings and messages on the portal.
