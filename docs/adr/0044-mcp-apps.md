# 0044 — MCP Apps: a lead, an email and a rule preview, shown in the chat

- **Status:** Accepted
- **Date:** 2026-12-23
- **Builds on:** [ADR-0019](0019-two-way-email.md) (approve before send),
  [ADR-0016](0016-rules-read-answers.md) (rule previews),
  [ADR-0025](0025-mcp-skills.md), [ADR-0043](0043-mcp-events.md)

## Context

An agent that drafts an email shows the person its wording as chat text, and
the person then has to find the draft in Philo. MCP Apps (SEP-1865, stable)
lets a tool name an HTML page that the client shows in a sandboxed frame, fed
with the tool's answer. Claude, ChatGPT and VS Code support it. Clients that do
not still get the text.

## Decision

**Three cards, where a person has to look.** A lead (`show_lead`, new), an
email (`draft_message`, `update_draft`) and who a rule would move
(`preview_stage_rule`). `get_lead` has no card: an agent calls it many times
while working, and each would fill the chat. `show_lead` is for the person, so
it answers with a short form of the lead.

**The email card does not approve.** Its button opens the lead in Philo, where
the person approves. ADR-0019 lets only the app's own sign-in approve, and a
click in a card reaches Philo as the agent's credential, like any call the
agent makes. A tool marked for the card alone is hidden from the model by the
client, not by Philo, so Philo could not tell the two apart. Coming back to
the chat, the card reads the email again and shows that it was sent.

**The rule card can turn the rule on.** The agent can already do that
(`enable_stage_rule`) once the person agrees. The button says how many leads
move and passes that number, so Philo refuses if there are more by then. A
preview of an edit that is not saved has no such button.

**One page, whole in itself.** `apps/mcp/views/card.html` has no framework and
loads nothing, so the client's strictest policy fits it. It speaks the
extension's messages directly; the SDK for that is about 260 kB. What a lead
wrote goes in as text, never markup. A message the card puts in the chat names
a lead by id, so a lead's own words are never sent as the person's.

**Links and names travel in `_meta`,** which clients give to the page and not
to the model. `GET /auth/principal` now answers `appUrl`, so the MCP app, which
has no settings of its own, knows where Philo is.

**Fields kept from models (ADR-0033) stay off the lead card.** Its text is
read by the model too.

**The card speaks the client's language,** English or Spanish, since it sits
among the client's own words. ADR-0040's per-person setting is for Philo's
screens.

## Consequences

- From a draft in the chat to approving it is one click, and one more if the
  client confirms links, as Claude does for connectors outside its directory.
- Tool answers keep their text, so nothing changes for other clients. The tool
  list grows by one.
- A card in an old chat shows the email as it was when drafted. Philo has the
  truth, and the button leads there.
- Checked against the extension's reference host code, not inside Claude or
  ChatGPT.
