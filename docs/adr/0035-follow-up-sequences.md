# 0035 — Follow-up sequences: one cadence per stage

- **Status:** Accepted
- **Date:** 2026-12-21
- **Amends:** [ADR-0019](0019-two-way-email.md)'s rule that nothing sends on
  its own, for steps an admin turned on and set to send

## Context

Roadmap phase 14. Following up is where small businesses lose leads: the
first reply goes out, the second and third never do. Every sales CRM Philo is
compared with has an answer. HubSpot and Close have sequences (timed emails
and tasks that stop when the contact replies); Pipedrive has campaigns and
automations; Apollo and Outreach are built around them. They share a shape:
ordered steps with delays, a stop on reply, sending windows, and per-step
review before sending.

Philo has refused a general automation engine (ROADMAP "Not on the roadmap"),
and ADR-0019 says nothing sends on its own because an email cannot be taken
back. A sequence has to fit inside both: bounded in shape, visible before it
runs, and held for a person unless an admin chose otherwise for that step.

## Options considered

### Where a sequence lives

- **Free-standing sequences a person enrols leads in** (HubSpot's model).
  Pro: flexible. Con: a second way to say where a lead is in the process,
  next to the stage; enrolment is a new chore.
- **One sequence per stage, started when a lead enters it.** Pro: the stage
  already says what is owed; nothing new to manage per lead. Con: two stages
  can't share one. Chosen; the roadmap says so too.

### When a step sends

- **Always send.** Con: breaks ADR-0019 silently.
- **Always draft.** Pro: safest. Con: an admin who trusts a step still has to
  click every time, which is the chore sequences exist to remove.
- **Per step: draft (default) or send.** Chosen. The funnel's approval setting
  (ADR-0019) still applies on top: a funnel that holds everything holds steps.

### Leads already in the stage

- **Start them when the sequence is turned on.** Con: one click could email a
  whole stage. ADR-0014 rules do this only behind a forced preview.
- **Only leads that enter after it is on.** Chosen. Simple and predictable; the
  editor says so.

## Decision

### Shape

- `stage_sequences (stage_id unique, enabled, business_hours)`.
- `sequence_steps (id, stage_id, position, delay_minutes, channel, subject,
  body, send_mode)`. At most 10 steps. `delay_minutes` counts from entering
  the stage for the first step and from the previous step for the rest
  (0 to 90 days). `channel` is `email` or a chat channel (ADR-0034).
  `subject` and `body` are template sources rendered like stage emails
  (`{{lead.name}}`, `{{business.name}}`); a chat step has no subject.
  `send_mode` is `draft` (default) or `send`.
- `lead_sequence_runs (lead_id, stage_id, next_step, next_at, status,
  stop_reason, started_at)`, one active run per lead. `status` is `active`,
  `done` or `stopped`.

### Running

- Entering a stage whose sequence is enabled starts a run (and stops any
  run the lead had in another stage, reason `stage_changed`). Moving out of
  the stage stops it the same way.
- A per-business job every minute takes due runs. Before each step it stops
  the run when the lead:
  - replied on any channel since the run started (`replied`);
  - is spam or deleted;
  - opted out of the step's channel, has no address on it, or the business
    has no sender for it (`unreachable`).
- With `business_hours`, a step due outside Monday to Friday, 9:00 to 17:00
  in the business's time zone waits until the next such time.
- A step becomes a message through the ordinary queue (ADR-0019), with actor
  `sequence:<stage id>`; `draft` steps and funnels that hold mail save it as a
  draft. A step that fails to render stops the run (`render_failed`), so a
  broken template never sends half a sequence.
- A person can stop a lead's run from the lead page (`stopped_by_person`).
  The timeline records `sequence_started`, `sequence_step` and
  `sequence_stopped`.

### Surfaces

- REST under `/stages/{id}/sequence` (admin to edit, any user to read), a
  preview that renders each step for a sample or real lead, and
  `GET /leads/{id}/sequence` plus `POST /leads/{id}/sequence/stop`.
- SDK and MCP tools to read, set and preview a sequence and to stop a run.
- The PWA: a sequence editor in the stage's settings and the run's status on
  the lead page.

## Consequences

- A stage can follow up on its own, but only as far as an admin set it to, and
  every step is a draft until someone decides otherwise.
- Replies stop sequences on every channel, so nobody is chased after answering.
- No branching, no conditions, no cross-stage sequences: those stay outside
  the roadmap's bounds.

## Order of work

1. **14.0** This ADR.
2. **14.1** Tables, service, runner, REST, SDK and MCP.
3. **14.2** PWA editor and per-lead status.
