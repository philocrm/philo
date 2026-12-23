# Using Philo

A tour of what Philo does once it is running, and where each piece is set up
in the app. [DEPLOYMENT.md](DEPLOYMENT.md) covers getting it running, and
[EMAIL.md](EMAIL.md) covers mail. Each section links the design record that
explains the choices behind it.

Server-wide settings are under **Settings** (admins only). Anything specific
to one funnel is under **Funnel settings**, for the funnel picked in the top
bar.

## Leads, funnels and the board

Each funnel is one intake flow with its own stages, form, fields, email
templates and follow-ups. The **Board** shows a funnel's stages as columns.
The **Leads** list has one search box with operators, such as
`stage:"Interview booked" f.years>2`, and you can save a search as a view
([ADR-0022](adr/0022-lead-search-operators.md), [ADR-0024](adr/0024-saved-views-and-close-reason.md)).

- **Bulk actions**: tick leads in the list, or select everything a search
  matches (up to 200), then move, close or email them together. Philo shows
  what would happen to each lead before anything does
  ([ADR-0042](adr/0042-bulk-actions.md)).
- **Fields** (Funnel settings → Fields) are typed answers: text, number,
  date, yes/no, choice. A stage can ask for one when a lead moves in, such
  as a close reason on a won or lost stage.
- **Checklist** items are questions you answer about each lead.
- **Rules** move a lead to another stage after a time in a stage, or once
  its answers match. Each rule shows a preview of the leads it would touch
  before you save it ([ADR-0014](adr/0014-typed-fields-checklists-stage-timers.md),
  [ADR-0016](adr/0016-rules-read-answers.md)).
- **Stage emails**: a stage can keep a template that the person moving a
  lead in may choose to send, after reading it. Rules never send one.
- **Next step**: each lead can carry a date for what's owed next. The daily
  digest lists the ones that are due.
- **Reports** (top bar) show how leads move through a funnel, how long they
  wait in each stage, and where they came from
  ([ADR-0031](adr/0031-funnel-reports.md)).
- **Import leads** (Funnel settings) reads a CSV file, and **Export CSV**
  (Leads list) writes the leads you're looking at.

## Getting leads in

- **A form Philo serves.** Funnel settings → Website form builds a form page
  at `/f/{key}`. You can link to it, or paste its one-line embed script into
  your own site. It takes file uploads, shows questions conditionally, and
  carries the visitor's ad clicks through to the lead
  ([ADR-0032](adr/0032-hosted-forms.md)).
- **Your own form.** Any HTML form can post to `/api/intake/{key}`, with or
  without JavaScript (see README).
- **Repeat applicants.** A new lead whose email or phone exactly matches an
  earlier one shows a banner linking to it. It is still a new lead: nothing
  is merged.

## Talking to leads

- **Email** is two-way: replies come back onto the lead
  ([ADR-0019](adr/0019-two-way-email.md), [EMAIL.md](EMAIL.md)).
- **Telegram** and the **Message gateway** (Settings) add more channels. A
  lead's messages from every channel share one thread on the lead page
  ([ADR-0034](adr/0034-channel-drivers.md)).
- **Follow-ups** (Funnel settings → Follow-ups) are timed sequences of
  messages that start when a lead enters a stage. A sequence stops when the
  lead replies on any channel, leaves the stage, can no longer be reached,
  or someone stops it from the lead page
  ([ADR-0035](adr/0035-follow-up-sequences.md)).
- **Saved replies** (Settings) are snippets for the Desk and the lead page.

## Meetings

Funnel settings → Booking links sets up meeting types. Each type has weekly
hours, a length, a notice period, and an optional host whose CalDAV or iCal
calendar blocks busy times. Each type gets a public page at `/b/{slug}`.
Templates can include `{{booking_link.<slug>}}`, which books as that lead
without asking who they are. A booking sends calendar invites, sets the
lead's next step, and can move the lead to a stage
([ADR-0036](adr/0036-booking-links.md)).

