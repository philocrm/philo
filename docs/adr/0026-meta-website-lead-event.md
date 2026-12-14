# 0026 — Meta: a website lead's first event as the pixel's `Lead`, and no phone hash

- **Status:** Accepted
- **Date:** 2026-12-14
- **Amends:** [0015](0015-conversion-tracking-integrations.md) (what is never
  sent, Meta's wire format), [0023](0023-conversions-send-once-opt-outs.md)
  (the event id, `contactFields` for Meta)

## Context

An operator whose website runs Meta's pixel already reports each form submit
from the browser, as Meta's standard `Lead` event. Philo reports the same
lead again, from the server, when it enters the funnel's first stage. The two
never meet: Philo's first event has its own name (an operator-chosen name such
as `CRMLead`) and its own event id, and goes as a CRM event
(`action_source: "system_generated"`). Meta counts the submit twice and
cannot tie the browser and the server reports together.

Meta deduplicates a browser and a server event that share `event_name` and
`event_id`. For a server event to stand in for a website action it must say
so (`action_source: "website"`), and Meta then requires the page it happened
on (`event_source_url`) and the browser's user agent (`client_user_agent`),
and recommends the caller's IP address. ADR-0015 put IP addresses and user
agents on the never-sent list and said intake would not start collecting
them.

Separately, the operator's privacy decision for Meta is hashed email only:
no phone. ADR-0023's `contactFields` can say that per connection, but the
default lists phone, so a new connection or a later settings change would
quietly bring it back.

## Options considered

### Option A — Keep the CRM event; the site stops firing the pixel `Lead`

- Pro: nothing new is collected.
- Con: loses the browser's own matching signals and the ad platform's
  standard event; the site's tag setup is not Philo's to dictate.

### Option B — Send the first event as a website `Lead`, from what intake saw

Intake keeps, for a lead the funnel will report this way, the event id the
form sends, the page, the user agent and the caller's address, until the
lead's first event is worked out.

- Pro: one submit is one `Lead` in Meta, matched on both sides.
- Con: Philo now handles an IP address and a user agent, which are personal
  data, and sends them to Meta. Bounded below.

## Decision

**Option B**, for Meta, bounded as follows.

### The first event

- Meta's adapter names its website event: `Lead`. When a lead enters its
  first stage (`lead.created`) and the connection reports that stage as
  `Lead`, the event goes as a **website event**: `action_source: "website"`,
  `event_source_url`, `user_data.client_user_agent`, and
  `user_data.client_ip_address` when known. It carries no `custom_data`; the
  CRM marker (`event_source: "crm"`, `lead_event_source: "Philo"`) is for
  CRM events.
- **`CRMLead` is retired.** The adapter reads a stored `CRMLead` as `Lead`, so
  existing connections send `Lead` without a data migration, the API answers
  `Lead`, and the next save writes `Lead`. A lead moved back into its first
  stage later is already recorded as sent under `Lead` (ADR-0023), so
  `CRMLead` is never sent.
- **Event id.** The form may post `event_id`, the pixel's `eventID` for the
  same submit. A non-empty string of at most 100 characters with no control
  characters is kept as sent; anything else is treated as missing. With one,
  the first event uses it, so Meta deduplicates it against the pixel. Without
  one it is ADR-0023's stable id, as before.
- **Fallback.** Without a user agent or a page (a lead added through the API,
  a submission from something other than a browser), the event still goes as
  `Lead`, with the stored event id if there is one, but as a CRM event
  (`system_generated`, CRM `custom_data`). A website event with a required
  field missing would be refused or misattributed.
- **Stage events are unchanged**: CRM events, CRM `custom_data`, the stable
  event id. No mapping is added for any other stage.
- Who is reported is unchanged. The connection's consent key (for website
  leads, the form's own answer), the opt-out list, the send-once ledger and
  every skip rule apply first. Leads from Meta's own lead forms stay outside
  this: no Meta `lead_id` is mapped for them.

### What intake keeps, and for how long

- Only for a non-spam submission to a form whose funnel has an enabled
  connection reporting the first stage under its platform's website event.
  Nothing is kept for any other lead.
- In `conversion_website_contexts`, one row per lead, cascading on delete:
  - `event_id`, as above;
  - `event_source_url`: the form's optional `page_url`, else the `Referer`
    header, else the `Origin` header, else the form's first allowed origin
    that is a URL; reduced to scheme, host and path (no credentials, query or
    fragment) and capped at 2,048 characters;
  - `client_user_agent`: the request's `User-Agent`, trimmed, capped at
    1,000 characters, none with control characters;
  - `client_ip_address`: the caller's address by the same rule intake's rate
    limit uses (`PHILO_TRUSTED_PROXY`), whole, and only if it is public. A
    private address (the proxy itself) is not kept.
- **Deleted when read.** Dispatch takes the row when it works out the lead's
  first event, whether or not anything is sent. It is not in the lead's API
  answer, the change feed, webhooks, search or the timeline, and is never
  logged. Deleting the lead deletes it.
- `event_id` and `page_url` are tracking keys, not answers. Like the
  honeypot, intake takes them out of the submission before anything is
  stored, whatever their value and whether or not the context is kept (no
  connection, a first stage not reported as `Lead`, spam). So they never
  reach `fields`, typed field values or issues, search, webhooks, exports or
  the API. For the same reason they are not part of the intake dedupe key: a
  fresh event id per submit would otherwise turn a double submit into two
  leads. A funnel field keyed `event_id` or `page_url` is never filled from
  intake.

### No phone hash to Meta

The adapter declares that it is never sent a phone. The core does not
normalize or hash a phone for a Meta connection, whatever `contactFields`
says, and the adapter drops a `ph` handed to it anyway. A Meta event's
`user_data` is at most `external_id`, `em`, `lead_id`, `fbc` and, on the
website event, `client_user_agent` and `client_ip_address`. Google is
unchanged. The opt-out list still matches on phone.

### Test

With a `testEventCode` set, the connection's Test sends one website `Lead`
built by the same code from example data (`test@example.test`,
`https://example.test/`, a fixed test user agent, no address). The code makes
Meta show it in Events Manager's Test Events tab and not count it. Without a
code, Test still only checks the token.

## Consequences

- A website submit is one `Lead` in Meta once the site posts `event_id`;
  until then the server `Lead` is sent with Philo's id and may count beside
  the pixel's.
- Philo sends an IP address and a user agent to Meta for these events. Both
  are personal data. They exist in Philo only between intake and dispatch,
  normally milliseconds, and never for a lead no connection would report
  this way. The guardrail's "hashes and platform-issued ids" gains this one
  exception, for this one event.
- Meta never receives a phone hash, which a settings change cannot undo.
  The settings screen's Phone box still exists for Google and has no effect
  on a Meta connection.
- A lead promoted out of spam, or one whose first send failed for good and is
  reported on a later entry into the first stage, goes as a CRM `Lead`: its
  browser context was never kept, or is gone.
