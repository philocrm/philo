# 0019 — Two-way email on the lead: messages, reply tokens, IMAP intake

- **Status:** Accepted. Inbound transport and the reply token's form amended by
  [0020](0020-inbound-smtp-receiver.md): a built-in SMTP receiver on a reply
  subdomain replaces IMAP polling. The `lead.message` change and reply
  notifications made precise on 2026-12-07 (see "Changes and reply
  notifications", #144). What the reply push says amended by
  [0046](0046-push-alerts-name-no-one.md).
- **Date:** 2026-12-06
- **Amends:** [ADR-0014](0014-typed-fields-checklists-stage-timers.md)'s
  "moving sends nothing": a person moving a lead may confirm a stage email.
  A rule's move still sends nothing. DESIGN.md's "Philo does not receive
  inbound email" is replaced by this ADR. [ADR-0012](0012-several-users-with-roles.md)
  stands: every user sees every message, flagged ones included.

## Context

Philo sends two templated emails when a lead arrives, and nothing else. A
reply from the lead lands in whatever inbox the funnel's Reply-to names, and
the conversation that decides whether the lead is hired or won lives outside
the record. Recruiters work two places, `last_contact_at` only moves when
someone remembers to log a contact note, and `no_contact` rules
([ADR-0014](0014-typed-fields-checklists-stage-timers.md)) are only as good as
that memory. Issue #82 asks for real conversations on the lead's timeline.
DESIGN.md already left a door for stage-change emails (`stage_changed:<stage>`
on `email_templates`).

Constraints carried in. One business per instance. SMTP is the interface and
no provider is special (DESIGN.md, Email). Every user works every lead
(ADR-0012) and an agent acts with its user's authority
([ADR-0007](0007-agents-act-as-their-user.md)). The timeline is a log, not a
second copy of what a lead holds ([ADR-0008](0008-lead-details-and-attachments.md)).
Erasure is a hard delete that leaves nothing naming the person. An email
nobody asked for is the one failure that cannot be taken back, so the default
is silence. The scope guardrail rules out compliance record-keeping and
hardcoded PII columns.

Two calls belonged to the maintainer and were made on 2026-12-06 (ROADMAP
decisions D1 and D2): inbound content that looks sensitive is **flagged
only**, with no new permissions; and SMS, when it comes, **honors opt-outs
only**, with no consent audit trail.

## Options considered

### Where a message body lives

- **In the event payload.** Pro: no new table. Con: the timeline becomes a
  copy of everything the lead wrote, against ADR-0008 and ADR-0014's
  payload-holds-no-values rule; drafts and unmatched mail have no event to
  live in.
- **A messages table that events point at.** Pro: one place to page a
  thread, hold drafts and queue unmatched mail; erasure cascades from one
  foreign key. Con: one more table.

### How a reply finds its lead

- **Threading headers only** (`In-Reply-To`, `References` against stored
  `Message-ID`s). Pro: invisible. Con: lost on forwards and new mail, and
  some clients drop them.
- **Plus-addressing** (`Reply-To: jobs+k7q2m9xw4t@example.com`). Pro:
  survives every client, also works for a forward or a new message, and is
  how 5.5's "forward to the lead's address" works. Con: the mailbox must
  accept subaddresses (most hosted mail does) and the token shows in the
  address.
- **Sender address.** Pro: needs nothing. Con: a guess; one person can be two
  leads, and a shared family address is common.

### How mail gets in

- **Receiving SMTP** on port 25. Pro: no outside mailbox. Con: an MX record
  pointing at a self-hosted box, port 25 open, spam filtering ours to build.
  Too much to ask of one small business.
- **A provider's inbound webhook.** Pro: push, no polling. Con: every
  provider's payload differs, which makes a provider special and breaks
  "any SMTP provider works without code changes".
- **IMAP polling** of a mailbox the operator already has. Pro: works with
  any host that speaks IMAP, mirrors SMTP on the way out, reuses the
  provider's spam filter. Con: a minute of latency, and one more set of
  credentials.

## Decision

**Every email to a lead is stored as a message in its own table and shown
on the lead's timeline through events that carry only its id. Replies are
matched by a per-lead token in a plus-addressed Reply-To, then by threading
headers, and anything else waits in a review queue. Mail comes in by
polling one IMAP mailbox. A funnel can hold mail from agents, or from
everyone, for a person to approve. Stage emails send only when the person
moving the lead confirms it.**

### Messages

A `lead_messages` table: `id`, `lead_id` (null while unmatched), `pipeline_id`,
`direction` (`out` | `in`), `status` (`draft` | `queued` | `sent` | `failed` |
`received` | `unmatched`), `kind` (`composed` | `stage_email` | `ack` |
`reply` | `imported`), `from_addr`, `to_addr`, `subject` (300 characters),
`body_text` (100,000 characters), `message_id`, `in_reply_to`, `auto` (an
auto-reply or bounce), `flags` (JSON list, see Sensitive content),
`attempts`, `last_error`, `created_at`, `sent_at`, `actor`, `approved_by`,
`approved_at`. It cascades from `leads`.

- **Plain text only.** A person composes plain text; Philo sends it as
  `text/plain` with an escaped `text/html` twin. Inbound mail keeps its text
  part, or text converted from its HTML part; raw HTML is never stored or
  rendered, so an inbound message cannot inject markup into the PWA.
- **Attachments are lead attachments.** An inbound attachment becomes a
  `lead_attachments` row (ADR-0008) under the same 10 MB and quota limits,
  linked from the message. One that does not fit is dropped and the message
  says so. Unmatched mail keeps its attachments until it is assigned or
  discarded.
- **Every email to the lead is a message**, from 5.2 on: the
  acknowledgment, a stage email, a composed one. So the thread is whole and a
  reply to the acknowledgment threads like any other. The new-lead
  notification goes to the business, not the lead, and stays an
  `email_sent` event only.
- **Events.** `message_sent`, `message_received`, `message_drafted` and
  `message_failed` join the timeline, carrying `{ messageId, direction, kind }`
  and never a subject or body. `GET /leads/{id}/events` shows them in
  order with notes and stage moves; `GET /leads/{id}/messages` pages the
  thread with bodies. The change feed gains `lead.message` with the message
  id, so a webhook receiver fetches the body if it wants it. "Changes and
  reply notifications" below says when it fires and what it carries.

### Reply tokens

Each lead gets `reply_token`, 10 random base32 characters (50 bits), made
when the first email to it is sent and never reused. Every outbound message
sets `Reply-To: <local>+<token>@<domain>` from the funnel's address, and a
`Message-ID` Philo stores. An inbound message is matched by:

1. a token in any recipient address (`To`, `Cc`, `Delivered-To`), then
2. `In-Reply-To` or `References` naming a stored `Message-ID`, then
3. nothing: it goes to the review queue, with any lead whose email equals
   the sender's shown as a suggestion. Philo never files mail on a guess.

The token is not a secret from the lead or anyone they forward to; holding
it lets someone add a message to that lead's thread, which is what replying
is. It is not the lead id, so it reveals nothing and cannot be enumerated.

### Inbound by IMAP

Server settings gain an **Incoming mail** group beside the mail server:
IMAP host, port, TLS (implicit or STARTTLS, required as for SMTP), username,
write-only password, and folder (default `INBOX`). An in-process poller,
`unref`'d like the rule sweep, checks every minute and at boot with
[imapflow](https://github.com/postalsys/imapflow), parses with
[mailparser](https://github.com/nodemailer/mailparser) (both MIT, from
Nodemailer's author), files each new message, then moves it to a `Philo`
folder it creates, so the mailbox shows what was taken and nothing is read
twice. A message that fails to parse stays put and the settings screen shows
the last error. With no IMAP configured, Philo sends as today and says on
the settings screen that replies will not come back.

- **Auto-replies and bounces.** `Auto-Submitted` other than `no`, or
  `Precedence: bulk|auto_reply|list`, marks a message `auto`: it is filed but
  never moves `last_reply_at`. A delivery report naming a stored
  `Message-ID` marks that message `failed` with the report's reason.
- **No automatic replies.** Nothing Philo receives makes it send anything.
  The acknowledgment on intake stays the only automatic email to a lead.
- Only the configured folder is read; the provider's spam folder is the
  provider's.

### The funnel's address

A funnel gains `mail_address`; empty inherits a new instance-wide
`mail_address`. Conversations need one: it is the From for mail to leads and
the base of the plus-addressed Reply-To, and every funnel's address must be
delivered to the one mailbox Philo polls (an alias or a second domain on the
same mailbox). Its domain must be one the SMTP provider has verified. The
From display name is the funnel's existing `from_name`. The instance From
address stays what new-lead notifications use. Tokens are instance-wide, so
the mailbox needs no per-funnel routing. DEPLOYMENT.md documents MX, SPF,
DKIM and DMARC for the address; #82 keeps those out of scope for code.

### Contact timers

- `last_contact_at` moves to `sent_at` when a message a person or agent
  wrote is sent: `composed`, `stage_email`, and `imported` outbound mail at
  its own date. The acknowledgment still does not count (ADR-0014). A draft
  is not contact until it is sent.
- A new column `last_reply_at` moves to the date of a matched, non-`auto`
  inbound message, clamped to not after now and not before the lead's
  creation, and never backwards. It shows, sorts and filters in the lead
  list like `last_contact_at` (`noReplyOver`, in hours). Rule conditions on it
  are a later ADR, not this one.
- A sent message may set or clear the next step ([ADR-0017](0017-next-step-date.md))
  in the same write, as a contact note can.

### Stage emails (5.1)

`email_templates.trigger` takes `stage_changed:<stage id>`, an id so a
rename does not orphan it; deleting a stage deletes its template. A funnel
has at most one per stage, none seeded. They render with the same variables
and editor as the other two.

When a person moves a lead into a stage with an enabled template and the
lead has an email address, the PWA asks "Send the <stage> email?" with a
preview; the default button is **Don't send**. The move call takes
`sendEmail: true` to send; without it nothing goes. MCP's `move_lead_stage` gains
`send_email`, default false. A rule's move never sends. Where the funnel
holds mail for approval (below), a stage email an agent asks for becomes a
draft like any other. Until 5.2 the send uses the existing retry path and records
`email_sent`; from 5.2 it is a `stage_email` message.

### Approve before send

A funnel setting `approval`: `off` (default), `agents` or `everyone`. A
message that needs approval is saved as a `draft` and leaves only when a
person approves it in the PWA. Approving sends it.

- **Who is an agent:** a request made with an API key or a third-party OAuth
  client. **Who approves:** a signed-in person through the first-party
  client, never an API key or connector. This narrows what an agent can do
  only where the operator turned it on; it reuses the split the server
  already makes between the PWA's scope and the MCP scope, so it adds no
  role and no per-lead permission.
- In `everyone` mode a person's own compose is a draft too, and any other
  user, or the same user on a second look, approves it. Philo does not
  require a second person; a two-person rule is a compliance workflow.
- Drafts can be edited and discarded by any user. A draft list
  (`GET /messages?status=draft`) shows what is waiting, across funnels.
- MCP gains `get_lead_thread`, `draft_message` (always a draft),
  `send_message` (sends now where the funnel allows it, else saves a draft
  and says so), `update_draft` and `discard_draft`. There is no MCP approve.
  An agent "sends an approved draft" by drafting; a person's approval is the
  send.

### The review queue

Unmatched messages are `lead_messages` rows with no lead. Any user can
assign one to a lead (it becomes `received`, its event is written, and the
lead's timers move) or discard it. Unassigned rows older than 30 days are
deleted by the poller. Assigning teaches nothing: the next unmatched mail
from that sender is queued again unless it carries the token.

### Importing and forwarding (5.5)

Forwarding a thread to `<local>+<token>@<domain>` files it on that lead: the
forwarded parts are split by the client's forward markers where they parse,
else kept as one `imported` message. A `.eml` upload on the lead does the
same. Imported mail keeps its own dates, so it sorts into the timeline where
it happened, and it moves `last_contact_at` and `last_reply_at` by its own
dates and direction (outbound when the sender is a funnel address or a
user's email).

### Changes and reply notifications

Amended 2026-12-07 (#144): the first build stored replies without telling
anyone.

- **`lead.message`** is published once, after the commit, for each message
  that becomes `received` or `sent` on a lead: a reply filed by the
  receiver, each message an import or forward stores, a queued message
  assigned to a lead, and an outgoing message once the server accepts it.
  A duplicate, mail left in the review queue, a draft, a queued or failed
  send, and a lead in the spam quarantine publish nothing.
- **It carries metadata only:** `data.leadId` and `data.message` with
  `id`, `direction`, `kind`, `status`, `auto` and `at` (when it was sent or
  received). No subject, body, address or contact detail, so a webhook
  receiver reads the thread through the API if it needs them. It does not
  carry the lead either.
- **`lead.updated` follows** in the same places, with the lead as it now
  stands, so a consumer that mirrors lead fields picks up a moved
  `last_reply_at` or `last_contact_at` or a new attachment.
- **The actor** is the message's own: whoever wrote or approved an outgoing
  message, the person who forwarded, uploaded or assigned mail, and
  `system` for a reply the receiver filed by itself.
- **A webhook with no event list receives every type**, as before, so such
  webhooks start receiving `lead.message`. The release notes say so.
- **Reply notifications.** A reply the receiver files by itself (actor
  `system`, kind `reply`, not an auto-reply) posts a "Reply received"
  notification through push and the in-app live stream, to the same users
  and under the same access rules as the new-lead notification. It names
  the lead as that notification does, and never the subject or body. Mail
  a person forwarded, uploaded or assigned notifies nobody, because that
  person already knows. There is no email channel for it: the operator's
  mailbox may be where the reply came from.

### Sensitive content (D1: flag only)

On receipt, a message is scanned for text that looks like a national id
number or a date of birth, and for image or PDF attachments. A hit adds
`sensitive` to its `flags` with the reasons (`id_number`, `birth_date`,
`document`), and the PWA marks the message. That is all: nothing is
redacted, nothing is hidden from any user (ADR-0012), and no new permission
exists. Redacting would destroy what an operator may need and ADR-0008
lets them keep. The scan stores no extracted value anywhere, adds no
column, and reads no field definition, so the PII guardrail holds: it labels
what arrived, it does not collect it. Philo does no OCR, so a licence photo
is flagged only as "a document arrived", not recognised.

### Erasure

Deleting a lead cascades its messages, their events and their attachments,
and also deletes unmatched queue rows whose sender equals the lead's email,
so a lead asking to be forgotten is not kept in the queue. Sends waiting to
retry and drafts go with the lead. Mail in the polled mailbox, including the
`Philo` folder, is the operator's mailbox and out of reach, as a webhook
receiver's copy is; the docs say so.

### SMS (D2: opt-outs only)

Not built here and not scheduled. When it is, its ADR follows this one's
message model, and it honors STOP and HELP: STOP marks the lead opted out
and blocks further texts, HELP replies with the business name. It keeps no
consent audit trail; that is the operator's record, as consent for ad
measurement already is (ADR-0015).

## Consequences

- Conversations, contact timers and rules finally agree: sending through
  Philo is contact, and the lead's reply is on the record without a step.
- One more mailbox credential to configure, and a minute of latency on
  replies. A provider's inbound webhook could feed the same filing code
  later as a second transport; that would be a new ADR, because it makes a
  provider special.
- A mailbox without subaddressing can still thread by headers, but forwards
  and new mail go to the queue. The docs name this.
- Message bodies sit in SQLite beside everything else and are covered by the
  same backups and the same erasure.
- An agent's authority is narrowed only where an operator chose approval.
  Revisit if a deployment needs per-user send rights; that is roles, and
  ADR-0012's territory.
- Revisit the sensitive scan if operators find the flags noisy or useless;
  dropping it changes no data.
