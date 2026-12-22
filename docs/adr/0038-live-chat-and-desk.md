# 0038 — Live chat and the desk

- **Status:** Accepted
- **Date:** 2026-12-22
- **Builds on:** [ADR-0034](0034-channels.md) (channels and drivers),
  [ADR-0037](0037-website-activity.md) (the visitor id),
  [ADR-0033](0033-ai-layer.md) (the model connection)
- **Keeps:** [ADR-0012](0012-several-users-with-roles.md) (no lead owners)

## Context

Roadmap phase 17. Phase 13 gave Philo one conversation per lead across
email, Telegram and a gateway. Phase 16 gave it a visitor id on the
operator's own site. The missing piece is the one most small-business CRMs
sell first: a chat bubble on the website, answered from a shared inbox.
Intercom, Crisp, HubSpot and Kommo all do this. Their common shape:

- The bubble works before the visitor says who they are. Most chats start
  anonymous, and most anonymous chats never turn into a lead.
- One inbox lists every open conversation on every channel, with who is
  looking at which, typing indicators, saved replies and internal notes.
- An AI agent can answer first and hand off to a person.

Three of Philo's existing rules shape the answer:

- Nothing reaches a lead without the business's say-so (ADR-0019,
  ADR-0034). Live chat is the case where waiting for approval defeats the
  purpose, so the say-so has to be a setting, not a per-message click.
- No lead owners (ADR-0012). A desk needs "I've got this one" so two people
  don't answer at once, but that must not become ownership of the lead.
- No hardcoded PII columns. A chat that never becomes a lead should not keep
  what the visitor typed forever.

## Options considered

### Where an anonymous chat lives

- **A lead per chat.** Every bubble click makes a lead. Simple, but it
  floods the board with "Visitor 4821" rows that never answer, and it keeps
  their words under the lead retention rules instead of a short expiry.
- **Its own table until there is a lead (chosen).** `web_chats` holds the
  conversation while it is anonymous. When the visitor leaves contact
  details, or their visitor id is already joined to a lead (ADR-0037), the
  chat attaches to that lead: its messages move into `lead_messages` on the
  `webchat` channel and the conversation carries on there. Unattached chats
  expire.

### How the widget talks to the server

- **WebSocket.** Two-way and fast, but a second transport beside the SSE
  stream the PWA already uses, and proxies in front of self-hosted installs
  often need extra setup for it.
- **SSE down, POST up (chosen).** The widget opens an event stream for its
  chat and posts messages and typing signals. It reuses the stream slots,
  limits and proxy guidance Philo already has.

### Claims

- **Assign the lead.** Breaks ADR-0012.
- **A claim on the conversation (chosen).** A person claims an open
  conversation; others see the claim and can still read and write. A claim
  ends when the person releases it, the conversation closes, or after 30
  minutes without a message from the claimant.

## Decision

### The web chat channel

- A new core driver, `webchat`, registered beside email and Telegram.
  Capabilities: no subject, HTML or attachments yet, `firstContact:
  lead_first`, no reply window. It sends by publishing to the chat's stream.
  A visitor who has left the page gets the message the next time they open
  the bubble. Files and an email copy for a visitor who left are later work.
- The widget is `GET /chat.js`, added to the page by the same snippet as
  `/t.js` (one script tag can load both). It is plain JavaScript in a shadow
  root, with no framework. It uses the visitor id from ADR-0037 when there is
  one, and otherwise its own random id. Without website tracking it still
  works.
- Settings: `chat.enabled`, `chat.origins` (default: the tracking origins),
  `chat.greeting`, `chat.ask_contact` (`never`, `before`, `after_first`),
  `chat.retention_days` (default 7), `chat.answer_policy`.
