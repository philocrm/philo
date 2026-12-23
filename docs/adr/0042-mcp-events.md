# 0042 — MCP events: agents hear when a lead needs something

- **Status:** Accepted
- **Date:** 2026-12-23
- **Builds on:** [ADR-0010](0010-change-feed-and-webhooks.md) (change feed),
  [ADR-0007](0007-agents-act-as-their-user.md),
  [ADR-0012](0012-several-users-with-roles.md),
  [ADR-0025](0025-mcp-skills.md) (SDK v2)
- **Amends:** the guardrail that lead data leaves only where an admin
  configured it, to say what an event may carry (see AGENTS.md)

## Context

An agent connected to Philo knows only what it asks for. Someone has to say
"check for new leads" before a follow-up gets drafted. The MCP Events
extension (SEP-3415, `io.modelcontextprotocol/events`, final and in beta in
clients) lets a server tell an agent that something happened, so the agent can
read the lead and have a draft waiting for a person to approve.

Clients differ. ChatGPT takes webhooks only, on either protocol revision, and
looks for an `events` capability where an early draft put it. Claude Code
(opt-in, revision 2026-07-28) polls or streams and takes no webhooks. Claude's
hosted connectors do not support events yet.

Two things in Philo do not fit as they are. The change feed is in memory, so
it cannot answer "what happened since this cursor". And its webhooks carry the
whole lead, are set up by an admin, and are lost on a restart.

## Decision

### Six events, chosen for what an agent would do next

| Event | When |
|---|---|
| `lead.created` | A new lead; spam and spreadsheet imports left out |
| `lead.stage_changed` | A lead moved, by anyone or by a rule |
| `lead.message_received` | A lead wrote by email or chat; auto-replies only if asked for |
| `lead.booked` | A lead booked a meeting |
| `lead.follow_up_due` | A next step came due, on the business's clock |
| `lead.went_quiet` | No contact, reply or stage change for 3, 7, 14 or 30 days |

Not every change-feed type: an agent woken by each edit costs its owner money
and says nothing. `went_quiet` offers fixed spans so that one log serves every
subscriber; it fires once per silence, for leads in an open stage. A next step
with only a day comes due at the hour the daily digest goes out (ADR-0017).

**An agent's own changes are left out** unless it asks (`includeOwn`), or an
agent that moves a lead when a lead moves would wake itself for ever. "Own" is
the actor on the timeline: one API key, or one OAuth client. Two people using
the same OAuth client id share it.

### Ids, never what a lead wrote

A payload holds ids, times and flags. No name, address, answer or message.
Two reasons:

- An event may start an agent with nobody watching. Text a stranger typed into
  a form should not be the first thing it reads.
- A webhook leaves the instance. An id is worth nothing without a credential,
  and the credential is checked when the agent reads the lead.

### A log in the server, not in the MCP app

`agent_events` keeps each event for seven days. A cursor is its row id. The
newest row is never pruned, so a cursor cannot come to mean something else. A
cursor older than the log, or ahead of it after a backup was restored, is
answered with `truncated`. A lead deleted or marked as spam since is skipped
when events are read. The timed events are found by a sweep each minute, from
a stored time, so a restart neither misses nor repeats them.

The MCP app stays stateless and without credentials (ADR-0006). Polling and
streaming are the SDK's extension reading the log through the API with the
caller's token. A stream re-reads every five seconds, which is also what ends
it when the token does: it closes, and the client reconnects with a fresh
token or meets the `401`. At most 16 streams per person and 64 per process.

### Webhooks: the client brings the URL and secret, Philo checks both

Subscriptions live in `agent_event_subscriptions`, one per subscriber, URL,
event and arguments.

- Public `https` addresses only, stricter than an admin's webhooks,
  with the same guard against rebinding. No redirects.
- The URL must echo a challenge before it is stored.
- Signatures follow Standard Webhooks. A new secret on renewal signs beside
  the old one for ten minutes.
- At most a day before the client must renew. Asking for no expiry is granted
  a day. 25 per person and 200 in all.
- The position moves only when an event is accepted, so nothing is lost to a
  restart or an outage. After five attempts over about eight minutes the
  subscription waits for the client to renew it, then goes on from there.
- Before every attempt Philo checks that the person still has access and that
  the credential is still held. With an external IdP it cannot see a
  revocation, and the day's limit is the bound.
- `webhook-id` and the body's `eventId` are the same value and are unique to a
  subscription. SEP-3415 dedupes on the first, ChatGPT on the second.

### Any user may subscribe

`/webhooks` is for admins because it sends whole leads to a URL. These notices
carry ids, and every user may already read every lead (ADR-0012), so anyone
who may connect an agent may let it listen. An admin sees and can end
everyone's at `/api/v1/agent-events/subscriptions`; a user their own.

### Which client gets what

A client on 2026-07-28 gets all three modes. An older one gets webhooks, as
the others are not defined for it. The capability is declared in both places.

## Alternatives

- **Reuse `/webhooks`.** It would give one delivery path, but its receivers
  verify a different signature, and its payload is the lead.
- **Stream from the in-memory feed.** Faster by seconds, and it loses events
  whenever a client is away, which for an agent is most of the time.
- **Put the event's text in, for a better first prompt.** The agent is one
  `get_lead` away from it.

## Consequences

- An agent can start work when a lead does something. It still cannot approve
  its own drafts: MCP has no approve.
- Events arrive up to five seconds late on a stream and within a minute for
  the timed ones.
- The extension is in beta. Its SDK is marked experimental, and the plain
  `events` capability can go once clients stop looking for it.
- A booking that also moves the lead's stage reports `lead.booked` only.
- Not built: a page in the app listing subscriptions. The API has it.
