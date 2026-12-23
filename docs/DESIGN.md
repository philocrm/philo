# Philo MVP Design

- **Status:** Accepted (kickoff session, 2026-07-28)
- **Scope:** MVP — lead intake, lead management, user-definable funnel, PWA
  push, customizable email, agent-usable MCP surface

This document captures the decisions made in the kickoff design session and,
just as importantly, the ones consciously deferred. Contested calls have full
rationale in [docs/adr/](adr/). The scope guardrail and naming table live in
[AGENTS.md](../AGENTS.md) and are not repeated here.

## Product definition

Philo is a self-hosted, open-source CRM deployed as **one instance per
business**. The open-source build is single-tenant; tenancy is a provider
that it fills with one fixed business, and database and file storage are
backends ([ADR-0027](adr/0027-tenancy-provider-and-backends.md)). The MVP serves driver
recruiting pre-screening at a small trucking company; a later sales-CRM use
case (a consulting practice) constrains generality but is not built for.

Philo is **agent-usable from day one**: MCP is a first-class API surface, not
a bolt-on.

## Stack

Full rationale: [ADR-0001](adr/0001-typescript-node-over-rust.md),
[ADR-0002](adr/0002-sqlite-over-postgres.md).

| Layer | Choice |
|---|---|
| Runtime | Node.js (current LTS), TypeScript |
| HTTP framework | Hono |
| Database | SQLite via better-sqlite3, Drizzle ORM + drizzle-kit migrations |
| Search | SQLite FTS5 (vectors deferred; upgrade path is sqlite-vec) |
| Frontend | Vite + React PWA, a client of the API through `@philo/sdk` |
| SDK | `@philo/sdk`: typed API client plus OIDC/PKCE helpers, no runtime dependencies |
| Email | Nodemailer over SMTP (provider-agnostic; Resend via SMTP in docs) |
| Push | Web Push (VAPID) with Declarative Web Push payloads |
| MCP | `@modelcontextprotocol/server` (SDK v2), streamable HTTP, revisions 2026-07-28 and 2025-11-25; a client of the API through `@philo/sdk` |
| Identity | Built-in OIDC IdP (authorization code + PKCE), replaceable by an external OIDC provider |
| Container | Single Docker image, `ghcr.io/philocrm/philo` |

## Architecture

A headless server, an SDK that tracks it, and two clients of the SDK —
[ADR-0006](adr/0006-headless-server-sdk-clients.md):

```
  human ──▶ PWA (apps/web) ─────┐
                                ├──▶ @philo/sdk ──▶ ┌──────────────────────────────┐
  agent ──▶ MCP (apps/mcp) ─────┘    bearer token   │ headless server              │
                                                    │  /api/v1/*   REST            │──▶ service layer ──▶ SQLite
  form POST ───────────────────────────────────────▶│  /api/intake/{form_key}      │        │            (PHILO_DATA_DIR)
                                                    │  /oauth/*    OIDC IdP + its  │        └─▶ SMTP, Web Push
  sign-in (browser redirect) ──────────────────────▶│              dialogs         │
                                                    └──────────────────────────────┘
```

- **The server is headless.** It serves the API, form intake, and the IdP —
  whose sign-in, consent and first-boot setup pages are, with the static email
  template preview frame (`/api/email-preview`, which holds no data and needs
  its own Content-Security-Policy), the only HTML it renders. It serves no UI
  files.
- **The SDK is the only way a client reaches the API.** A response shape and
  the SDK type that mirrors it change in the same PR.
- **The PWA and MCP are clients on equal footing** with any third-party
  integration. MCP holds no credential and no data: it forwards each caller's
  token to the API, which decides what the caller may do.
- **One container by default.** `apps/standalone` hosts the server, the MCP
  app and the built PWA on one origin, and is what the image runs. Each can
  also be deployed apart — `PHILO_APP_URL` and `PHILO_MCP_URL` say where.