## Your website

- **Website tracking** (Settings) gives you one script tag for your site. It
  records which pages a lead viewed before and after they applied. It sets no
  cookies, stores no IP addresses, and skips browsers that send Do Not Track
  or Global Privacy Control. Visits from people who never become leads are
  deleted after the retention period
  ([ADR-0037](adr/0037-website-activity.md)).
- **Website chat** (Settings) adds a chat button to the same sites. Chats
  land in the **Desk**, where you can see who's handling a chat and who's
  typing. A chat joins the lead once the visitor leaves contact details. An
  admin can let the AI suggest replies, or answer first and hand over to a
  person ([ADR-0038](adr/0038-live-chat-and-desk.md)).
- **Ad tracking** (Funnel settings) sends conversions back to ad platforms
  ([ADR-0015](adr/0015-conversion-tracking-integrations.md)), and **Ad opt-outs**
  (Settings) lists leads who said no.

## The lead portal

Settings → Lead portal turns it on. Each lead then has a private link, which
a template adds with `{{portal_link}}` or someone copies from the lead page.
The link stays valid for as long as you keep sending it in messages, and
issuing a new one voids the old one. On the portal the lead sees:

- their status, in words you write for each stage (stage form → Lead
  portal). The stage name itself is never shown.
- what you still need from them: fields and named files you pick for each
  stage, shown only while they're missing. Their answers go straight onto
  the lead.
- their upcoming meetings, with cancel and rebook links, plus the meeting
  types the stage offers.
- a chat, when Website chat is on, already tied to them.

The portal never shows any value you have stored about the lead
([ADR-0041](adr/0041-lead-portal.md)).

## AI

Settings → AI points Philo at any OpenAI-compatible endpoint, or at none.
The AI proposes and a person decides: summaries, field answers drawn from a
lead's messages, and reply drafts. Fields marked as excluded are never sent
([ADR-0033](adr/0033-ai-layer.md)). To rule it out for a whole deployment,
set `PHILO_AI=off`: no admin can then turn it on, and the page is gone.

## Languages

Each person picks their own language for the app. **Language for leads**
(Settings → Email & business) sets the language of the form pages, the
booking page, the chat button, the portal, and the emails Philo writes for
you. English and Spanish ship today, and any phrase a catalog lacks falls
back to English ([ADR-0040](adr/0040-translations.md)).

## Keeping it safe

- **Backups** (Settings) write the whole instance, rows and files, to a disk
  folder or an S3 bucket on a daily schedule. `philo verify` checks a backup
  file, and `philo import` restores it
  ([ADR-0039](adr/0039-operator-tooling.md), [DEPLOYMENT.md](DEPLOYMENT.md#backup)).
- **Two-step sign-in** (your Settings) takes an authenticator app or a
  passkey. An admin can require it for everyone, and `philo reset-two-step`
  helps someone who has lost theirs.
- **Audit log** (Settings) records which settings, people and keys changed
  and who changed them. It records field names, never the values.
- **Server status** (Settings) shows the version, the database, and whether
  a newer release exists. Set `PHILO_UPDATE_CHECK=off` to stop that check.

## Agents

Everything above is also in the REST API, `@philo/sdk` and the MCP server.
`GET /llms.txt` on a running instance is the agent's tour.

An agent whose app supports **MCP events** can wake up when a lead arrives,
writes back, books, changes stage, comes due or goes quiet, and leave a draft
for you to approve. Ask it to watch for what you care about. An event tells it
which lead, never what the lead wrote; it reads that with its own access
([ADR-0043](adr/0043-mcp-events.md)).

In Claude, ChatGPT and other apps with **MCP Apps**, a lead, a drafted email
and a rule preview show as a card in the chat. The email's button opens it in
Philo, where you approve it ([ADR-0044](adr/0044-mcp-apps.md)).
