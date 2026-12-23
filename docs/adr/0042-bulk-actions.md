# 0042 — Bulk actions: preview every lead, then apply only what was shown

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The lead list shows many leads and acts on one. Closing thirty stale
applicants, or asking everyone in a stage whether they are still interested,
means opening each lead. Every CRM Philo is compared with has checkboxes on
its list. HubSpot, Pipedrive and Zoho confirm with a count ("Update 214
records?"), and their users' common complaint is what the count hides: the
wrong filter, contacts already moved, a merge field left blank.

Philo has two rules that a bulk action must not weaken. An email cannot be
taken back, so a person confirms exactly what goes out (ADR-0019, the stage
email's hash). And a list that widens itself is the failure a list must not
have (ADR-0022), which is worse when the list is about to be acted on.

## Options considered

### What the server is given

- **The search, applied to whatever matches at that moment.** Pro: no limit on
  size. Con: a lead that arrives between looking and clicking is acted on
  unseen.
- **A list of lead ids.** Pro: what was selected is what is acted on. Con: a
  size limit. Chosen. The PWA's "select all" reads the ids the search matches.

### How the apply is tied to the preview

- **A count**, as enabling a stage rule takes (ADR-0014). Con: thirty leads can
  be a different thirty.
- **One hash over the whole preview.** Pro: strict. Con: in a busy funnel one
  reply or edit refuses all 200, and people learn to click through.
- **One hash per lead.** Chosen. Each lead gets exactly what was shown for it
  or is left alone and reported as changed; the others are not held up.

### Where the work runs

- **A stored job with progress.** Pro: any size, survives a restart. Con: a
  table, a runner and a progress screen, for actions that take a second or two.
- **In the request, for at most 200 leads.** Chosen. Sending already has a
  durable queue, so the slow part is outside the request.

## Decision

- `POST /leads/bulk/preview` takes up to 200 lead ids and one action. It
  answers, per lead, either why it is skipped or a hash with what would happen:
  the stage it leaves, the email it would get in full, and whether an answer it
  has would be overwritten. It changes nothing.
- `POST /leads/bulk` takes the same action and `{leadId, hash}` pairs. Each lead
  is worked out again; a different hash means `changed` and nothing happens to
  it. Each lead is its own transaction, timeline entry and change-feed event, as
  if done from its page, so webhooks, conversions, sequences and reports see
  nothing new. One apply runs at a time per business (`409 bulk_running`).
- **Move** goes to any stage. **Close** is a move to a terminal stage; the PWA
  offers it on its own because it is the commonest reason to select many. If
  the stage asks for a field (ADR-0024), one answer is given for all of them.
  The stage's email is sent only when asked. The preview says when the stage
  starts follow-ups (ADR-0035), since those go out later on their own.
- **Message** is a plain-text email with the placeholders a follow-up step
  takes, rendered and stored per lead, never one email to many addresses. Two
  leads with one address get one email. Spam and leads without an address are
  skipped. A funnel's `approval` applies, so an agent's messages become drafts
  where that is set, and a person can choose drafts too. The hash covers the
  lead's newest outgoing message, so applying a preview twice sends once.
- Bulk emails leave one after another rather than together, so a small mail
  server is not flooded.
- Everyone who can work leads can do this, as with single moves and messages
  (ADR-0012). MCP gets both calls as `preview_bulk_action` and
  `apply_bulk_action`.
- Not included: bulk delete, because erasure has no undo; chat channels, which
  a lead must open first; and changing arbitrary fields.

## Consequences

- Selecting many is as careful as doing one, and one changed lead costs only
  itself.
- More than 200 leads takes several rounds. If operators often need more, the
  stored job is the next step, and the two calls can keep their shape.
- This is not a newsletter tool: there is no unsubscribe link, list or
  open tracking, and an operator who writes to people who did not ask for it
  is still responsible for that. A campaign feature would need its own ADR.
- A move cannot be undone in one click. The timeline says where each lead was.