- All state lives under `PHILO_DATA_DIR` (default `/data` in the container):
  the SQLite database, which also holds the auto-generated secrets (VAPID keys,
  the IdP's id_token signing key; ADR-0029), and attachment bytes under
  `files/` (ADR-0027). **Backup = copy that directory**, database before
  `files/`. With `PHILO_DB=postgres` the database is in Postgres instead, and
  with `PHILO_STORAGE=s3` the files are in a bucket (ADR-0027).
- Install story: `docker run -d -p 3000:3000 -v philo-data:/data
  -e PHILO_PUBLIC_BASE_URL=https://philo.example.com ghcr.io/philocrm/philo`
- Configuration philosophy: env vars for what the process needs before it can
  serve (`PHILO_PORT`, `PHILO_DATA_DIR`, `PHILO_PUBLIC_BASE_URL`,
  `PHILO_TRUSTED_PROXY`); the DB `settings` table for everything else
  (SMTP config, sender identity, business name), editable in the UI. Secrets
  that Philo can generate itself are generated, persisted in the data dir, and
  never asked of the operator.
- **`PHILO_TRUSTED_PROXY` is how rate limits learn who the caller is.** Philo's
  limits — login, first-boot setup, form intake — key on the socket's peer
  address, and behind the TLS-terminating proxy of the install story above that
  is one address for the whole deployment: every caller shares one budget, so
  one flood spends everyone's. Set it to `true` and the caller comes from
  `X-Forwarded-For` instead. Default `false`: read no header at all.
  - The rule is **the rightmost public entry, and only when the socket's peer is
    itself private.** Each hop appends the address it saw, so an attacker's
    injected entries sit left of what the proxy wrote and the right-to-left walk
    never reaches them. A count of trusted hops is the other common design and
    it is worse: an operator who miscounts by one lets an attacker pad the header
    until the entry the count selects is one they wrote. There is no equivalent
    mistake available here.
  - **`true` requires that only the proxy can reach the port.** The private-peer
    condition is what enforces it — publish on `127.0.0.1:3000:3000` or a private
    network, and a caller who reaches the app directly is throttled on their own
    address because their peer address is public.
  - Failure directions are all over-restrictive, never permissive: a public proxy
    (a CDN whose egress addresses are public) collapses to the proxy rather than
    the visitor, and anything unparseable or absent falls back to the peer.

## Data model

Full rationale for the generality decision:
[ADR-0003](adr/0003-lead-entity-with-json-fields.md).

### Core tables

- **`leads`** — hardcoded universal columns: `id`, `name`, `email`, `phone`,
  `source`, `form_id`, `current_stage_id`, `is_spam`, `created_at`,
  `updated_at`; plus **`fields` (JSON)** holding the raw intake payload's
  non-reserved keys. `fields` is the intake record and stays read-only;
  typed values live beside it in **`field_values` (JSON object)**, keyed by
  the funnel's field definitions and filled from intake answers where a
  definition names them; **`field_issues` (JSON list)** holds the keys whose
  answer did not fit its type, cleared when someone writes that key
  ([ADR-0014](adr/0014-typed-fields-checklists-stage-timers.md));
  **`checklist` (JSON object)** holds screening results by item key,
  `{result: pass | flag | unknown, answer, at, by}`, not searched; the
  overall result (`flag`, `pass`, `pending`, or `none` for a funnel with no
  items) is derived from the funnel's current items on every read, never
  stored; **`attribution` (JSON object)** holds where the lead came from,
  captured once at intake and never changed: UTM tags, the referrer's host,
  the landing path and platform click ids, first touch only, `{}` for a lead
  entered by hand or submitted without them; not searched
  ([ADR-0018](adr/0018-lead-attribution.md)); **`details` (JSON)** holds what users and agents add
  as the lead moves through the funnel, sensitive data included
  ([ADR-0008](adr/0008-lead-details-and-attachments.md)). Two timers
  ([ADR-0014](adr/0014-typed-fields-checklists-stage-timers.md)):
  `stage_entered_at`, set with every insert and stage change, and
  `last_contact_at`, moved forward by a note logged as a contact (`call`,
  `email`, `text`, `meeting`), which may be backdated, and by an email sent
  from Philo; and `last_reply_at`, moved forward by a matched inbound email
  that is not an auto-reply ([ADR-0019](adr/0019-two-way-email.md)).
  `reply_token`, unique, is the local part of the lead's reply address,
  made on first use. A next step
  ([ADR-0017](adr/0017-next-step-date.md)): `next_step_at`, local wall-clock
  text in the instance's time zone (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`), and
  `next_step_note` (200 characters), both null when nothing is owed. Any user
  sets or clears it, also from a contact note in the same write; Philo never
  clears it by itself. Whether it is due or overdue is computed on read
  against the `schedule.timezone` setting (default UTC), never stored.
- **`lead_attachments`** — files on a lead: metadata (`id`, `lead_id`,
  `filename`, `content_type`, `size`, `sha256`, `blob_key`, `created_at`,
  `actor`) in SQLite; the bytes in the blob store under `blob_key` (ADR-0027),
  the filesystem under `PHILO_DATA_DIR/files/` by default. Bytes stored before
  ADR-0027 sit in `lead_attachment_blobs` (and `held_attachments.data`) until a
  boot-time move carries them over, checked against `sha256`. A row's bytes are
  stored before it commits; when it goes, by any delete or cascade, a trigger
  queues its key in `blob_deletions`, and the bytes are deleted right after,
  with a minute sweep behind it and an hourly sweep for bytes no row names. 10 MB per
  file, with operator-set totals per lead and per instance, and two upload
  bodies buffered at a time; downloads always served as attachments. Not
  accepted at intake.
- **`lead_events`** — append-only unified timeline: `id`, `lead_id`, `type`
  (`created` | `stage_changed` | `note_added` | `email_sent` |
  `details_changed` | `fields_changed` | `checklist_updated` | `attachment_added` |
  `attachment_removed` | `next_step_changed` | `message_sent` |
  `message_failed` | `message_received` | `message_drafted`), `payload`
  (JSON), `actor` (user/API key/OAuth client/form/rule), `created_at`. Written in the same
  transaction as the mutation it records. Events are a log, never the source
  of truth — nothing replays them; on disagreement the lead row wins.
- **`lead_messages`** — the lead's email thread
  ([ADR-0019](adr/0019-two-way-email.md)): `id`, `lead_id` (cascades; null
  while an inbound message waits in the review queue), `direction` (`out` |
  `in`), `status` (`draft` | `queued` | `sent` | `failed` | `received` | `unmatched`),
  `kind` (`composed` | `stage_email` | `reply` | `imported`), `from_addr`, `to_addr`,
  `subject`, `body_text`, `body_html` (outbound template HTML only; inbound
  HTML is never kept), `message_id` (unique: ours, or the sender's, so a
  redelivery is not filed twice), `in_reply_to`, `auto` (an auto-reply or
  bulk mail), `flags` (JSON list: `unverified`, `unsplit`, `sensitive` with
  `id_number` / `birth_date` / `document`), `attempts`,
  `next_attempt_at`, `last_error`, `actor`, `approved_by` and `approved_at`
  (who approved a draft), `created_at`, `sent_at`. It is also the outbound queue: a send is a row
  first and an SMTP call second, so retries survive a restart. No funnel
  column, because a lead can change funnels; the sender comes from the
  lead's funnel at queue time.
- **`held_attachments`** — files on review-queue mail (5.5): `id`,
  `message_id` (cascades from `lead_messages`), `filename`, `content_type`,
  `size`, `data`, `created_at`. They count toward the instance's attachment
  total, the queue as a whole holds at most one lead's allowance, and
  assigning the message turns them into lead attachments.
- **`pipelines`** — a **funnel**: one per intake flow
  ([ADR-0009](adr/0009-multiple-funnels.md)). Seeded with one Default row;
  more are created in settings, each born with the default stages, both
  templates and an intake form. Carries the funnel-scoped sender overrides
  `from_name`, `from_address`, `reply_to` and `notify_recipients` (empty inherits the
  instance's), and `approval` (`off` | `agents` | `everyone`, ADR-0019). The lowest-numbered funnel is the default, which every call
  that names no funnel acts on.
- **`funnel_fields`** — a funnel's typed field definitions (ADR-0014): `id`,
  `pipeline_id`, `key` and `type` (`text` | `number` | `date` | `boolean` |
  `select` | `multi_select`), both fixed once created, `label`, `options`
  (JSON, choices only), `intake_keys` (JSON: form keys that fill it, first
  answered wins), `position`, `created_at`. Up to 100 per funnel. Deleting one
  keeps the values on leads; they show as extras until cleared. Nothing is
  shipped: every definition is the operator's, so no PII column is hardcoded.
- **`funnel_checklist_items`** — a funnel's screening checklist (ADR-0014):
  `id`, `pipeline_id`, `key` (fixed once created), `question`, `position`,
  `created_at`. Up to 100 per funnel; none seeded. Deleting one keeps the
  results on leads, shown apart. A working aid, not a compliance record: no
  sign-off, lock or retention rule.
- **`stage_rules`** — a funnel's stage rules (ADR-0014, ADR-0016): `id`,
  `pipeline_id`, `from_stage_id`, `condition` (`time_in_stage` |
  `no_contact`, or null), `hours` (1 to 8,760, null with `condition`),
  `answers` (JSON list of up to 10 conditions on field values and checklist
  results), `visit_path` (a path prefix the lead must have viewed on the
  operator's site since entering the stage, `/` for any page, or null —
  ADR-0037), `to_stage_id`,
  `enabled`, `created_at`, `actor`. Up to 20 per funnel. A rule tests a time
  condition, answers, a visit, or any mix. Created disabled and enabled only against a
  preview's count; an in-process sweep every minute moves due leads as
  `rule:<id>`. Enabling a rule with no time condition that would close a loop
  of such rules is refused (`409 rule_cycle`). A stage a rule names will not
  delete (`409 stage_in_use`), nor will a field or select option it names
  (`409 field_in_use`), nor a checklist item (`409 checklist_item_in_use`).
- **`stages`** — `id`, `pipeline_id`, `name`, `position`, `is_terminal`,
  `ask_field_id` (the field the PWA asks for when a person moves a lead in, ADR-0024).
  User-definable in the app: create, rename, reorder, delete-if-empty.
  Transitions are unrestricted — any stage to any stage. First boot seeds
  `New → Contacted → Qualified → Closed` (terminal), renamed in-app to the
  operator's real funnel.
- **`intake_forms`** — `id`, `name`, `form_key` (unguessable slug),
  `allowed_origins`, `pipeline_id` (the funnel a submission is filed into;
  null means the default), `created_at`.
- **`email_templates`** — `id`, `pipeline_id`, `trigger` (`new_lead_notify` |
  `new_lead_ack` | `stage_changed:<stage id>`), `subject`, `body`,
  `text_body` (null: the text part is made from the HTML, #175), `enabled`,
  `updated_at`. One per trigger per funnel. The pair is seeded with every
  funnel; a stage email is created by saving one, and goes with its stage
  ([ADR-0019](adr/0019-two-way-email.md)).
- **`webhooks`** — `id`, `url`, `pipeline_id` (null: every funnel), `events`
  (JSON list of change types; empty: all), `secret`, `auth_header_name` and
  `auth_header_value` (both null: none —
  [ADR-0011](adr/0011-webhook-auth-header.md)), `actor`, `created_at`,
  and the last delivery's `last_attempt_at`, `last_status`, `last_error`
  ([ADR-0010](adr/0010-change-feed-and-webhooks.md)).
- **`agent_events`** — `id` (the cursor), `event_id`, `name`, `lead_id`,
  `funnel_id`, `actor`, `data` (JSON: ids, times, flags), `occurred_at`. Kept
  seven days ([ADR-0043](adr/0043-mcp-events.md)).
- **`agent_event_subscriptions`** — an agent's webhook: `key`, `user_id`,
  `actor`, `name`, `arguments`, `url`, `secret` (and the one it replaced, for ten
  minutes), `position` in the log, `expires_at` (a day at most) and how
  delivery is going (ADR-0043).
- **`conversion_sends`** — `connection_id`, `lead_id` (both cascade),
  `event_name`, `sent_at` (null: in flight), `created_at`; primary key on the
  first three. What each ad-platform connection already reported
  ([ADR-0023](adr/0023-conversions-send-once-opt-outs.md)).
- **`conversion_suppressions`** — `id`, `kind` (`email` | `phone`), `hash`
  (SHA-256 hex), `actor`, `created_at`; unique on kind and hash. The ad opt-out
  list: hashes only, no link to a lead (ADR-0023).
- **`saved_views`** — `id`, `name`, `query` (the lead list's search box
  text, never parsed by the server), `sort`, `sort_order`, `owner_id` (null:
  shared; cascades), `created_by` (set null), `created_at`, `updated_at`
  ([ADR-0024](adr/0024-saved-views-and-close-reason.md)).
- **`users`** — `id`, `email`, `password_hash`, `name`, `external_subject`,
  `role` (`user` | `admin`; null is no access), `role_confirmed_at`,
  `disabled_at` ([ADR-0012](adr/0012-several-users-with-roles.md)),
  `follow_up_digest` (default on: whether the daily follow-up digest reaches
  them, [ADR-0017](adr/0017-next-step-date.md)).
- **`account_links`** — one-time invite and password-reset links into the
  built-in IdP: `id`, `user_id`, `purpose` (`invite` | `reset`), `token_hash`,
  `expires_at`, `created_by`, `used_at`. Hashed, single-use; an invite lasts 7
  days, a reset 24 hours. Using a link, or changing a password, voids the
  account's other pending links by expiring them. An account is `invited`
  while it has an invite and has used no link of either purpose.
- **`push_subscriptions`**, **`api_keys`**, **`oauth_clients`**,
  **`authorization_codes`**, **`access_tokens`**, **`refresh_tokens`**,
  **`settings`** — supporting tables per the sections below. (`sessions` is a
  leftover of the cookie era and unused — ADR-0006.)

### Entity decisions

- A driver applicant **is a Lead**. No Contact/Application/Deal split — with
  one business per instance that split is ceremony. If the sales use case
  ever needs one-person-many-deals, that is the moment to introduce it.
- Current stage is a mutable `current_stage_id` column (fast queries); stage
  history comes from `lead_events` (cheap history, no event sourcing).
- **No `assigned_to`** on leads: every user works every lead in every funnel
  ([ADR-0012](adr/0012-several-users-with-roles.md)); a small team that trusts
  each other with the whole funnel has no use for an owner yet.
- Duplicate handling is a short intake dedupe window only — a reapplicant
  months later is a **new lead**, never auto-merged. A repeat inside the
  window whose lead has since been deleted is filed again.
- **Repeat applicants** (roadmap phase 8): a lead names the other leads with
  the same email (exact, as stored lowercased) or the same phone number (its
  last ten digits, at least seven; `leads.phone_key`), newest first, at most
  10, leaving out quarantined leads. Only `GET /leads/{id}` sends them, as
  `related`, and the PWA shows a banner on the lead. It is a hint: nothing is
  merged, linked or copied, and a reapplicant is still a new lead. No fuzzy
  matching on names: a wrong hint costs a glance, a wrong merge costs a
  record.

### Erasure

`DELETE /api/v1/leads/{id}` is a hard delete, open to any user's credential
(ADR-0007, ADR-0012) — an erasure request does not wait for an admin. `lead_events`, `lead_messages`, `lead_attachments` and `lead_attachment_blobs`
cascade from `leads`, the attachments' bytes are deleted from the blob store
as soon as the delete commits (ADR-0027; in an S3 bucket with versioning on,
older versions stay until the operator's lifecycle rule expires them), review-queue mail from the lead's address is deleted
with it, and `leads_fts_delete` drops the search row. Nothing is
written in its place — a timeline entry or tombstone that named the person
would keep the thing that was asked to go; the server log gets the id and the
actor only. No soft delete, undo window, bulk delete or retention schedule.

Copies already sent out are not reached: a CSV export (see CSV import and export) is a file Philo no longer controls, and a webhook receiver (ADR-0010) holds
whatever lead events it was delivered, details included. Deleting sends
`lead.deleted` so a receiver can drop its own copy, and a delivery still
waiting to retry is dropped rather than re-sending the deleted lead. The same
holds for ad platforms (ADR-0015): conversions waiting to send or retry are
dropped, and what a platform already received, hashed, stays with it. The
lead's send records go with it; an entry it put on the ad opt-out list stays,
since it holds only hashes and exists to outlive the lead (ADR-0023).

Gone from the tables is not gone from the file. Three things, all of them
needed (measured: drop any one and the deleted values can still be read out of
the file with `grep`):

- **`PRAGMA secure_delete = ON`** for every connection, so freed pages and
  freed space inside pages are zeroed. This also covers a removed attachment
  or an overwritten detail.
- **FTS5 `secure-delete`** on `leads_fts` (migration 0009). FTS5 normally
  deletes by appending a marker, so the cancelled tokens survive in older
  index segments that are never freed for `secure_delete` to zero.
- **`PRAGMA wal_checkpoint(TRUNCATE)`** after the delete. The old page images
  stay in the WAL until a checkpoint writes the zeroed pages over the file and
  empties it; SQLite's automatic checkpoints never empty it. A reader holding
  the WAL (an online backup) makes it return busy without waiting, and it is
  retried every 30 seconds until it completes, and again at every boot.

Cost, measured on 5,000 leads with a 256 KB file on every tenth: deleting a
lead went from 0.16 ms to 0.75 ms; updating a lead (which rewrites its search
row) from about 0.05 ms to 0.24 ms; inserts unchanged. Negligible at a
single business's scale, so it is always on rather than an option.

On Postgres (ADR-0027) the search row is the `leads.search` column, so it goes
with the lead. What Postgres keeps of a deleted row in its own files, its WAL
and its backups is not Philo's to scrub: autovacuum reclaims dead rows, and
the operator's WAL archiving and backup retention decide how long old copies
last.

A database written before this was on has free space that was never zeroed,
holding values earlier edits overwrote. The boot that applies migration 0009
merges the search index and then runs a one-time `VACUUM`, which rebuilds the
file without it. Backups taken before a deletion still hold the lead —
DEPLOYMENT.md (Backup).

## Intake endpoint

`POST /api/intake/{form_key}` — accepts both `application/json` and
`application/x-www-form-urlencoded` (a plain no-JS HTML form works).

- **One URL per funnel.** Every funnel is born with its own intake form, so a
  website needs only the form's URL to file into the right funnel — no funnel
  field in the payload. The app shows each funnel's URL with a copyable sample
  form; `GET /api/v1/funnels` lists every form's `intakeUrl`.
- **Identification, not authentication.** The form POSTs from a visitor's
  browser, so any embedded secret is public. The unguessable `form_key`
  routes and is revocable (leak it → rotate it). Server-side proxying with a
  real secret is a documented upgrade, not a requirement.
- **Field mapping: convention over configuration.** Reserved names — `name`
  (or `first_name` + `last_name`), `email`, `phone` — map to columns;
  everything else lands untouched in `fields` JSON. A renamed or added form
  field can never drop a submission. Only validation: at least one of email
  or phone, else 422.
- **Attribution** ([ADR-0018](adr/0018-lead-attribution.md)): the fixed keys
  `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`,
  `_referrer` (reduced to its host), `_landing_page` (reduced to its path) and
  the click ids `fbclid`, `gclid`, `gbraid`, `wbraid`, `ttclid` and
  `li_fat_id` are copied, cleaned and capped, into `leads.attribution`. A
  value that does not fit is dropped from it, never a reason to refuse the
  lead, and every key stays in `fields` as sent. The lead list filters by
  `utmSource`, `utmMedium` and `utmCampaign`, exact and ignoring case.
  The PWA offers these and every other lead-list filter as operators in one
  search box, parsed into the same query parameters
  ([ADR-0022](adr/0022-lead-search-operators.md)), and keeps searches as
  saved views, personal or shared, shown as tabs above the list
  ([ADR-0024](adr/0024-saved-views-and-close-reason.md)).
  Philo cannot see the landing page, so the website captures these.
- **Spam:** hidden honeypot field (`_hp`) + per-caller rate limit (in-process;
  single instance) + request size cap. Honeypot hits are **accepted with
  `is_spam = true`** — the same `201` and the same body a real submission gets,
  so bots learn nothing — but no notifications and no acknowledgment email, and
  visible in a spam view with a "not spam" action that promotes the lead and
  fires the pipeline. No silent drops. (Kickoff wrote "normal 200" here; what
  mattered was that the answer be indistinguishable, and every accepted
  submission creates a lead, so `201` is the one answer both cases give.)
- **CORS:** per-form `allowed_origins` allowlist, echoed on preflight.
  Understood to be browser etiquette, not security — the rate limit and
  honeypot carry the load.
- **Idempotency:** hash of `form_key` + normalized payload; an identical
  submission within ~10 minutes returns the original lead's response and
  fires nothing twice.
- **Forms Philo serves** ([ADR-0032](adr/0032-hosted-forms.md)): a form
  with a definition gets a page at `/f/{form_key}` and an embed script at
  `/f/{form_key}/embed.js`. Posts to it are read against its questions
  (multipart, with files, up to 5 files of 10 MB), answers to hidden
  questions are dropped, required ones are checked, and a post without a
  fresh signed timing token from the page is quarantined as spam.
- On accepted non-spam lead: create lead + `created` event, send both
  emails, send push — each downstream failure is logged, never blocks the
  201 to the form.

## Channels

ADR-0034, roadmap phase 13. Every message to or from a lead is a row in
`lead_messages`, whatever carried it; `channel` says which (`email` by
default) and `external_id` holds the provider's id. A chat lead's identity on
a channel lives in `lead_channel_identities` (unique per channel and address),
written only when a reply token matched or a person filed the chat from the
review queue. `channels/inbound.ts` files a driver's inbound the same way as
mail: token, then identity, else the review queue; an opt-out sets
`opted_out_at` and writes `channel_opt_out`. The send queue hands a chat
message to the business's driver (`channels/registry.ts`) and fails it at once
when there is no driver, the identity opted out or no longer points at the
lead, or the driver calls its refusal final. Email keeps its own path.

Telegram (13.2, `channels/telegram.ts`): an admin pastes a @BotFather token
in Settings → Telegram; Philo checks it with `getMe` and keeps it write-only.
The driver long-polls `getUpdates`, so the server needs no public address,
and only reads private chats. `/start <reply token>` links the chat to the
lead; `/stop` or blocking the bot opts out. Text goes both ways; a photo or
document is noted in the message, not kept. A lead page shows "Get a start
link" (`https://t.me/<bot>?start=<token>`) until the lead is on Telegram,
then a box to write there. A 403 from Telegram fails the message at once; a
429 or 5xx is retried.

The message gateway (13.3, `channels/webhook.ts`, channel id `webhook`): an
admin sets the gateway's URL in Settings → Message gateway and gets a signing
secret once. Each outgoing message is POSTed as
`{ "type": "message", "id", "to", "text" }` with `X-Philo-Timestamp` and
`X-Philo-Signature` (HMAC-SHA256 over `<timestamp>.<body>`, as webhooks,
ADR-0010) through the webhook sender's address guard; a 2xx is sent, a 4xx
other than 408 or 429 fails at once, anything else is retried. The gateway
POSTs `{ "type": "message", "from", "text", "id", "token"? }` or
`{ "type": "opt_out", "from" }` to `/api/channels/webhook/<key>`, signed the
same way within five minutes; anything else answers 404. The business may
open a conversation here, so a person can set a lead's address on the
gateway (a phone number, say) from the lead page.

## Follow-up sequences

ADR-0035, roadmap phase 14. A stage may have one sequence
(`stage_sequences`, `sequence_steps`): up to 10 steps, each a delay, a
channel, a plain-text subject and body rendered like a stage email, and a
send mode (`draft` by default, or `send`; a funnel that holds mail holds
steps too). `sequences/runs.ts` starts a run (`lead_sequence_runs`) in the
same transaction that puts a lead in the stage (creation, a move, a spam
promotion; not an import) and stops the lead's other run with
`stage_changed`. `sequences/runner.ts` checks due runs every minute per
business. Before each step it stops the run when the lead replied on any
channel since the run began, is spam, left the stage, or cannot be reached on
the step's channel; with business hours it waits for Monday to Friday, 9:00 to
17:00 in the business's time zone. A step is claimed before it is composed,
then queued through `composeMessage` with actor `sequence:<stage id>`, so the
ordinary queue, approval and channel rules apply. The timeline records
`sequence_started`, `sequence_step` and `sequence_stopped`. Saving a sequence
renders every step for the sample lead first, and turning one off stops its
runs at once.

In the PWA (14.2), Funnel settings → Follow-ups edits one stage's sequence at a
time (wait, channel, subject for email, message, "Send on its own") with a
preview per step; a lead page shows its latest run with a "Stop follow-ups"
button, and the timeline labels each step.

## Booking links

ADR-0036, roadmap phase 15. A meeting type (`booking_types`) belongs to a
funnel and has a slug, a length, a buffer, a minimum notice, a horizon, weekly
windows on the business's clock (`availability`, weekday to `HH:MM-HH:MM`),
a location, an optional host, an optional stage to move to, and a write-only
CalDAV URL (used from 15.3). `bookings/availability.ts` cuts the windows into
meetings and drops what is too soon or clashes, with the buffer, with booked
meetings of the same type or the same host. `/b/{slug}` (`bookings/public.ts`,
`page.ts`) is a public page with no JavaScript needed: days, then a day's
times in the visitor's zone (one nonce script asks the browser once), then
name and email, or nothing when the link carries the lead's reply token
(`?t=`). It shares the form page's token timing and honeypot, and limits
bookings per caller. Booking re-checks the slot in the transaction that takes
it, files a new lead in the type's funnel or matches the newest non-spam lead
with that email, sets the next step to the meeting (ADR-0017), moves to the
type's stage within the same funnel, and writes `booking_created`. Then
`bookings/notify.ts` emails the lead and the host a confirmation with an
iCalendar `REQUEST` (`bookings/ics.ts`) and a cancel link `/b/cancel/{token}`.
Cancelling, from that link or by a person, writes `booking_cancelled`, clears
the next step if it is still the meeting, and sends a `CANCEL`. Templates may
use `{{booking_link.<slug>}}`, the lead's own link, in stage emails and
sequence steps. In the PWA, funnel settings have a "Booking links" section
(meeting types with weekly hours, one line per day), and the lead page shows a
"Meetings" panel with the lead's meetings, a cancel button for upcoming ones,
and their own links to copy. The panel is hidden when there are no types and
no meetings.

A meeting type may name a calendar to check (`bookings/caldav.ts`, 15.3).
Philo sends a CalDAV `free-busy-query` REPORT, where the server expands
recurrences. If the answer has no free/busy, it reads the URL as an iCalendar
feed (a calendar app's private address) and expands DAILY and WEEKLY rules
itself, with EXDATE and moved occurrences. Credentials ride in the URL and go
out as Basic auth; the URL is write-only. Requests use the webhook address
guard (link-local and metadata addresses refused, no redirects), a 5-second
timeout and a 2 MB cap. Answers are kept a minute. A calendar that cannot be
read is logged by host only and leaves bookings open rather than closing them.

## Website activity

ADR-0037, roadmap phase 16. `GET /t.js` (`tracking/script.ts`) is one script
for the operator's site. It fills ADR-0018's attribution keys and the visitor
id `_vid` into forms that post to Philo and into links to Philo's form pages,
and, when the browser does not send Global Privacy Control or Do Not Track,
sends a page view per page to `POST /api/t` (text/plain JSON, so
`sendBeacon` needs no preflight). The visitor id is random and lives in the
site's own `localStorage`; there are no cookies. `data-consent="wait"` holds
everything until the site calls `philo('consent')`.

`tracking/public.ts` accepts page views only when tracking is on and the
`Origin` is in `tracking.origins`, drops any sent with `Sec-GPC: 1` or
`DNT: 1`, and limits callers. `tracking/service.ts` keeps the path (no query),
the referrer's host and the first page's UTM tags and click ids, never the IP,
user agent or title. Page views less than 30 minutes apart share a
`site_visits` row; at most 100 page views per visit are kept. A visitor id
joins to a lead (`site_visitors`) when intake gets a `_vid`, or when a page
view carries `philo_t`, the lead's reply token, which `{{track_link "url"}}`
adds to a link in a stage email or follow-up step. Joining claims the
visitor's anonymous visits too. An hourly job deletes anonymous visits idle
past `tracking.retention_days` (default 30). A lead's visits go with the lead.

A new visit by a known lead (not one held as spam) writes `site_visited` on
its timeline and publishes `lead.visited`. The first such visit in 24 hours
carries `alert`, and `tracking/alerts.ts` turns it into a "back on site"
notification, in the app and by push to the devices that get new leads. The
lead page lists the lead's visits with the pages viewed in each.

Visits are conditions too. A stage rule's `visit_path` moves a lead once
they view a page under that path after entering the stage, and counts as a
wait for the loop check. A follow-up step's `wait_for_visit` holds the step,
once due, until the lead starts a visit after the run's last step (or its
start). The runner looks again every five minutes, and a reply or leaving
the stage still stops the run.

Funnel reports read visits as touches. A UTM or platform breakdown takes a
`model`: `lead` (default) reads the attribution the lead arrived with, and
`first_touch`, `last_touch` and `linear` read the lead's visits that started
before it was created. `linear` splits each lead evenly across them, so its
counts are fractions. A lead with no visits counts as it arrived.

## Website chat

ADR-0038. `/chat.js` puts a chat button on the business's site; it talks to
the public `/api/chat` routes from the sites an admin lists (or the tracking
sites), with a per-chat token kept in the visitor's browser and stored hashed
(`web_chats.token_hash`). While the visitor is anonymous the chat lives in
`web_chats` and `web_chat_messages`, and anonymous chats are deleted after
`chat.retention_days` of quiet. When the visitor leaves a name and an email
or phone, a new lead is created in the default funnel (never matched to an
existing one by email, so nobody can join someone else's lead), the chat's
public id becomes the lead's `webchat` channel identity, and its messages
move into `lead_messages`. A visitor already joined to a lead by website
tracking is attached at once. From then on the chat is one more channel:
inbound goes through the channel inbound path, and replies are queued
messages with the funnel's approval rules. Live updates are server-sent
events out and POSTs in, through an in-memory hub per business; presence and
typing are never stored.

### The desk

The desk lists every open conversation: leads whose newest message is
inbound, and open web chats (a lead with an open chat shows as the chat).
`conversation_claims` holds one claim per lead or chat; a claim is shown to
everyone, stops nobody, and lapses 30 minutes after the claimant's last
message, so a reply on the chat or lead route refreshes it. Closing a chat
drops its claim. Who has the desk open and who is typing are in memory
(`desk/hub.ts`), never stored. `saved_replies` are templates rendered like a
stage email; for an anonymous chat the name reads "there" and the other
details come out empty. A new chat
alerts everyone in the app and by push; a later message in an anonymous chat
pushes to whoever claimed it.

The answer policy (`chat.answer_policy`, 17.3) is `people`, `ai_draft` or
`ai_live`. `src/chat/ai.ts` builds the prompt from the business name, the
admin's `chat.ai_notes`, saved replies, enabled booking links and the last
30 chat lines, and never from a lead's fields. The model answers JSON
`{ reply, handoff }`. `ai_draft` only proposes at the desk (`POST
/chats/{id}/suggest`). `ai_live` answers after each visitor message unless the
chat is claimed or `web_chats.ai_paused`; it hands off (a set message, push to
everyone, `ai_paused` on) when the visitor asks for a person, the model hands
off or fails to say anything, or after six AI answers. A person's reply sets
`ai_paused` too, so the AI never talks over people. Its messages carry actor
`ai:chat`; on a chat joined to a lead they go through the lead's approval rules.

## Backups

ADR-0039. A backup is the export archive (`src/transfer/archive.ts`, format
2, which ends with an `end` line counting what came before, so a cut-short
file is refused). `src/db/snapshot.ts` reads one consistent view without
holding up writers: a second read-only SQLite connection in a read
transaction, or a `REPEATABLE READ, READ ONLY` Postgres transaction.
`holdFileDeletes` keeps file bytes in place while it runs. `src/backups/`
writes the archive to a temp file, reads it back with `verifyArchive`, hands
it to the target (`PHILO_BACKUP_DIR`, or the file bucket under `backups/`),
prunes to `backup.keep`, and records `backup.last`. The schedule checks every
five minutes and starts one a day from the admin's local hour on
(`backup.scheduled_on` holds the day); a failure alerts admins.
Restore is `philo import` into a fresh instance.

Upgrades (18.2): `src/db/upgrade.ts` refuses a database whose newest applied
migration is newer than this build's journal, and on SQLite copies the file
to `pre-upgrade/` before migrating. `GET /settings/status` reports version,
backends, migrations, the last backup, job heartbeats (`tenancy/jobs.ts`
records each pass) and the daily release check (`src/update-check.ts`).

Audit log (18.4): `src/audit/service.ts` `auditMiddleware` runs after the role
guard in `app.ts` and writes an `audit_events` row for each 2xx change to an
admin route, a person's API keys, and lead exports: account, credential,
method + route pattern, the record from the path, and the body's top-level
field names (never values). `GET /audit` reads it; a daily job prunes rows
older than 365 days.

Translations (ADR-0040): the PWA's words live in `apps/web/src/i18n/`, one
English catalog (the source and the type) and a partial catalog per other
language, read with `useT(area)` / `translate(area, key)`; plurals and slots
are `Intl`. Each person's language is `users.language` (null follows the
browser); the business's lead language is the `business.lead_language`
setting. `test/i18n.test.tsx` fails on words typed into a translated screen.

Two-step sign-in (18.3): `src/auth/totp.ts` (RFC 6238) and
`src/auth/second-factor.ts` (`totp_factors`, `recovery_codes`,
`auth.require_second_factor`). After a right password the dialog
(`oauth/routes.ts`) answers with a code step, or a set-up step when required,
carrying a ticket from `oauth/second-step.ts`: a JWT signed with the OIDC key,
ten minutes, bound to the client. Own factor under `/account/second-factor`;
admins reset one with `DELETE /users/{id}/second-factor` or
`philo reset-two-step <email>`. Passkeys: `src/auth/webauthn.ts` checks
WebAuthn answers on `node:crypto` (SPKI keys from the browser; ML-DSA keys,
offered first, from the authenticator data by a fixed prefix, ADR-0045);
`src/auth/passkeys.ts` keeps `passkeys` rows and one-use challenges in
memory. The dialog's code step offers "Use a passkey", and its sign-in page
"Sign in with a passkey" (`POST /oauth/passkey/options`).

## AI layer

ADR-0033. Off by default. An admin points the instance at any
OpenAI-compatible chat-completions endpoint (`ai.base_url`, `ai.model`, a
write-only `ai.api_key` cleared when the URL changes, `ai.daily_limit`) under
Settings → AI, with a test button. `src/ai/client.ts` is one `fetch`, no
redirects, 60-second timeout; `src/ai/service.ts` `callModel` enforces on/off,
one call at a time per person, and the daily limit (business-time-zone days),
and logs each call to `ai_requests` with counts and outcome only, pruned after
90 days. A request carries one lead, never a field marked `aiExcluded`.
Everything a model writes is a proposal a person accepts. A hosted module may
supply its own `ModelProvider` (`@philo/contracts`). `PHILO_AI=off` locks all of
it off for the deployment: `callModel` answers `ai_locked` before anything else,
`/settings/ai` answers 409, and the PWA drops the page and the chat's AI choices.

Lead brief (12.1): `src/ai/context.ts` builds one lead's context (name,
funnel, stage, dates, whether it has an email or phone but not the
addresses, typed fields and form answers not marked `aiExcluded`, checklist,
then notes, stage moves and sent or received email newest first, within 24,000
characters) and its hash. `POST /ai/leads/{id}/brief` stores the answer in
`ai_briefs` with that hash; `GET` reports it `stale` when the hash differs.
The PWA shows the panel only while AI is on.

Reply drafts (12.2): `POST /ai/leads/{id}/reply` gives the model the lead's
context, the business name, the asking person's name and an optional
instruction, asks for JSON `{subject, body}`, and saves it through
`composeMessage` as a draft with actor `ai:<user id>`, whatever the funnel's
approval setting. A person approves it as any draft (ADR-0019). Reports count
`ai:` moves with agents.

Field suggestions (12.3): `POST /ai/leads/{id}/fields` lists the lead's empty,
not-excluded fields with their types and choices, and asks for JSON
suggestions each with a `quote`. A suggestion is kept only when its quote is
found in the context the model was given and its value passes the same
`checkValue` (or the intake coercion) a person's value does. The PWA's "Use"
puts it in the field's input; the person still saves.

Plain-language search (12.4): `POST /ai/search` gets the search syntax, the
funnel's stage, form, field and checklist names, and today's date, never a
lead. It answers `{ query }` in the search box's own syntax. The PWA parses
it with the same resolver as typed text, shows it as chips, and runs it only
when the person picks "Use this search"; a part the list can't search keeps
that button off.

Next step (12.5): `POST /ai/leads/{id}/next-step` reads the same lead context
and today's date in the business's zone, and answers `{ suggestion }`: an
`at` the next-step update would take, from today to 90 days out, a note cut to
200 characters, and a one-sentence reason, or null when nothing is owed. The
PWA's "Suggest with AI" fills the next-step form; the person saves it.

## CSV import and export

Roadmap phase 9. A file in, a file out; no sync, no mapping screen to keep.

- **Export** is `GET /api/v1/leads/export`. It takes the lead list's own
  filters, with no paging, and answers one `text/csv` file of at most 10,000
  leads (more is a 400 `too_many_leads`: narrow the query). It is open to any
  user, as every read is (ADR-0012). The columns are the lead's own (id,
  dates, funnel, stage, contact, next step, attribution), then one
  `field:<key>` column per typed field, then `details` and `intake` as JSON.
  A cell a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab or
  return first) is written with a leading `'`, except a plain number or phone
  number. **An exported file is out of erasure's reach**, as a webhook
  receiver's copy is: deleting the lead later does not touch it.
- **Import** is `POST /api/v1/funnels/{id}/import` with a `text/csv` body,
  admin-only because it files many leads at once. At most 2 MB and 2,000
  rows. Each row goes through `createLead`, as a lead filed through the API:
  no acknowledgement or notification email goes out (there was no
  submission), and the timeline's `created` event says `via: import`.
  Webhooks and the change feed hear `lead.created` for each.
- **Columns** are read as intake reads a form, so there is no mapping screen:
  `name`, `email` and `phone` (one of the last two required), `source`
  (default "CSV import"), `stage` (a stage name in this funnel; default the
  first stage) and `created_at` (an ISO time, or a day in the business time
  zone; not in the future, so historical leads keep their dates for reports).
  `field:<key>` fills that typed field, read the way intake reads an answer.
  Every other column is an intake key: it lands in the lead's intake answers
  and fills whichever typed field lists it, as a form's would. The columns an
  export writes and the server owns (id, timers, attribution, `details`) are
  ignored, so an export imports back.
- **All or nothing.** Every row is checked first; if any row is wrong, no
  lead is filed and the answer (422 `invalid_rows`) lists each row and why.
  `?dryRun=true` runs the checks alone. Rows are not matched against existing
  leads: a reapplicant is a new lead, as at intake.

## Notifications

Full rationale: [ADR-0004](adr/0004-push-best-effort-email-guaranteed.md).

- **Push is the fast path; email is the guaranteed path.** Push is
  best-effort by design; the new-lead notification email (already MVP scope)
  is the channel that must always work. No PWA-independent third channel in
  MVP (ntfy/webhook deferred).
- Standard Web Push protocol via the `web-push` library. **VAPID keys
  auto-generate at first boot** into the data dir — zero operator setup.
- **Payloads use the Declarative Web Push JSON format.** iOS 18.4+ renders
  them with no service worker (the reliable path); other browsers fall
  through to the service worker, which parses the same JSON.
- **A push names no one** ([ADR-0046](adr/0046-push-alerts-name-no-one.md)).
  It says what happened, plus a one-use token that the service worker trades
  at `POST /api/push/alert` (`src/push/details.ts`) for the name and contact
  details. Without an answer the plain alert shows.
- iOS constraint (verified 2026-07): push works **only** for Home Screen web
  apps; iOS 26 opens any Home-Screen-added site as a web app by default; EU
  iOS has no PWA push at all (DMA) — a docs footnote for self-hosters.
  The PWA ships an install-helper screen (detect iOS Safari, walk through
  Add to Home Screen, request permission from a tap).
- Subscriptions stored in `push_subscriptions`; pruned on 404/410. A new lead
  goes to every subscription of an account that has access (ADR-0012).
  A password change, a used reset link and deactivation delete every
  subscription the account holds, in the write that revokes its grants: a
  device needs no credential to keep receiving leads, so one registered with
  a stolen token would otherwise outlive it. The person's own browsers
  register again on their next signed-in load.
  Each row is an outbound request to a URL a signed-in user chose, so rows
  are capped per account and per instance, at most a few sends are open at
  once across all leads, and each send has a hard deadline.
- **In-app fallback.** The push service is the browser vendor's choice, and
  some browsers grant notification permission with none to subscribe to
  (Brave with Google's push messaging off, de-Googled Chromium). When
  `pushManager.subscribe()` refuses, the toggle switches to in-app
  notifications instead: while Philo is open, the app holds
  `GET /api/v1/push/live` — Server-Sent Events, read with `fetch` because
  `EventSource` cannot send the bearer token — and shows each lead through
  the service worker. The stream is fed by the same lead-created hook as
  email and push, so it fires for exactly the same leads, and carries the
  whole alert, details included: the stream is signed in. In memory (one process per
  instance); the server ends each stream after 15 minutes so the client
  reconnects with a current credential. A browser with a working
  subscription never opens it.
- **Triggers: a new lead, and a reply.** A reply the mail receiver files
  onto a lead by itself, other than an auto-reply, posts "Reply from <name>"
  through push (the name fetched, as above) and the in-app stream to the same users, never with the
  mail's subject or words (ADR-0019). No stage-transition push — the person
  moving the card is the person who'd be notified.
- **The daily follow-up digest** ([ADR-0017](adr/0017-next-step-date.md)) is
  the one other trigger. Once a day at `schedule.digest_hour` (default 8) in
  the `schedule.timezone` zone, every user with access who has not turned it
  off on their account gets the non-spam leads whose next step is due,
  overdue first: one email each (up to 50 listed, fixed text, not a
  template) and one push that opens `/follow-ups`. Nothing goes out on a day
  with nothing due. An in-process minute sweep sends it; the local date it
  last went out is stored in `settings` before sending, so a restart never
  sends twice and a missed hour is made up the same day. Best-effort on both
  channels: a failed digest is not resent, because the Follow-ups tab and its
  overdue badge show the same list.

## Changes and webhooks

Full rationale: [ADR-0010](adr/0010-change-feed-and-webhooks.md).

- **One in-process change feed.** Every route that commits a change publishes
  one event after the commit: `lead.created`, `lead.updated`,
  `lead.stage_changed` (with the stage it left), `lead.deleted` (the id
  only — see Erasure), `funnel.changed`, and `lead.message` when an email
  is received or sent on a lead (its id and metadata only, never the
  subject, body or addresses, followed by `lead.updated` — ADR-0019),
  and `lead.visited` when a known lead starts a new visit on the
  operator's site (the visit's landing path and referrer host — ADR-0037).
  Quarantined leads publish nothing.
  An entrypoint that embeds the server can listen in process too:
  `bootServer` returns the feed as `changes`, listen-only, and `ChangeEvent`
  is exported from `@philo/server`.
  Every event names its `actor` in the timeline's words — `user:<id>`,
  `api_key:<id>`, `oauth:<client_id>`, `form:<form_key>` for an intake
  submission, `rule:<id>` for a stage-timer rule's move (ADR-0014), or
  `system` for a reply the mail receiver filed by itself; a lead
  promoted out of spam names whoever promoted it. A receiver
  that writes back uses it to skip its own changes, and an integration to tell
  a person from an agent.
- **The PWA stays current.** `GET /api/v1/events` (optional `?funnel=`) streams
  the feed as SSE, read with `fetch` like `/push/live`. The board, the lead list
  and an open lead refetch what an event touches.
- **An open PWA learns of a new build.** The build stamps one content hash into
  `index.html` and `/build.json`. An open page compares the two on load, every
  five minutes and when its tab comes back, and shows a banner with a Reload
  button when they differ. It compares the web app's build rather than
  `/version`, so an upgrade that changed only the server asks nobody to reload.
  It never reloads by itself: someone may be halfway through a note.
- **Webhooks** carry the same events to a URL, scoped to one funnel or all of
  them and to chosen types. Each POST is signed — `X-Philo-Signature:
  sha256=HMAC(secret, "<timestamp>.<body>")` — with a secret shown once at
  creation. A receiver that authenticates by a fixed key instead can also be
  sent one header of the registration's choosing, such as
  `Authorization: Bearer …` — set at creation or later, listed by name only
  ([ADR-0011](adr/0011-webhook-auth-header.md)). A failure is retried twice
  (10 s, 60 s), each retry carrying the lead as it then stands — and none at
  all once the lead or the registration is gone. Delivery is best-effort and
  in memory, so a receiver that must not miss a change reconciles against the
  API.
- These are an integration surface, not a third notification channel: email
  stays the guaranteed path for a new lead (ADR-0004).

## Conversion tracking

Full rationale: [ADR-0015](adr/0015-conversion-tracking-integrations.md);
send-once, the opt-out list and `contactFields` in
[ADR-0023](adr/0023-conversions-send-once-opt-outs.md).

- **A third consumer of the change feed**, in `packages/server/src/conversions`.
  A funnel's admin adds a connection to an ad platform account
  (`/funnels/{id}/conversions`), lists the stages to report, and turns it on.
  Each lead entering a listed stage, by any actor including a rule, becomes one
  conversion, gathered for 5 seconds per connection and sent in a batch.
- **Once per lead, connection and event.** `conversion_sends` records
  `(connection_id, lead_id, event_name)`: claimed when the conversion is
  queued, stamped `sent_at` when it went, released when it finally fails or is
  dropped (and at boot, for claims still unsent). A lead re-entering a stage, or
  a second stage with the same event name, sends nothing. The event id is
  stable: `philo-<lead id>-<16 hex of sha256("<connection id>:<event name>")>`.
  Turning a connection on, back on, or adding a stage never backfills.
- **The opt-out list** (`conversion_suppressions`, instance-wide): SHA-256 of
  the email (core normalization plus the Gmail rule, always) or of the phone's
  E.164 digits, with no link to a lead, so an entry outlives it. Checked first
  for every connection, before consent, and again before each send and retry;
  a match sends nothing at all. Anyone signed in adds (`POST
  /conversions/suppressions` with `email`, `phone` + optional `countryCode`, or
  `leadId`); admins list and remove. A local-format phone is hashed with each
  `phoneCountryCode` the connections use.
- **What may be read is fixed in the core** (`dispatch.ts`), not by adapters or
  settings: the platform's own ids from the intake keys the connection names,
  or else built by the adapter from a click id in `attribution` (Meta's `fbc`
  from `fbclid` and the time the lead was filed, ADR-0018),
  SHA-256 hashes of `leads.email` (trimmed, lowercased) and `leads.phone` (E.164
  digits; a number without `+` gets the connection's country code, or is not
  sent), each only if the connection's `contactFields` lists it, a hash of a per-instance salt and the lead id as the external id, and
  the consent answer if a consent key is named. Names, `details`, typed field
  values, checklist answers, attachments, IP addresses and user agents are never
  sent. By default a lead without an id the platform issued is skipped.
- **Delivery** follows webhooks: a failure is retried twice (10 s, 60 s) unless
  the adapter says it is permanent, a retry is dropped once the lead is deleted
  or the conversion is past the platform's maximum age, and nothing survives a
  restart. The last outcome and counts since boot are on the connection.
- **Credentials** are stored as-is in `conversion_connections.secret`, written
  by admins and never answered back, and cleared when the account in `config`
  changes.
- **Providers are code.** Meta (`meta.ts`): `config` is `{ datasetId,
  testEventCode }`, `secret` is `{ accessToken }`, ids are `lead_id` (15–17
  digits) and `fbc`. Events go to `graph.facebook.com/<META_GRAPH_VERSION>/<dataset>/events`
  with `action_source: "system_generated"` and `custom_data: { event_source:
  "crm", lead_event_source: "Philo" }`, up to 1,000 per batch, at most 7 days
  old. Test sends a `PhiloTest` event when a test code is set, and otherwise
  checks the token can read the dataset.
- **Google** (`google.ts`, [ADR-0021](adr/0021-google-ads-conversions.md)):
  `config` is `{ customerId, loginCustomerId, auth }` (10-digit Google Ads ids,
  dashes dropped; `auth` is `service_account` until the hosted sign-in, 2.5),
  `secret` takes `{ serviceAccountKey }`, the key file's JSON, and keeps only
  its `client_email` and `private_key` (RSA, PKCS #8); the connection answers
  the email as `credentialLabel`. Each `stageEvents` entry must name a
  conversion action ID. Ids are `gclid`, `wbraid`, `gbraid` (one per event, in
  that order), from intake keys or `attribution`. Philo signs an RS256 JWT for
  the `datamanager` scope, trades it at `oauth2.googleapis.com/token`, and
  keeps the access token in memory until 5 minutes before it expires. Events
  go to `datamanager.googleapis.com/<DATA_MANAGER_VERSION>/events:ingest`
  with one destination per conversion action, `encoding: "HEX"`,
  `eventSource: "OTHER"`, `transactionId` = the event id, hashes of the email
  (Gmail dots and `+suffix` dropped) and the phone (E.164 with the `+`), and
  `consent.adUserData` granted when a consent key is set. Up to 2,000 per
  batch, at most 90 days old. A batch refused with 400 is resent one event at
  a time. Test is a `validateOnly` call to each listed conversion action, or
  only a sign-in when none is listed.
- **Sign in with Google** (`google-signin.ts`, 2.5): with `auth: "oauth"`,
  `config.clientId` names the operator's own OAuth client (Web application)
  and `secret` starts as `{ clientSecret }`. `POST /funnels/{id}/conversions/
  {connectionId}/google/authorize` (admin) answers Google's consent URL
  (datamanager plus `openid email`, offline access, `prompt=consent`, PKCE
  S256) and the `redirectUri`, `PHILO_PUBLIC_BASE_URL` +
  `/conversions/google/callback`. The state lives in memory for 10 minutes,
  single use. The callback, outside the API and without a Philo credential,
  trades the code, stores `{ clientSecret, refreshToken, account }` (account
  from the ID token, shown as `credentialLabel`) and redirects to the PWA's
  `/funnel/tracking?google=<connected|denied|expired|changed|failed>`. A
  connection without a refresh token cannot be turned on (`canSend`).
  Credentials dropped by a PATCH or a delete are revoked at
  `oauth2.googleapis.com/revoke`, best effort. `accountOf` is the customer ID,
  the auth kind and the client ID, so changing any of them clears the secret.
- **The PWA** puts it under Funnel settings, Ad tracking: connect with a
  dataset ID and token, tick the stages to report and name their events, set
  the intake keys for Meta's ids, and turn it on through a confirm that says
  what will be shared. It shows the last outcome and the counts, and a Test
  button. The token field never shows the saved value. Email and Phone boxes
  choose `contactFields`. Server settings, Ad opt-outs lists the opt-out list
  (admins); a lead's page has a "Don't share with ad platforms" button
  (everyone).
- **Erasure** drops what is waiting for a deleted lead. What a platform already
  received stays there; none of these APIs can take an event back.

## Email

- **SMTP is the interface; Resend is a provider.** Nodemailer over SMTP
  configured in the settings UI (host/port/credentials or URL, sender
  identity, reply-to), with a test-send button. Quick-start docs walk
  through Resend (`smtp.resend.com`); any SMTP provider works without code
  changes. SPF/DKIM/domain verification is provider-side — a docs section.
- **Replies come back to Philo** when it receives
  ([ADR-0019](adr/0019-two-way-email.md),
  [ADR-0020](adr/0020-inbound-smtp-receiver.md)). With `PHILO_SMTP_LISTEN`
  set and a **reply domain** saved in the email settings, the
  acknowledgment, stage emails and composed emails set
  `Reply-To: <reply_token>@<reply domain>`; otherwise they set the configured
  business address as before. The receiver (smtp-server, mailparser,
  mailauth; in process, off by default) accepts only `inbox@` and token
  addresses that name a lead, refusing the rest with 550 at RCPT; caps
  connections (10, half per connecting address), messages per connecting
  address per hour (30, IPv6 by /64), unmatched queue (40) and size (25 MB);
  answers 250 only after the message is committed, 451 on a write failure.
  Matching: the token, then `In-Reply-To`/`References` against stored
  Message-IDs, else the review queue. A matched message writes
  `message_received` and moves `last_reply_at` (not for auto-replies);
  attachments become lead attachments under ADR-0008's limits. DMARC
  failures are filed with an `unverified` flag, as is mail from a business
  address that does not pass DMARC, which is never imported as a staff
  forward (only a pass is trusted). The review queue
  (`GET /messages/unmatched`, `POST /messages/{id}/assign`,
  `DELETE /messages/{id}`, any user) keeps mail 30 days, with its
  attachments in `held_attachments` until it is assigned
  (`GET /messages/{id}/attachments/{attachmentId}` downloads one).
  **Importing (5.5):** mail to a token from one of the business's addresses
  (users' emails, the settings' From and Reply-to, funnels' reply-to), and
  not failing DMARC, is a forward: `inbound/forward.ts` splits it at
  Gmail/Apple/Outlook/Thunderbird markers into `imported` messages with their
  own author and date, outbound when the author is the business's. Their
  events are dated when the mail happened; outbound moves `last_contact_at`,
  inbound `last_reply_at`, only for dates after the lead's creation. Parts
  without a Message-ID get a stable synthetic one, so a second forward is a
  duplicate. The forwarder's own text becomes a note; an unsplittable forward
  is one inbound `imported` message flagged `unsplit` that moves no clock.
  `POST /leads/{id}/messages/import` takes a raw .eml (attachment upload
  limits) through the same path.
  **Sensitive flags (5.6, D1):** `inbound/sensitive.ts` scans inbound text
  line by line for an SSN-shaped number or a labelled id number, a labelled
  birth date, and attachments that are PDFs or photo-sized images, and adds
  `sensitive` plus the reasons to `flags`. A label only: no value is stored,
  nothing is hidden or redacted, no permission exists (ADR-0012).
- **Templates live in the DB**, editable in the UI and via MCP. Engine:
  **Handlebars** (HTML-escaping by default). Variables: `{{lead.name}}`,
  `{{lead.email}}`, `{{lead.phone}}`, `{{lead.source}}`,
  `{{lead.fields.*}}`, `{{business.name}}`, `{{funnel.name}}`,
  `{{lead_url}}`. Each funnel has its own notify + ack pair, seeded with it.
- **Every template email is `multipart/alternative`** (#175): `text/plain`
  then `text/html`, as a composed message is. The text part is made from
  the rendered HTML (whitespace collapsed, "- " list items, links as
  `label (url)`), unless the template has its own `text_body`, rendered
  with the same variables and not escaped. One that renders blank falls
  back to the made text. The editor's Plain text tab previews it and can
  start an override from the body's source. A stage email's preview hash
  covers both parts. The SMTP settings test sends both parts too.
- **Instance-wide vs funnel-scoped** ([ADR-0009](adr/0009-multiple-funnels.md)).
  The SMTP server and credentials and the business name are the instance's.
  A funnel may override the From display name, the From address (#157; the
  provider must allow sending as it), the reply-to, and who receives the
  new-lead notification (default: every active admin, ADR-0012). The
  instance From address is still what makes email "configured".
- **Triggers: lead creation** (notify owner + acknowledge submitter), and
  **stage emails a person sends** ([ADR-0019](adr/0019-two-way-email.md)).
  A funnel may keep one template per stage (`stage_changed:<stage id>`, none
  seeded). Moving a lead into such a stage sends nothing unless the mover
  asks: `POST /leads/{id}/stage` takes `sendEmail: true`, and
  `GET /leads/{id}/stage-email/{stageId}` renders what would go so the PWA
  can ask first, defaulting to "Move without sending". The preview carries a
  hash the move passes back as `emailHash`; if the email changed in between,
  the move is refused (`409 stage_email_changed`). A rule's move never
  sends. The rendered email is queued in `lead_messages` and sent from
  there like a composed one.
- **Compose and send** (ADR-0019, roadmap 5.2). Any user writes the lead a
  plain-text email from the lead (`POST /leads/{id}/messages`,
  `{subject, body}`; subject ≤ 200, body ≤ 20,000 characters); the thread is
  `GET /leads/{id}/messages`, newest first, paged by `before`. Refused with
  no address (`422 no_email`), on a spam lead (`422 spam`) or with SMTP not
  configured (`409 not_configured`). The row is stored as `queued`, sent at
  once, and a background sender (at boot, then every minute) retries due
  rows with the arrival emails' backoff from the stored content, so a
  restart loses nothing. A send writes `message_sent` under the person who
  asked and moves `last_contact_at` forward; giving up after the last
  attempt marks the row `failed` and writes `message_failed`. The
  acknowledgment is not a message row: it carries the token Reply-To, so a
  reply to it still threads.
- **Bulk actions** ([ADR-0042](adr/0042-bulk-actions.md)). Up to 200 leads are
  moved, closed (moved to a terminal stage) or emailed at once.
  `POST /leads/bulk/preview` says what would happen to each, with a hash;
  `POST /leads/bulk` does it for each lead whose hash still matches and leaves
  the rest as `changed`. Messages are rendered per lead like a follow-up step,
  go once per address, follow the funnel's `approval`, and leave the queue one
  at a time.
- **Approve before send** (ADR-0019, roadmap 5.4). A funnel's `approval`
  holds email to its leads as a `draft` (with `message_drafted`) instead of
  queueing it: `agents` holds what an API key or connector writes (actor
  `api_key:`/`oauth:`), `everyone` holds all of it. A composed email with
  `draft: true` is always a draft; an agent's confirmed stage email in a
  held funnel becomes one too (`stageEmail: {status: 'draft'}`). Any user
  edits (`PATCH /messages/{id}`, text becomes plain) or discards
  (`DELETE /messages/{id}`) a draft; `GET /messages/drafts` lists them
  across funnels. Only a person approves (`POST /messages/{id}/approve`,
  the PWA's own credential; others get `403 approval_needs_person`), which
  queues and sends it under its author with `approved_by`. The approval
  carries the draft's `draftHash` as the person read it (as `emailHash`),
  and is refused with `409 draft_changed` if the stored subject or body is
  no longer that text; an edit publishes `lead.message`, so an open page
  reloads it. Only a person
  changes a funnel's `approval`, for the same reason. MCP has no approve.
- **A submission, not every new row.** A lead *entered* through MCP or REST
  — an agent writing up a phone screen — sends neither email. Both
  templates are written for something that just arrived: the
  acknowledgment would thank a person for an application they never sent,
  and the notification would announce a lead to the operator whose own
  agent filed it. An email nobody asked for is the one failure here that
  cannot be taken back, so the default is silence.
  - Withholding the in-process hook does not carry that on its own. The
    boot sweep exists to catch up anything a crash left owed, and it asks
    only "recent, non-spam, nothing sent yet" — to which an entered lead
    and an interrupted one look identical. So the fact is recorded
    durably: `createLead` stamps `via: "api"` on the `created` event, and
    the send path reads it.
- Sends are recorded as `email_sent` events on the lead's timeline.

## Auth and access

Every credential is a bearer token on `/api/v1` — there is no cookie, and so
no CSRF surface. Every credential acts for a user with exactly that user's
authority — the PWA's token, an API key, a connector's grant alike — and the
timeline records which credential acted. Details in
[ADR-0006](adr/0006-headless-server-sdk-clients.md) and
[ADR-0007](adr/0007-agents-act-as-their-user.md).

**Roles** ([ADR-0012](adr/0012-several-users-with-roles.md)). Every account is
a `user` or an `admin`, and every credential acts with its account's role, read
on every request. A user works leads (deleting included), reads the funnels and
stages, and holds their own API keys, push devices and event subscriptions. Everything else under
`/api/v1` needs an admin: funnel and stage changes, all of `/settings` and all
of `/webhooks`, reads included. The rule is deny by default — `USER_API_ROUTES`
in `app.ts` lists what a user may call, a route nobody listed is admin-only,
and a test walks every registered route. A refusal is `403
{"error":"admin_required"}`. One predicate, *has access* (`auth/access.ts`),
decides whether an account may act at all — active and holding a role — for
every credential and for push and email recipients. The first-boot account is
an admin.

With an external IdP and `PHILO_OIDC_USER_SCOPE` / `PHILO_OIDC_ADMIN_SCOPE`
set, accounts are externally managed: each token's scopes name its role on
every request (admin implies user; neither is `403 insufficient_scope`, checked
before any account is bound or created), every `iss`+`sub` gets its own
account, and `users.role` is only a cache that admitted tokens confirm — the
PWA's client's tokens alone demote it. *Has access* then also needs a
confirmation within 30 days, which is what stops the API keys and push devices
of someone removed at the IdP. Minting an API key needs a credential whose role
is at least its account's stored role, because the key acts with the stored
role: an admin's agent holding only the user scope gets `403 admin_required`,
with the admin-scope challenge, rather than a key that would act as admin.
Agents are the clients in `PHILO_OIDC_AGENT_CLIENT_IDS`; with the scopes and
`PHILO_OIDC_AUDIENCE` set, `*` admits any client, for MCP clients that register
themselves. Without the scopes an external IdP keeps its one account.

1. **UI: OIDC sign-in.** The PWA is a public OIDC client of the built-in IdP:
   authorization code + PKCE, an operator-scoped access token in memory and a
   rotating 30-day refresh token. The IdP's dialog takes the local email and
   password (argon2id, rate-limited) and, on an empty instance, creates the
   account — first-boot setup. Set `PHILO_OIDC_ISSUER` and an external OIDC
   provider replaces the built-in one. Rejected: magic links (login would
   depend on SMTP config — break email, get locked out of the thing that
   configures email). No 2FA in MVP; passkeys, or the external IdP's own, are
   the upgrade.
2. **API keys** (`philo_`-prefixed, hashed at rest, created in settings) for
   headless callers — Claude Code, scripts, cron — against MCP and REST.
3. **OAuth 2.1 authorization server** for OAuth-demanding MCP clients
   (claude.ai connectors): `401` + `WWW-Authenticate`, protected-resource
   metadata (RFC 9728), AS metadata (RFC 8414), dynamic client registration
   (RFC 7591), authorization-code + PKCE, refresh tokens. Single
   login+consent page (one POST authenticates and consents — a
   simplification proven in [Ollie](https://github.com/olliefms/ollie)). Built on the MCP TypeScript SDK's auth
   primitives — its schemas, error classes, and redirect-URI matching —
   served by Hono rather than the SDK's Express router; see
   [ADR-0005](adr/0005-oauth-server-on-hono.md), which also records the
   token-lifetime and consent-page decisions. A connector's token carries agent
   authority, the same as an API key.

## Host chrome

An operator who runs Philo beside other web apps under one sign-in can put
their shared top-bar chrome in it (an account menu, a notification bell, an
app switcher) with one script of their own, and no edit to Philo
([ADR-0013](adr/0013-operator-host-script.md)). It is off by default: with
`PHILO_WEB_HOST_SCRIPT_URL` unset, nothing loads and the PWA's policy stays
`'self'`.

- **Configuration is environment only**, never a setting: a script URL is
  code execution in every person's browser. `PHILO_WEB_HOST_SCRIPT_URL`, its
  public `PHILO_WEB_HOST_CONFIG`, `PHILO_WEB_HOST_TOKEN_RESOURCES` and
  `PHILO_WEB_ASSET_ORIGINS` are validated at startup. The PWA reads the first
  three from the public `GET /api/v1/web/config` (`philo.web.config()`).
- **The contract** (`apps/web/src/host.ts`). The script sets
  `window.PhiloHost`; the signed-in shell calls its `mount(ctx)` once, and
  again with a fresh context after a later sign-in on the same page. `mount`
  may answer `{ replaces: ['account-menu'] }`. The context is versioned
  (`version: 1`) and hands over capabilities, not data:

  | Field | What it is |
  |---|---|
  | `slot` | An empty element at the right end of the top bar's actions. The host's until `signal` aborts. The host may append to it or attach a shadow root (open or closed) and render there. |
  | `issuer`, `clientId` | The IdP the PWA signs in with, as `GET /api/v1/auth/config` gives them. |
  | `user`, `role` | Who is signed in: `{ email, name }`, and `user` or `admin` (ADR-0012). |
  | `config` | `PHILO_WEB_HOST_CONFIG`, verbatim. |
  | `getToken({ resource, scope, prompt? })` | The extra-token helper, for a resource in `PHILO_WEB_HOST_TOKEN_RESOURCES` only; `null` for anything else, with the built-in IdP, or when the IdP refused. |
  | `navigate(path)` | Philo's router. A same-app path only (one leading `/`); anything else is ignored. |
  | `signOut()` | Philo's own sign-out, revocation included. |
  | `fallback()` | The host cannot draw what it replaced: Philo shows its own account menu again. |
  | `setTheme(theme)` | Philo's theme store: `light`, `dark` or `system`. |
  | `accountItems` | Philo's own account-menu entries for this role, `{ label, path }`. |
  | `signal` | Aborted when the signed-in shell unmounts. |

  The host never sees the refresh token or Philo's own access token through
  the context. A change that breaks it bumps `version` and is a breaking
  change in the release notes.
- **Philo's own controls stay until the host takes over.** The account menu
  is hidden only once `mount` resolves with `replaces`. A script that fails to
  load, sets no `PhiloHost`, throws, rejects or takes longer than 5 s from
  injection is logged once; its `signal` is aborted, its slot emptied, and
  Philo keeps its own menu for the rest of the page. After a takeover, Philo's
  menu comes back if the slot is still empty 5 s later, empties while the
  host is live, or the host calls `fallback()`. A slot counts as empty when
  neither it nor a shadow root the host attached holds an element or text.
  `/sign-out` signs out whatever the top bar shows, and never loads the host.
- **Never on a signed-out screen**: not on loading, sign-in, a failed sign-in,
  the callback or the hidden extra-token frame. When a host script was loaded,
  sign-out reloads the page, so nothing it left resident survives into the
  next person's session.
- **Trust.** The script runs with the page's full authority: it can read the
  refresh token and act as the person, and the CSP limits only what code can
  load, not what can leave. An operator who sets it trusts it, and everyone
  who can change it, exactly as much as Philo's own code. Same-origin is the
  recommended shape. [DEPLOYMENT.md](DEPLOYMENT.md#host-script) gives the
  policy it produces.

## MCP surface

Streamable HTTP at `/mcp`, served by `apps/mcp` — a client of the API like the
PWA, calling it through `@philo/sdk` with the caller's own token. Auth: an API
key bearer, or an OAuth access token for a connector client — the `401` names
the protected-resource metadata that leads one to the authorization server.
`tools/list` shows only the tools the caller's role can use: a user's token
gets no funnel or stage changes, email-template or webhook tools
(`ADMIN_TOOLS` in `tools.ts`); the API still refuses each call on its own.

MVP tool set:

- **Leads:** `list_leads` (filters: stage, form, spam, date, hours in stage,
  hours without contact, hours without a reply, typed field conditions, field issues, overall and
  per-item checklist results; FTS5 `search`;
  sort by created, stage entered, last contact, last reply, next step or a field), `get_lead` (record + timeline), `get_lead_timeline` (the timeline
  alone, newest first, paged, by type), `create_lead`, `update_lead`,
  `move_lead_stage` (`send_email` sends the stage's email, never by
  default), `preview_stage_email`, `preview_bulk_action` and
  `apply_bulk_action` (ADR-0042), `get_lead_thread` and `send_message`
  (the lead's emails both ways, ADR-0019), `list_unmatched_messages`,
  `assign_message` and `discard_message` (the review queue), `import_email`
  (a .eml onto the thread, 5.5), `draft_message`,
  `update_draft` and `discard_draft` (approve before send; no approve tool),
  `add_lead_note` (optionally a contact, optionally
  backdated), `delete_lead` (`destructiveHint`,
  permanent — see Erasure); `update_lead` edits `details`, `fieldValues` and
  `checklist`, and
  attachments get add, fetch and remove tools — `get_lead` lists them (ADR-0008)
- **Funnels:** `list_funnels`, `create_funnel`, `update_funnel` (name and
  sender overrides), `delete_funnel` (empty, non-last funnels only)
- **Fields:** `list_fields`, `create_field`, `update_field` (label, choices,
  intake keys), `reorder_fields`, `delete_field`, `fill_field_from_intake`
  (ADR-0014; all but `list_fields` admin-only)
- **Checklist:** `list_checklist_items`, `create_checklist_item`,
  `update_checklist_item` (the question), `reorder_checklist_items`,
  `delete_checklist_item` (ADR-0014; all but the list admin-only)
- **Rules:** `list_stage_rules`, `create_stage_rule`, `preview_stage_rule`,
  `enable_stage_rule` (takes the previewed count), `update_stage_rule`,
  `delete_stage_rule` (ADR-0014; all but the list admin-only)
- **Webhooks:** `list_webhooks`, `create_webhook`, `update_webhook` (the auth
  header only), `test_webhook`, `delete_webhook` (ADR-0010, ADR-0011)
- **Conversion tracking:** `list_conversion_connections`,
  `create_conversion_connection`, `update_conversion_connection`,
  `test_conversion_connection`, `delete_conversion_connection` (ADR-0015; all
  but the list admin-only); the opt-out list: `suppress_conversions` (anyone),
  `list_conversion_suppressions`, `delete_conversion_suppression` (admins,
  ADR-0023)
- **Saved views:** `list_views`, `create_view`, `update_view`, `delete_view`
  (anyone; a shared view changes only by its creator or an admin, ADR-0024).
  The query is the PWA's search text, which MCP does not run.
- **Stages:** `list_stages`, `create_stage`, `update_stage` (rename,
  terminal flag), `reorder_stages` (whole funnel), `delete_stage` (empty,
  non-last stages only) — scoped by an optional `funnelId`
- **Email templates:** `list_email_templates`, `get_email_template`,
  `update_email_template` (creates a stage email), `delete_email_template`
  (stage emails only), `preview_email_template` (renders against a
  sample or real lead) — so an agent can design the emails
- Read-write from day one; a recruiting agent that can pre-screen and
  advance a lead is the point of the requirement.

**Skills** ([ADR-0025](adr/0025-mcp-skills.md)): the server also serves the
MCP Skills extension, `skill://philo/<name>/SKILL.md` from `apps/mcp/skills/`
— `find-leads`, `follow-up`, `screen-lead`, `email-leads` `watch-leads` and, for admins,
`set-up-funnel`. Hand-written workflow guides that span tools; the same for
every caller, and never where a rule is enforced. A change to a tool's
behaviour updates the skills that use it in the same PR.

**Events** ([ADR-0043](adr/0043-mcp-events.md)): the MCP Events extension, so an
agent hears of `lead.created`, `lead.stage_changed`, `lead.message_received`,
`lead.booked`, `lead.follow_up_due` and `lead.went_quiet` by polling, a stream
or a signed webhook. Payloads are ids, times and flags. The server keeps the
log and the webhook subscriptions and serves both at `/api/v1/agent-events`;
`apps/mcp` translates and stays stateless. A 2025-era client gets webhooks only.

**Cards** ([ADR-0044](adr/0044-mcp-apps.md)): the MCP Apps extension.
`show_lead`, `draft_message`, `update_draft` and `preview_stage_rule` name
`ui://philo/card.html` (`apps/mcp/views/`), which a supporting client shows in
the chat. The email card links into Philo to approve; it cannot approve.

**Server card** (SEP-2127): `GET /mcp/server-card`, found through
`/.well-known/ai-catalog.json`. Public: the endpoint, the version and the
protocol revisions, and nothing about the business.

Alongside MCP, the server serves a public, hand-written `GET /llms.txt` —
an agent-oriented tour of every surface (a convention carried from Ollie).

## Deliberately deferred (decisions, not omissions)

| Deferred | Why / trigger to revisit |
|---|---|
| Stage-transition push, and automatic stage emails | Stage emails a person confirms shipped with ADR-0019; nothing sends on a move by itself. |
| Vector/semantic search | FTS5 suffices at MVP corpus size; sqlite-vec in the same file when a corpus worth embedding exists. |
| ntfy third notification channel | Email is the guaranteed channel; add if push+email proves insufficient. Webhooks exist as an integration surface (ADR-0010), not as this. |
| Passkeys / 2FA | argon2id + rate limiting + single-tenant blast radius is the MVP line. |
| Delivery webhooks (bounce/open tracking) | Lost by choosing SMTP-generic; revisit only if deliverability becomes a real problem. |
| Agent automation workflows (triage, shadow review) | Ollie's are repo-proven; adopt after there's code to review. |
| `assigned_to` / ownership | Leads stay unowned (ADR-0012); add an owner when a team needs one, as a new ADR. |
| Logo / visual branding | Business name only in MVP; revisit once attachments ([ADR-0008](adr/0008-lead-details-and-attachments.md)) have built the upload machinery. |

## Open questions

None outstanding — all kickoff questions were resolved in review
(2026-07-28):

1. **Default seeded stages** — `New → Contacted → Qualified → Closed
   (terminal)` confirmed; the operator renames in-app.
2. **Backup guidance** — docs say "copy the data dir," nothing more; no
   replication tooling documented.
3. **`llms.txt`** — carried (see MCP surface).
4. **Instance branding** — business name only; logo deferred (see table).
5. **Intake form fields** — out of scope for this repo: the form lives in
   the website's own codebase, and any non-core field it submits flows into
   the `fields` JSON column without schema work here.
