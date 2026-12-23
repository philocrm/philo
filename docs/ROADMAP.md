# Philo roadmap

- **Status:** Accepted (2026-12-06)
- **Scope:** the feature work after the MVP, in the order it will be built

This is the order the team builds in. Each phase starts with its design step:
an ADR, an ADR amendment, or a DESIGN.md change. No code lands for a phase
until that step is merged. The design rules in [AGENTS.md](../AGENTS.md) still
govern every item: design first, a single-tenant build with tenancy as a
provider (ADR-0027), and the scope guardrail.

The order comes from a comparison of Philo with general-purpose CRMs and with
hiring platforms. Philo is already strong on intake, agent access and erasure.
What it lacks is the daily work loop: next steps, conversations, saved views,
reports and repeat-applicant awareness.

## How to use this file

- Work top to bottom. A phase marked **parallel** can run at the same time as
  the phases it names.
- A slice is one PR. Its PR ticks its box here and adds its PR number.
- A slice that grows past one reviewable PR gets split here first, in a docs
  commit, before the code is written.
- A change of order, or a new phase, is a PR to this file. A design call
  inside a phase belongs in its ADR, not here.
- Each new ADR takes the next free number when it is written. This file names
  ADRs by subject, not by number.
- A new phase takes the next free phase number, so slice numbers that PRs
  already cite stay stable. Its place in this file, not its number, sets
  when it is built.
- Open decisions (listed at the end) block only the slices that name them.

## Sequence

```mermaid
flowchart LR
  P1["1. Finish #83 (done)"] --> P2["2. Conversion tracking"]
  P1 --> P3["3. Rules read answers"]
  P1 --> P4["4. Next-step date"]
  P1 --> P5["5. Two-way email #82"]
  P4 -.-> P5
  P1 --> P6["6. Saved views + close reason"]
  P1 --> P7["7. Funnel reports"]
  P6 -.-> P7
  P10["10. UTM and source attribution"] -.-> P7
  P10 -.-> P2
  P8["8. Repeat-applicant hint"]
  P9["9. CSV import/export"]
  P10 --> P11["11. Philo-hosted forms"]
  P12["12. AI layer"]
  P5 --> P13["13. Communication channels"]
  P13 --> P14["14. Follow-up sequences"]
  P4 --> P15["15. Booking links"]
  P10 --> P16["16. First-party site activity"]
  P13 --> P17["17. Live chat and the desk"]
  P16 --> P17
  P12 -.-> P17
  P18["18. Operator tooling"]
  P17 --> P19["19. Lead portal"]
```

Solid arrows are hard dependencies and dotted arrows are optional ones. Phases
8, 9 and 18 depend on nothing and can fill gaps at any time. Phase 10 depends on
nothing either, but it is placed beside phase 2 because funnel reports
(phase 7) need it to break leads down by source and campaign.

## Phase 1: finish #83 (ADR-0014)

Design: [ADR-0014](adr/0014-typed-fields-checklists-stage-timers.md), Accepted.

