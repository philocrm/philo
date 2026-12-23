# Architecture Decision Records

This directory records the architectural decisions behind Philo — the
genuinely contested calls, not every choice. Each ADR captures the context at
the time, the options considered, the decision, and its consequences.

## Format

ADRs follow a lightweight MADR-style template — see
[0000-template.md](0000-template.md). Files are numbered sequentially and
named `NNNN-short-kebab-title.md`.

## Statuses

- **Proposed** — under discussion, not yet binding.
- **Accepted** — the current decision; code should conform to it.
- **Amended by [NNNN]** — a later ADR changes one bound or clause and says
  so in its own `Amends:` line; the rest stands.
- **Superseded by [NNNN]** — replaced by a later ADR. Never edit an accepted
  ADR's decision retroactively; write a new one that supersedes it.

## Index

- [0001 — TypeScript on Node over Rust](0001-typescript-node-over-rust.md)
- [0002 — SQLite over Postgres (and over LanceDB)](0002-sqlite-over-postgres.md) (SQLite as the only database amended by 0027)
- [0003 — Hardcoded Lead entity with a JSON fields column](0003-lead-entity-with-json-fields.md) (reliance on the PII guardrail superseded by 0008; rejection of a custom-field engine amended by 0014)
- [0004 — Notifications: best-effort declarative web push, email guaranteed](0004-push-best-effort-email-guaranteed.md) (new-lead-only trigger amended by 0017)
- [0005 — OAuth 2.1 server built on the MCP SDK's primitives, served by Hono](0005-oauth-server-on-hono.md) (scope and token-reach decisions superseded by 0006; one-operator premise superseded by 0012)
- [0006 — Headless server, an SDK that tracks it, and the PWA and MCP as clients](0006-headless-server-sdk-clients.md) (authority levels superseded by 0007; single-account parts superseded by 0012; the no-third-party-script bound amended by 0013)
- [0007 — An agent acts with its user's authority, no more and no less](0007-agents-act-as-their-user.md) (one level of access superseded by 0012)
- [0008 — Operator-entered lead details and attachments, PII included](0008-lead-details-and-attachments.md) (attachment storage and guardrail wording amended by 0027)
- [0009 — Multiple funnels per instance, with funnel-scoped settings](0009-multiple-funnels.md)
- [0010 — One change feed for the live app and for webhooks](0010-change-feed-and-webhooks.md) (actor vocabulary amended by 0014)
- [0011 — An optional auth header on webhook deliveries, beside the signature](0011-webhook-auth-header.md)
- [0012 — Several users, with a user and an admin role](0012-several-users-with-roles.md)
- [0013 — An opt-in operator host script in the PWA, with a top-bar slot](0013-operator-host-script.md)
- [0014 — Typed fields, screening checklists and stage timers, defined per funnel](0014-typed-fields-checklists-stage-timers.md) (stage rules amended by 0016; "moving sends nothing" amended by 0019)
- [0015 — Conversion tracking: funnel events to ad platforms, Meta first](0015-conversion-tracking-integrations.md) (what the core may read amended by 0018; adapter interface and hosted OAuth bound amended by 0021; delivery, event id and `sendContact` amended by 0023)
- [0016 — Stage rules that read typed field values and checklist results](0016-rules-read-answers.md) (amends 0014's stage rules)
- [0017 — A next-step date on each lead, with a daily follow-up digest](0017-next-step-date.md) (amends 0004's new-lead-only trigger)
- [0018 — Lead attribution: UTM tags, referrer and click ids, first touch](0018-lead-attribution.md) (amends 0015's readable ids)
- [0019 — Two-way email on the lead: messages, reply tokens, IMAP intake](0019-two-way-email.md) (amends 0014's "moving sends nothing"; inbound transport amended by 0020; change events and reply notifications made precise 2026-12-07)
- [0020 — Inbound mail: a built-in SMTP receiver on a reply subdomain](0020-inbound-smtp-receiver.md) (amends 0019's IMAP intake and plus-addressed token)
- [0021 — Google Ads conversions: the Data Manager API, and how Philo gets Google credentials](0021-google-ads-conversions.md) (amends 0015's adapter interface)
- [0022 — One search box for the lead list, with operators, parsed in the PWA](0022-lead-search-operators.md)
- [0023 — Conversions: send each lead once, an opt-out list, and which identifiers go](0023-conversions-send-once-opt-outs.md) (amends 0015)
- [0024 — Saved views on the lead list, and asking for a field on entering a stage](0024-saved-views-and-close-reason.md)
- [0025 — Skills served by the MCP server, and the MCP SDK's v2 line](0025-mcp-skills.md)
- [0026 — An AGPL section 7 exception for modules built on listed interfaces](0026-agpl-module-exception.md) (Proposed)
- [0027 — A tenancy provider, and pluggable database and file backends](0027-tenancy-provider-and-backends.md) (amends 0002, 0008 and the single-tenant rule; phases amended by 0028)
- [0028 — The async data layer: one pass per domain, and how services stay dialect-neutral](0028-async-data-layer.md) (amends 0027's phases)
- [0029 — Per-tenant state: keys, URLs, background jobs and inbound routing on the tenant context](0029-per-tenant-state.md) (amends 0027's Phase 2)
- [0030 — Hosting seams: a tenant per request, a pluggable provider, and the interfaces a hosted module builds on](0030-hosting-seams.md) (Accepted; builds on 0027 and 0029)
- [0031 — Funnel reports, computed on read](0031-funnel-reports.md)
- [0032 — Forms served by Philo](0032-hosted-forms.md)
- [0033 — The AI layer: one model provider, proposals only](0033-ai-layer.md)
- [0034 — Channels: one conversation per lead, a driver per channel](0034-channel-drivers.md)
- [0035 — Follow-up sequences: one cadence per stage](0035-follow-up-sequences.md)
- [0036 — Booking links: availability in Philo, a page per meeting type](0036-booking-links.md)
- [0037 — First-party website activity: one script, visits joined to leads](0037-website-activity.md)
- [0038 — Live chat and the desk: web chat as a channel, claims, answer policy](0038-live-chat-and-desk.md)
- [0039 — Operator tooling: backups, upgrades, sign-in factors, audit log](0039-operator-tooling.md)
- [0040 — Translations](0040-translations.md)
- [0041 — Lead portal: one link per lead, status, requests, bookings and messages](0041-lead-portal.md)
- [0042 — Bulk actions: preview every lead, then apply only what was shown](0042-bulk-actions.md)
- [0043 — MCP events: agents hear when a lead needs something](0043-mcp-events.md)
- [0044 — MCP Apps: a lead, an email and a rule preview, shown in the chat](0044-mcp-apps.md)
- [0045 — Post-quantum cryptography: hybrid key exchange everywhere, ML-DSA passkeys](0045-post-quantum-cryptography.md) (amends 0039's passkey algorithms; web push amended by 0046)
- [0046 — Push alerts name no one; the device fetches the details](0046-push-alerts-name-no-one.md) (amends 0004, 0019 and 0045)
