---
name: email-leads
description: Email a lead from Philo safely — read the thread, draft or send a reply, send a stage's email when moving a lead, move, close or email many leads at once with a preview, and file emails from the review queue or a .eml file. Use whenever the user wants to write to, reply to, or read email with a lead, or asks about unfiled emails.
---

# Email leads from Philo

Every email Philo sends goes out under the business's name and cannot be
taken back. The rule throughout: **draft unless the user asked you to send
that exact email.**

## Read before writing

`get_lead_thread` shows the lead's email both ways, newest first, with
`status` (`draft`, `queued`, `sent`, `failed`, `received`). Page with
`before` set to the answer's `nextBefore`. Mind the `flags`:

- `unverified`: the reply failed DMARC; it may not be from the lead.
- `auto`: an automatic reply (out of office); it does not count as a reply.
- `sensitive`: the email looks like it holds an id number, a birth date or a
  document. Quote as little of it as the user needs.

## Write

| The user wants | Call |
|---|---|
| To see the wording first, or did not say "send" | `draft_message` |
| You to send this text now | `send_message` |
| To change a draft | `update_draft` |
| To drop a draft | `discard_draft` |

- Bodies are plain text; line breaks are kept. The funnel's sender name and
  reply-to are added for you, and replies come back onto the thread.
- A draft goes out only when a person approves it in Philo. There is no tool to
  approve; tell the user where to find it.
- A funnel can require approval for agents' email. Then `send_message` saves a
  draft too (its answer has `status: "draft"`); say so rather than reporting it
  sent.
- `send_message` counts as contact on the lead. Set the next step afterwards
  with `update_lead` `nextStep` if a promise was made.
- After sending, `get_lead_thread` shows whether it went (`sent` or `failed`).

## Stage emails

A stage may have an email offered when a lead moves into it. Moving never
sends it by default.

1. `preview_stage_email` with the lead and target stage. It answers the
   recipient, subject and body and a hash, or `null` with the reason
   (`no_template`, `no_email`, `not_configured`).
2. Show the user the email. Only on their yes:
   `move_lead_stage` with `send_email: true` and `email_hash` from the
   preview, so the move is refused (`stage_email_changed`) if the template
   changed in between.
3. Without a yes, move with `send_email` left out.

## Many leads at once

`preview_bulk_action` and `apply_bulk_action` move, close or email up to 200
leads. Never loop over `send_message` or `move_lead_stage` for this: the
preview is what lets the user see the whole effect first.

1. Find the leads with `list_leads` and pass their ids with the action. For an
   email, `{{lead.name}}` and the other template placeholders are filled in for
   each lead; for closing, move to a terminal stage and give the close reason
   as `answer` if the stage asks for one.
2. Tell the user how many are ready, how many are skipped and why, whether the
   stage `startsSequence` (follow-ups begin on their own), and show one or two
   emails as they would go out.
3. Only on their yes, `apply_bulk_action` with the same action and each ready
   lead's `hash`. Leads answered `changed` were left alone: preview them again.

## The review queue

Inbound email that named no lead waits in a queue for 30 days.

1. `list_unmatched_messages`. Each has `suggestedLeadIds`: leads whose
   address is the sender's. Philo never files on that guess.
2. Confirm the lead with the user (or by reading the message and lead), then
   `assign_message`. That puts it on the thread and, unless it is an automatic
   reply, counts as the lead's reply.
3. Junk: `discard_message`, which deletes it for good. Ask first.

## Importing an email

To put an email the user received or sent elsewhere onto the lead, pass its
raw source (the `.eml` text: headers, a blank line, then the body) to
`import_email`. It keeps its own date; from the business's own address it
counts as contact, otherwise as a reply. Nothing is sent, and importing the
same message twice stores it once.
