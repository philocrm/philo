# 0034 — Channels: one conversation per lead, a driver per channel

- **Status:** Accepted
- **Date:** 2026-12-21
- **Amends:** [ADR-0019](0019-two-way-email.md) (messages gain a channel; the
  reply token also starts a chat)

## Context

Roadmap phase 13. ADR-0019 made email two-way: a `lead_messages` table, reply
tokens, an approval queue, an unfiled queue, sensitive-content flags and
erasure. Leads do not only write email. Close, HubSpot, Pipedrive and Kommo
all show one conversation per contact that mixes email with SMS, WhatsApp,
Telegram and web chat, and they let the same rules (approval, opt-out,
assignment) apply to every channel. Kommo goes furthest with chat apps; Close
with calling and SMS. Philo should match the conversation view and keep its
own rule that nothing reaches a lead without the business's say-so.

Channels differ in ways the core must know about, or it will offer things a
channel cannot do:

- **Identity.** Email has an address the lead typed. Telegram has a chat id
  Philo only learns when the lead writes to the bot. SMS has a phone number.
- **Who may speak first.** A Telegram bot cannot open a chat. WhatsApp may,
  but only with an approved template. Email and SMS may (SMS only with
  consent, which the hosted driver owns).
- **Reply windows.** WhatsApp and Messenger allow free text only within 24
  hours of the lead's last message.
- **Shape.** Subjects, HTML and attachments exist on some channels only.
- **Opt-out.** SMS carriers require STOP handling; chat apps have block;
  email has unsubscribe and bounces (ADR-0019's suppressions).

The open core keeps channels that need no outside approval or paid account:
email, Telegram (open Bot API) and a generic webhook a self-hoster can bridge
to any gateway. SMS, WhatsApp, Messenger and Instagram need registration or
a business account and are hosted modules (the approved core vs hosted split).

## Options considered

### One table or a table per channel

- **A table per channel.** Pro: each shape fits exactly. Con: every queue,
  timeline, search, erasure and report query unions N tables; a hosted driver
  would need core migrations.
- **`lead_messages` with a `channel` column.** Pro: drafts, approval, the
  unfiled queue, sensitive flags, erasure, reply alerts and webhooks keep
  working unchanged. Con: email-only columns (`subject`, `body_html`,
  `message_id`) are empty for chats. Chosen.

### How a driver plugs in

- **Hard-coded switch in the message service.** Pro: simplest. Con: hosted
  drivers can't be added without forking the core.
- **A `ChannelDriver` interface in `@philo/contracts`, registered at boot.**
  Pro: the hosted repo adds drivers as it adds tenancy, through the same
  boot option pattern (ADR-0030). Con: one more interface to keep stable.
  Chosen.

### How a chat finds its lead

- **Match by phone or name.** A guess; ADR-0019 already refuses guesses.
- **The lead's reply token, carried in a start link.** Telegram deep links
  (`t.me/<bot>?start=<token>`) pass a payload on the first message. Pro: the
  same rule as email (a token or nothing). Con: the lead must click a link
  the business sent first. Chosen; a chat without a token goes to the unfiled
  queue like mail without one.

## Decision

### Messages gain a channel

- `lead_messages.channel` (text, default `email`) and `external_id` (the
  provider's id for the message, for delivery reports and dedupe).
- For a chat, `from_addr` and `to_addr` hold the channel identity (a chat id,
  a phone number), `subject` is empty, `body_html` null, and `message_id` a made-up
  `<channel.external-id@philo.invalid>` so it stays unique.
- Everything that reads messages today keeps reading them: the approval
  queue, unfiled queue, sensitive flags, erasure, `lead.message` webhooks,
  contact timers and reports count every channel alike. Contact timers
  (ADR-0019) count a sent or received message on any channel as contact.

### Identities

A new table `lead_channel_identities (lead_id, channel, address, created_at,
opted_out_at)`, unique on `(channel, address)` per business. An email lead
needs none: its address is the lead's `email`. A chat identity is written
only by a driver when a token matched, or by a person filing an unfiled chat
to a lead (the same review step as unfiled mail).

### The driver interface

`ChannelDriver` in `@philo/contracts`:

- `id` (`email`, `telegram`, `webhook`, and hosted ids such as `sms`).
- `capabilities`: `subject`, `html`, `attachments` (booleans);
  `firstContact` (`any` or `lead_first`); `replyWindowHours` (null for none);
  `templates` (whether sends outside the window need a template).
- `send(message, identity)` → `{ ok, externalId }` or `{ error, retryable }`.
  The core's queue owns retries (ADR-0019's backoff), not the driver.
- `start(sink)` / `stop()` for inbound: a driver pushes normalized inbound
  messages and opt-outs to a core sink that files them by token or identity.

The core decides from `capabilities` what the PWA, SDK and MCP offer: no
compose box on a `lead_first` channel until an identity exists; no free text
outside a reply window unless a template is chosen; no subject field where
there is none. A send the driver refuses fails visibly on the message, as a
failed email does.

`ChannelDriver` joins the module interfaces list only with the owner's yes,
since that list is a licensing promise (ADR-0026); until then hosted drivers
build against it as an unlisted interface, as `ModelProvider` does.

### Who may speak first and opt-outs

- A `lead_first` channel shows "Send a link to start a chat" instead of a
  compose box. The link carries the reply token and is sent by email (as a
  draft, so the approval rules apply).
- An opt-out (`/stop` on Telegram, STOP on SMS, a block report) sets
  `opted_out_at`; the core refuses sends on that identity with
  `opted_out`. A new message from the lead after an opt-out does not clear
  it; a person can, with the timeline showing who did.

### Drivers in the open core

1. **Email** keeps the core's own path. Its sender, reply-to and reply token
   come from the funnel's address (ADR-0019) and its inbound checks (DMARC,
   forwards, auto-replies) don't fit a generic driver, so wrapping it would
   add a layer and change nothing. Instead 13.1 makes the send queue and
   inbound filing channel-aware, so every other driver uses the same queue,
   retries, approval and review steps email does.
2. **Telegram** (13.2): a bot token in settings; long polling with
   `getUpdates`, so it works on a box with no public URL. `/start <token>`
   links the chat. Text and photos/documents in; text out. `lead_first`.
3. **Webhook** (13.3): outbound POSTs a signed JSON message to the operator's
   URL; inbound is `POST /api/channels/webhook/{key}` with the same HMAC
   signature. Identity is any string the gateway uses. `any`, no window.
   Enough to bridge SMS through a self-hoster's own gateway.

### Not in this ADR

Voice calls, a shared inbox across leads (Phase 16's live desk), and per-user
channel accounts. Hosted drivers (SMS with 10DLC, WhatsApp, Messenger,
Instagram) follow this interface in the private repo.

## Consequences

- One conversation per lead across channels, with the approval and erasure
  rules already in place.
- Hosted drivers need no core migration, only the interface.
- Email-only columns stay on the table; a chat row leaves them empty.
- A Telegram chat can't start without the lead clicking a link first.

## Order of work

1. **13.0** This ADR, `channel` and `external_id` on messages, the identities
   table, `ChannelDriver` in contracts.
2. **13.1** The send queue picks a driver by channel; the inbound sink files
   by token or identity and records opt-outs. Email unchanged.
3. **13.2** Telegram driver and the start link.
4. **13.3** Webhook driver.