- [x] 1.1 Stage timers, contact notes and the paged timeline (#105)
- [x] 1.2 Typed fields per funnel, filled from intake (#106)
- [x] 1.3 Screening checklists (#107)
- [x] 1.4 Stage rules: time in stage and no contact, created disabled,
      forced preview (#109). #83 is complete.

Settled in 1.4: promoting a lead out of spam restarts `stage_entered_at`. The
`noContactOver` filter still counts a never-contacted lead as over, while the
`no_contact` rule measures from the later of last contact and stage entry, as
ADR-0014 is written. Revisit if operators find the two confusing.

## Phase 2: conversion tracking (parallel with phases 3 and 4)

Depends on phase 1, which provides stage changes from rules, and on the
change feed (ADR-0010). Its ADR is already written, so this phase can start
as soon as it is accepted.

Philo reports a lead entering a chosen stage back to the ad platform that sent
it, so the operator's ads optimize toward qualified or hired leads, not form
fills. A shared module owns the privacy rules, and each platform is an
adapter. It is off per funnel until an admin turns it on, and by default it
sends only leads that carry an id the platform issued, as hashes and ids,
never field values.

- [x] 2.0 [ADR-0015](adr/0015-conversion-tracking-integrations.md),
      conversion tracking with Meta first (#110)
- [x] 2.1 Core module and the Meta adapter: the `conversion_connections`
      table, per-funnel settings, change-feed consumer, normalization and
      hashing, batching and retries, dropping queued sends on erasure; REST,
      SDK and admin MCP tools; the AGENTS.md guardrail wording. Split the
      adapter into its own PR if the slice is too large to review as one. (#112)
- [x] 2.2 PWA connection settings in funnel settings, with the last outcome
      and a test send, and docs saying that hashed contact details are
      personal data and that a sent event can't be taken back (#121)
- [x] 2.3 [ADR-0021](adr/0021-google-ads-conversions.md), Google Ads through
      the Data Manager API, with a service account key or a hosted Google
      sign-in (#141)
- [x] 2.4 Google Ads adapter with service account keys: token exchange,
      Google's normalization, batching per conversion action, a
      `validateOnly` test; the Ad tracking screen's Google form; DESIGN.md (#142)
- [x] 2.5 Hosted "Sign in with Google" for the same adapter: authorize and
      callback routes, refresh tokens, revocation. Phase 2 is complete.

Later adapters (TikTok, LinkedIn) are a PR each, with a new ADR only if they
go past ADR-0015's bounds. A durable outbox, so sends survive a restart, waits
until an operator needs it.

## Phase 10: UTM capture and source attribution (parallel with phases 2 to 4)

Depends on nothing. Phase 7 is better with it, and phase 2 can use its click
ids. It is numbered 10 because it was added after phases 3 to 9 were cited
in PRs.

Each lead records where it came from: the UTM tags and the referring site
that brought the visitor, and which ad platform's click id it carried. Today
intake has none of this as data Philo understands:

- `source` is the intake form's name, not the traffic source.
- UTM tags reach Philo only if the website's form posts them as hidden
  fields. They then land verbatim in `fields`, read-only and different in
  every funnel. An operator can map them to typed fields per funnel (1.2),
  but nothing is common across funnels for a report to group by.
- The referrer is not captured. The `Referer` header on an intake POST is
  the form's own page, not the site that sent the visitor, so only the
  website can capture it.
- Phase 2 reads Meta's `lead_id` and `fbc` from the intake keys an admin
  names. A raw `fbclid` on the landing URL is not turned into `fbc`, so a
  website lead from a site without Meta's pixel cookie carries no click id.
  (A lead from a Meta lead form still carries its `lead_id`.)

Philo records what the website hands over at submission. It sets no cookies
and does not follow visitors around a site. (Phase 16 adds first-party site
activity on top of this.)

- [x] 10.0 [ADR-0018](adr/0018-lead-attribution.md), lead attribution,
      amending ADR-0015 (#124). A fixed `attribution` record per lead, first
      touch only, referrer host only, filled at intake and read-only; the
      keys stay in `fields` too. Meta's `fbc` is built from a captured
      `fbclid` when the site sent none.
- [x] 10.1 Intake capture and storage: migration and backfill, mapping, lead
      read shape, filters; REST, SDK and MCP; Meta's `fbc` from `fbclid` (#126)
- [x] 10.2 Website capture snippet: a short, dependency-free script shown
      beside each funnel's sample form and in the docs. It reads UTM tags and
      click ids from the landing URL and `document.referrer`, keeps the first
      touch in the browser's session storage across pages, and fills the
      form's hidden inputs. Consent for it is the website's call, and the
      docs say so. (#127)
- [x] 10.3 PWA: attribution on the lead page, and source and campaign
      filters in the lead list (#129). Phase 10 is complete.

## Phase 3: rules that read answers

Depends on 1.3 and 1.4.

Rules gain conditions on typed field values and checklist results, so a lead
can be routed by what it answered as well as by time.

- [x] 3.0 [ADR-0016](adr/0016-rules-read-answers.md), amending ADR-0014
      (#111). Rules may move on answers alone, with no wait; a cycle of
      no-wait rules is refused. Answers are checked on the minute sweep only.
- [x] 3.1 Field-value conditions: service, runner, preview, REST, SDK, MCP
      (#113)
- [x] 3.2 Checklist conditions, same layers (#114)
- [x] 3.3 PWA rule editor support for both (#115)

## Phase 4: next-step date (parallel with phase 3)

Depends on 1.1.

Each lead can carry the next thing promised to it ("call back Tuesday"), and
the list shows who is overdue. This is the follow-up list people now keep on
paper. It does not add an owner: ADR-0012's unowned leads stand.

- [x] 4.0 [ADR-0017](adr/0017-next-step-date.md). It decides:
  - the columns: a nullable `next_step_at` plus a short note
  - who can set or clear it (any user, like `details`)
  - whether a contact note offers to clear it
  - what the timeline records: the date and the note, or only that it changed
  - the overdue reminder channel and when it goes out: a daily push and email
    digest, best-effort under ADR-0004
- [x] 4.1 Schema and service: migration, `update_lead`, a `nextStepDue`
      filter and a sort; REST, SDK and MCP (#125)
- [x] 4.2 PWA: a list column, a control on the lead, an overdue badge (#128)
- [x] 4.3 Daily overdue digest (#130). Phase 4 is complete.

## Phase 5: two-way email (#82)

Depends on 1.1. Phase 4 is optional: a sent email can offer to move the next
step.

Slices are ordered so that each one is useful alone. D1 and D2 were decided on
2026-12-06; SMS is still not scheduled.

- [x] 5.0 New ADR for #82 ([ADR-0019](adr/0019-two-way-email.md), #131). It decides:
  - message storage: bodies in their own table, pointed to by timeline
    events, as ADR-0014 suggests, with erasure cascading to that table and to
    the review queue
  - the reply token: plus-addressing or a header
  - inbound transport: IMAP polling, a provider's inbound webhook, or
    receiving SMTP
  - the per-funnel address
  - `last_reply_at`
  - approve-before-send
  - how D1 is applied
- [x] 5.1 Stage-change emails that a person sends (#132). This uses the
      `stage_changed:<stage>` trigger door in DESIGN.md. The person moving
      the lead confirms the send, and a move made by a rule never sends. Its
      design step can be a DESIGN.md change in the same PR, because the door
      was designed at kickoff. This slice may ship before 4.0.
- [x] 5.2 Compose and send from Philo (#134): messages table, `message_sent` event,
      `last_contact_at` moves; REST, SDK, MCP, PWA
- [x] 5.3 Inbound replies threaded onto the lead (#135, #136), an unmatched-reply review
      queue, `last_reply_at`. Mail arrives through Philo's own SMTP receiver
      on a reply subdomain ([ADR-0020](adr/0020-inbound-smtp-receiver.md),
      decided 2026-12-06), not IMAP
- [x] 5.4 Approve-before-send drafts (#137), including MCP draft tools, so an agent
      drafts and a person approves
- [x] 5.5 Import an existing thread, or forward one to a lead's address
      (`<token>@<reply domain>`) (#138); review-queue mail keeps its attachments
- [x] 5.6 Flag inbound content that looks sensitive, in the form D1 settles
      (flag only, no new permissions) (#139)
- [ ] SMS: moved to phase 13. SMS becomes a channel driver, sold as a hosted
      module, and still honors opt-outs only (D2).

## Phase 6: saved views and a close reason

Depends on phase 1, which provides the filters.

- [x] 6.0 Short ADR. It should decide: ([ADR-0024](adr/0024-saved-views-and-close-reason.md))
  - a saved view: a name, a stored lead-list query, and whether it is
    personal or shared
  - what happens when a view names a field or stage that no longer exists
  - the MCP tools for views
  - the close-reason pattern: an operator-defined select field that the PWA
    asks for when a lead enters a terminal stage. Philo ships no reason list.
- [x] 6.1 Views in the service, REST, SDK and MCP
- [x] 6.2 Views in the PWA lead list
- [x] 6.3 Ask for a chosen field when a lead enters a stage, configured per
      stage (#170). Phase 6 is complete.

## Phase 7: funnel reports

Depends on 1.1. Phases 6 and 10 are optional: close reasons and attribution
make the reports richer.

- [x] 7.0 New ADR. It should decide:
  - the metric definitions: conversion between stages, median time in
    stage, new leads by week, and moves made by rules versus by people
  - breakdowns by intake form and, once phase 10 has landed, by UTM source,
    medium and campaign and by ad platform, including conversion to a
    chosen stage per campaign
  - computing on read from `lead_events` and the timer columns, with no
    stored aggregates
  - how the report states that deleted leads are not counted. Erasure
    removes their events, so the report says so instead of keeping tombstones.
- [x] 7.1 Report endpoints, SDK and an MCP `funnel_report` tool
- [x] 7.2 PWA reports page

## Phase 8: repeat-applicant hint (any time)

- [x] 8.0 A DESIGN.md change that lifts the deferral. It should say:
  - matches are exact email or phone matches against existing leads only
  - the hint alerts and never merges
  - a reapplicant is still a new lead
- [x] 8.1 Related leads on `get_lead` (REST, SDK, MCP) and a banner in the PWA

## Phase 9: CSV import and export (any time)

- [x] 9.0 A DESIGN.md change. It should say:
  - import goes through `createLead`, marked as entered, so it sends no
    email
  - the column mapping reuses intake keys
  - the limits on size and row count
  - export is open to any user, as reads are, and the docs say that an
    exported file is out of erasure's reach, as a webhook receiver's copy is
- [x] 9.1 Export
- [x] 9.2 Import

## Open core and hosted modules (phases 11 to 19)

Phases 11 to 19 come from the frontier-features review of 2026-12-21, which
compared Philo with the CRMs leading the market. They run after phases 7, 9
and 8, in the order below.

Each phase is split the same way:

- **Core (this repository)**: every feature, built on open standards (SMTP,
  ICS, CalDAV, webhooks, MCP, an OpenAI-compatible model endpoint,
  S3-compatible storage). A self-hoster can run a whole funnel with no paid
  module.
- **Hosted modules (private repository)**: connections to named vendors that
  cost money, need an approved OAuth app or partner agreement, or need
  someone to keep them working. Each one plugs into an interface the core
  publishes in [MODULE-INTERFACES.md](MODULE-INTERFACES.md) under the module
  exception (ADR-0026), so self-hosters can still write their own.

A driver or adapter that starts as a hosted module may be opened later, once
it is simple to run. The Meta and Google Ads conversion adapters (phase 2)
stay in the core; later ad platforms are hosted modules.

## Phase 11: forms served by Philo

Depends on 1.2 (typed fields) and phase 10. Intake today needs the operator's
own website to post a form.

- [x] 11.0 New ADR: a form built from a funnel's typed fields, served as a
      public page and as an embed; conditional questions; file uploads into
      attachments; spam protection with no captcha vendor; attribution
      capture built in
- [x] 11.1 Form definitions in the service, REST, SDK and MCP
- [x] 11.2 Public form page and embed
- [x] 11.3 PWA form builder

## Phase 12: AI layer

Depends on nothing; better after phase 7. The core talks to any
OpenAI-compatible endpoint, so a self-hoster can run a local model or bring a
key. Everything it does is a proposal a person accepts (ADR-0007, ADR-0019's
approve-before-send).

- [x] 12.0 New ADR: the model-provider interface, per-instance settings,
      what is sent to the model and what never is, limits and logging
- [x] 12.1 Lead brief at the top of the lead page
- [x] 12.2 Reply drafts into the approval queue
- [x] 12.3 Suggested field values pulled from inbound messages
- [x] 12.4 Plain-language search compiled to ADR-0022 syntax, shown as chips
- [x] 12.5 Suggested next step after a contact
- [x] 12.6 A deployment setting that locks AI off (`PHILO_AI=off`)

Hosted: managed AI with no keys and usage included.

## Phase 13: communication channels

Depends on phase 5. Messaging becomes one conversation per lead across
channels, each served by a driver that sends, receives and reports delivery.
Drafts, the unfiled queue, reply alerts, sensitive-content flags and erasure
then work on every channel.

- [x] 13.0 New ADR amending ADR-0019: the driver interface (identity per
      channel, who may speak first, reply windows and templates, opt-outs,
      capabilities), messages gain a channel
- [x] 13.1 Send queue and inbound filing made channel-aware (email keeps its
      own path, ADR-0034), with no visible change
- [x] 13.2 Telegram driver (open Bot API, no approval), started by a link
      that carries the lead's reply token
- [x] 13.3 Generic webhook driver, so a self-hoster can bridge any gateway

Hosted: SMS and MMS (A2P 10DLC registration handled), WhatsApp, Messenger and
Instagram drivers.

## Phase 14: follow-up sequences

Depends on phase 13. Bounded, so it is not the general automation engine ruled
out below: one cadence per stage, previewed like rules.

- [x] 14.0 New ADR: steps and delays, stop on reply, stage change or
      opt-out, business hours, optional approval per step (ADR-0035)
- [x] 14.1 Service, REST, SDK and MCP
- [x] 14.2 PWA sequence editor and per-lead status

## Phase 15: booking links

Depends on phase 4.

- [x] 15.0 New ADR: availability in Philo, booking pages, ICS invites by
      email, CalDAV free/busy; a booking sets the next step and may move
      the stage (ADR-0036)
- [x] 15.1 Service and booking page
- [x] 15.2 PWA availability settings and bookings on the lead
- [x] 15.3 CalDAV free/busy

Hosted: two-way Google and Microsoft calendar and mail sync, meeting links.

## Phase 16: first-party website activity

Depends on phase 10. Supersedes the part of ADR-0018 that ruled out Philo's
own tracking (decided 2026-12-21).

- [x] 16.0 New ADR (ADR-0037): one Philo-served script that also carries the
      attribution snippet and the chat widget; a first-party visitor id;
      page views per visit; joining visits to a lead on form, chat or a
      tracked email link; Global Privacy Control and Do Not Track honored; a
      consent hook; anonymous visits deleted after a set period; erasure
      removes a lead's visits
- [x] 16.1 Script, collection endpoint and storage
- [x] 16.2 Visits on the lead timeline and "back on site" alerts
- [x] 16.3 Visit conditions in rules and sequences
- [x] 16.4 Multi-touch breakdowns in funnel reports

Hosted: company identification from IP, enrichment, tracking across domains.

## Phase 17: live chat and the desk

Depends on phases 13 and 16. Phase 12 is optional: it adds the AI first
responder.

- [x] 17.0 New ADR (ADR-0038): web chat as a channel driver; anonymous conversations
      that expire until a visitor gives contact details; the desk; a claim on
      a conversation, not an owner on the lead (ADR-0012 stands); a
      per-channel answer policy: AI live, AI draft, or people only
- [x] 17.1 Web chat driver and widget
- [x] 17.2 PWA desk: open conversations on every channel, presence, typing,
      saved replies, notes, alerts
- [x] 17.3 AI first responder with hand-off to a person

Hosted: managed AI agent trained on the site and past chats, voice and video,
analytics across sites, an AI voice agent that pre-screens new leads by phone.

## Phase 18: operator tooling (any time)

- [x] 18.1 Scheduled backups to disk or S3-compatible storage, and a tested
      restore command
- [x] 18.2 Upgrade check that runs migrations safely, and a health page
- [x] 18.3 Passkeys and TOTP
- [x] 18.4 Audit log of admin and settings changes
- [x] 18.5 Translations (ADR-0040): PWA screens, pages leads see, sign-in pages and the daily digest, in English and Spanish

Hosted: SSO and SCIM, point-in-time restore, custom domains.

## Phase 19: lead portal (later)

Depends on phase 17. A magic link where a lead sees their status, answers
missing questions, uploads requested files, or reschedules. No
compliance-mandated forms.

- [x] 19.0 ADR-0041
- [x] 19.1 Portal (ADR-0041; 19.1a links, status page and settings done; 19.1b requests and answers done; 19.1c meetings and chat done)

## Phase 20: bulk actions on the lead list

Depends on phases 5 and 6. Move, close or email many leads at once, with a
preview of every lead first.

- [x] 20.0 ADR-0042
- [x] 20.1 Preview and apply, the lead list's selection, SDK and MCP tools

## Phase 21: agents that react (v0.14.0)

- [x] 21.1 MCP events by polling, streaming and webhooks (ADR-0043)
- [x] 21.2 MCP Apps: a lead card, an email to approve and a rule preview,
      shown inside the chat (ADR-0044)
- [x] 21.3 A server card and the catalog that points to it (SEP-2127)

## Hosted modules with no core phase

These live only in the private repository, on interfaces the phases above
publish: job-board and lead-ad connectors (lead-source interface); TikTok,
LinkedIn, Microsoft and Snap conversion adapters (ADR-0015); Slack and Teams
alerts, listed Zapier and Make apps, e-signature; email and phone
verification and a managed sending domain; the background-check module.

## Open decisions

These need the maintainer's call. Each one blocks only the slices that name
it.

| # | Decision | Blocks | Options |
|---|---|---|---|
| D1 | #82 asks that flagged sensitive content be restricted to permitted users. ADR-0012 says every user works every lead, and there are no per-field permissions. | 5.0, 5.6 | **Decided 2026-12-06: flag only, with no new permissions** (ADR-0019). |
| D2 | SMS needs STOP and HELP handling. #82 also asks for a consent audit trail, which comes close to the compliance record-keeping that the guardrail rules out. | SMS | **Decided 2026-12-06: honor opt-outs only**, no consent trail (ADR-0019). |

## Not on the roadmap

These are left out on purpose. Revisit one only with a new ADR.

- Background checks, verification services, and rule conditions that read
  them. The guardrail rules these out of this repository permanently; a
  deployer may build one as a separate module (ADR-0027).
- Built-in applicant scoring on driving history or similar records. An
  operator's agent can score through MCP into the operator's own fields.
- Lead owners and assignment routing, until a team needs them (ADR-0012).
- A general automation engine. Rules grow one previewed condition at a time
  (ADR-0014).
- Third-party trackers and pixels in Philo's own script. First-party site
  activity is phase 16; company identification and enrichment are hosted
  modules.
- Separate contact, company and deal objects, until the sales use case needs
  one person with several deals (ADR-0003).