- Public routes, all limited per caller and checked against `chat.origins`:
  `POST /api/chat` starts a chat and returns a chat token, which is a secret
  held in the widget and stored only as a hash. Every other call sends it in
  the `x-philo-chat` header, never in the path, so it stays out of access
  logs: `GET /api/chat/events` is the stream, and `POST /api/chat/messages`,
  `/typing`, `/contact` and `/close` carry the rest. A token works only from
  the site its chat started on.

### Attaching to a lead

- A chat attaches when the visitor sends contact details through the widget
  (name plus email or phone), or when its visitor id is already joined to a
  lead. Contact details always create a new lead in the default funnel, with
  source `Web chat`. They are never matched to an existing lead by email or
  phone, because anyone can type someone else's address, and matching would
  put a stranger's words on that lead. The repeat-lead hint (phase 8) shows
  the people who may be the same.
- Attaching moves the anonymous messages into `lead_messages` with channel
  `webchat`, in order, and writes one `chat_started` timeline event.
- An anonymous chat with no message for `chat.retention_days` is deleted
  with its messages by the hourly upkeep job. An attached chat follows the
  lead.

### The desk

- A PWA screen listing open conversations on every channel:
  - leads whose latest message is inbound and unanswered;
  - open web chats, anonymous or not;
  - newest activity first, with channel, wait time and claim.
- Presence and typing are in memory, per process: who has the desk open and
  who is typing where. They are hints, never stored. A hosted multi-process
  deployment loses some of them across processes. That is acceptable for
  hints, and the hosted repository may replace them later.
- Claims: `conversation_claims` (one row per lead or chat, the user, the
  time). `POST .../claim` and `.../release`. A claim is shown to everyone and
  stops nobody.
- Saved replies: `saved_replies` (title, body template rendered like a stage
  email), shared by everyone, edited by admins.
- Internal notes in a conversation are the lead's existing notes, shown
  inline. An anonymous chat can't take notes until it attaches.
- Alerts: a new web chat, or a reply in a claimed conversation, notifies in
  the app and by push. These alerts reuse the new-lead and reply paths.

### Answer policy and the AI first responder

- `chat.answer_policy` is one of `people` (default), `ai_draft` or
  `ai_live`. Other channels keep their approval rules from ADR-0034.
- `ai_draft` proposes a reply in the desk for a person to send.
- `ai_live` answers in the chat by itself, only on the web chat channel,
  and only when the AI layer is configured. It answers from:
  - the operator's notes for the AI (`chat.ai_notes`; funnels have no
    description to answer from);
  - the operator's saved replies;
  - booking links (ADR-0036).
  It never sends anything outside the chat. It hands off to a person (by
  claim alert, with a message saying someone will reply) when:
  - the visitor asks for one;
  - it isn't sure;
  - the chat runs past a set number of turns;
  - the visitor sends a file (the widget takes no files yet, so this waits
    for attachments).
  Built in 17.3: six AI answers per chat, then a hand-off. Once a person
  replies or the AI hands off, the AI stays out of that chat
  (`web_chats.ai_paused`), and it never answers a claimed chat.
- Fields marked "Not sent to AI" (ADR-0033) stay out of every prompt.

### Order of work

1. **17.1** Web chat: tables, driver, public routes, widget, settings,
   attaching, expiry.
2. **17.2** The desk: list, claims, presence and typing, saved replies,
   alerts.
3. **17.3** Answer policy: AI drafts, then AI live with hand-off.

## Consequences

- A business can talk to website visitors without a third-party chat
  vendor, and every chat that matters ends up on the lead with the rest of
  its conversation.
- Chats that go nowhere are deleted after a week by default, which keeps
  the promise behind ADR-0037's anonymous-visit expiry.
- Live AI replies are the first place Philo sends a message without a
  person's click. This is bounded to the web chat, to a setting an admin
  turns on, and to sources the operator wrote.
- Presence and typing are best-effort in a multi-process deployment.
- Hosted modules can add more on the same driver and claims: voice and
  video, a managed agent trained on the site, and analytics across sites.
