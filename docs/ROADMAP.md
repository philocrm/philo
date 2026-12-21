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
```

Solid arrows are hard dependencies and dotted arrows are optional ones. Phases
8 and 9 depend on nothing and can fill gaps at any time. Phase 10 depends on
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
and does not follow visitors around a site.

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
- [ ] SMS: its own ADR, honoring opt-outs only (D2). Not scheduled.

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
- [ ] 7.2 PWA reports page

## Phase 8: repeat-applicant hint (any time)

- [ ] 8.0 A DESIGN.md change that lifts the deferral. It should say:
  - matches are exact email or phone matches against existing leads only
  - the hint alerts and never merges
  - a reapplicant is still a new lead
- [ ] 8.1 Related leads on `get_lead` (REST, SDK, MCP) and a banner in the PWA

## Phase 9: CSV import and export (any time)

- [ ] 9.0 A DESIGN.md change. It should say:
  - import goes through `createLead`, marked as entered, so it sends no
    email
  - the column mapping reuses intake keys
  - the limits on size and row count
  - export is open to any user, as reads are, and the docs say that an
    exported file is out of erasure's reach, as a webhook receiver's copy is
- [ ] 9.1 Export
- [ ] 9.2 Import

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
- Multi-touch attribution models, visitor tracking, and cookies or pixels set
  by Philo. Philo records where a lead came from at submission (phase 10);
  analytics tools own the visitor's path.
- Separate contact, company and deal objects, until the sales use case needs
  one person with several deals (ADR-0003).
