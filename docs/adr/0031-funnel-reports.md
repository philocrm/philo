# 0031 — Funnel reports, computed on read

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Phase 7 of the roadmap asks for funnel reports. An operator wants to answer
a few questions without exporting anything:

- How many leads came in each week, and from where?
- Of the leads that came in, how many reached each stage?
- How long do leads sit in each stage?
- Which campaigns and forms bring leads that reach a stage that matters, such
  as "Hired" or "Won", and why were the lost ones lost?
- How much of the moving is done by rules, and how much by people and agents?

The data is already there. `lead_events` records every move with its time
and actor (`stage_changed`, `{ from, to }`). `leads.stage_entered_at` holds
the current stay's start. `leads.form_id` and `leads.attribution`
(ADR-0018) say where a lead came from. A stage can ask for a close-reason
field (ADR-0024). Erasure deletes a lead with its events (ADR-0011).

Comparable CRMs (Pipedrive, HubSpot, Close, Attio) all ship the same core
set: a conversion funnel over a period, time in stage, a breakdown by
source, and a won and lost reason chart. Most sell the rest (custom report
builders, forecasting, goals) as paid tiers. Philo's operators run one or a
few funnels with hundreds to a few thousand leads a year, so a fixed report
that answers the questions above beats a report builder.

## Options considered

### Option A — compute on read from events and lead rows (chosen)

- One query for the funnel's cohort of leads, one for their stage moves.
  The rest is arithmetic in the server.
- Pro: always agrees with the timeline. No new tables, no backfill, no
  migration, and nothing to keep in step when a lead is moved, edited or
  erased. Works the same on SQLite and Postgres.
- Con: cost grows with the leads in the range. At this scale that is a few
  thousand rows. The range is capped, so it stays bounded.

### Option B — stored aggregates (daily counts per stage)

- Pro: constant-time reads at any scale.
- Con: a second source of truth to keep in step with moves, edits, spam
  changes and erasure. An erased lead would leave counts behind it, which
  erasure must not do. Rules, imports and fixes would each need to update
  it. Rejected: the scale does not need it.

### Option C — a report builder (pick metric, group and filter)

- Pro: answers questions not foreseen here.
- Con: a query language and UI to design, test and secure, for operators
  who mostly want five numbers. The API and MCP already let an agent compute
  anything else from leads and timelines. Rejected for now.

## Decision

Option A. One report per funnel, over a date range, at
`GET /api/v1/funnels/{id}/report`, and as SDK `funnels.report` and the MCP
tool `funnel_report`. The PWA gets a Reports page. Any signed-in user can
read it, like every other read (ADR-0012).

### The cohort

- A report covers the leads **created** in the range: `from` and `to` are
  days in the business time zone (Settings), `from` inclusive and `to`
  inclusive. The range is at most 366 days. Default: the last 90 days,
  ending today.
- A lead belongs to the funnel it **entered**: the `from` stage of its first
  `stage_changed` event, or its current stage if it never moved. A lead
  moved to another funnel later still counts here, and has left it.
- Spam is left out: leads marked spam when the report runs.
- Erased leads are gone, with their events (ADR-0011), so they are not
  counted. The report says so in its footnote and in the API docs, rather
  than keeping tombstones that erasure exists to remove.

### Metrics

- **New leads by week.** Cohort leads per ISO week (Monday start) in the
  business time zone. Weeks clipped by the range are marked partial.
- **Reached each stage.** For each of the funnel's stages, in board order:
  how many cohort leads have ever been in it (entered it, or are in it), and
  that as a share of the cohort. Philo allows any move, so leads can skip
  stages or go back: "reached" counts each lead once per stage, and the
  shares need not fall from stage to stage. Also, per stage, how many cohort
  leads are in it now.
- **Time in stage.** For each stage, the median and the 90th percentile of
  finished stays by cohort leads: from entering the stage to the next move.
  Stays still open are counted, with their median age so far, and are not
  mixed into the finished ones. Durations are reported in seconds.
- **Who moved leads.** Every move of a cohort lead, by actor kind:
  `person` (`user:`), `rule` (`rule:`), `agent` (`api_key:` or `oauth:`, an
  API key or a connector) and `system` (anything else).
- **Conversion to a target stage.** An optional `target` stage. Per group of
  the breakdown below: leads in the group, how many reached the target, and
  the share.
- **Breakdown.** `by` one of `form` (intake form, or "no form" for leads
  made through the API or MCP), `utm_source`, `utm_medium`, `utm_campaign`,
  or `platform`. Platform is read from the click ids in `attribution`: Meta
  (`fbclid`), Google (`gclid`, `gbraid`, `wbraid`), TikTok (`ttclid`),
  LinkedIn (`liFatId`), else "none". Missing values group as "(none)". The
  largest 25 groups are listed and the rest are folded into "(other)".
- **Close reasons.** For each terminal stage that asks for a field
  (ADR-0024), the cohort leads in that stage now, counted by that field's
  value (a multi-select counts each choice). Leads with no answer are
  counted as "(no answer)".

### What it does not do

- No stored aggregates, no snapshots, no scheduled reports, no charts by
  email. A report is an answer to a request.
- No revenue or deal value: Philo has no money field. A funnel field of type
  number can be read by an agent if an operator keeps one.
- No comparison of periods in one call. The PWA asks twice when it shows a
  change from the previous period.
- No cross-funnel report. Each funnel is its own report.

## Consequences

- The numbers always agree with the timeline and the board, because they
  are read from them.
- A report over a large range reads every move of every lead in it. The cap
  of 366 days and the index on `lead_events(lead_id, created_at)` keep that
  to a few thousand rows at this scale. Revisit with stored aggregates if a
  real instance shows slow reports.
- Medians and percentiles are computed in the server, not in SQL, so the
  report is the same on SQLite and Postgres.
- Phase 10 attribution makes the breakdowns useful only for leads that came
  in after it shipped. Older leads group as "(none)", which the page says.
