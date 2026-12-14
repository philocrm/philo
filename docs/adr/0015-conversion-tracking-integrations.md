# 0015 — Conversion tracking: funnel events to ad platforms, Meta first

- **Status:** Accepted (readable ids amended by [0018](0018-lead-attribution.md); adapter interface and the hosted OAuth bound amended by [0021](0021-google-ads-conversions.md); send-once, the opt-out list and `contactFields` amended by [0023](0023-conversions-send-once-opt-outs.md); the never-sent IP address and user agent, and Meta's event, amended by [0026](0026-meta-website-lead-event.md))
- **Date:** 2026-12-06

## Context

Many operators find their leads through paid ads, on Facebook and Instagram
or on Google, either with the platform's own lead forms or with ads that send
people to the operator's website form. An ad platform optimizes toward what
it is told counts as a result. Today it only hears "someone filled in a
form". It never hears that the lead was qualified, hired or closed, because
that happens later, in Philo.

Each major platform has a server-side API for exactly this, and they share a
shape:

- **Meta** [Conversions API](https://developers.facebook.com/docs/marketing-api/conversions-api/)
  (CAPI), with a [CRM integration](https://developers.facebook.com/docs/marketing-api/conversions-api/conversion-leads-integration)
  that expects a lead moving through named stages. A `POST` to
  `graph.facebook.com/<version>/<dataset id>/events` with an access token.
  Events at most 7 days old, up to 1,000 per batch, deduplicated by
  `event_id`. Matches by Meta's lead id or click id (`fbc`), sent as they
  are, and by SHA-256 hashes of the normalized email and phone.
- **Google Ads** [offline conversion import](https://developers.google.com/google-ads/api/docs/conversions/upload-identifiers),
  with enhanced conversions for leads, now through the Data Manager API.
  Matches by click id (`gclid`, `gbraid`, `wbraid`) and by SHA-256 hashes of
  email and phone, with its own normalization (Gmail addresses lose their
  dots). Authenticates with OAuth and a Google Cloud project, and names a
  conversion action per event, not a free-form event name.
- **TikTok** Events API and **LinkedIn** Conversions API follow the same
  pattern: a platform click id and hashed contact details.

So every platform needs the same four things from Philo: which events to
report, a click or lead id the platform issued, hashed contact details, and a
reliable way to send them. Only the wire format, the credentials and some
normalization details differ.

This touches the guardrail directly. Philo stores what an operator chooses
to keep ([ADR-0008](0008-lead-details-and-attachments.md)), and so far every
copy that leaves the box goes where the operator pointed it: their own mail
server, a webhook they registered ([ADR-0010](0010-change-feed-and-webhooks.md)).
This sends data about a lead to an ad platform. A SHA-256 hash of an email
address is not anonymous: the platforms hash their own users' addresses the
same way to match them. So this is sharing personal data with a third party.
It must be something an operator turns on knowingly, funnel by funnel, with
the smallest set of identifiers that does the job.

## Options considered

### Option A — No built-in support; use a webhook and a relay

The operator registers a webhook (ADR-0010) to a workflow tool that calls
each platform.

- Pro: nothing to build or maintain in Philo.
- Con: every operator rebuilds the same normalization, hashing and stage
  mapping, and gets the subtle parts wrong (phone country codes, event ids).
  The relay receives the whole lead record, `details` and typed field values
  included, which is far more than any platform needs. That is worse for
  privacy than a built-in sender that only reads three columns.

### Option B — A Meta-only sender

- Pro: smallest build.
- Con: the second platform either copies it or forces a rewrite into a shared
  module anyway, and the per-funnel settings, the guardrail wording and the
  delivery code would all be decided twice.

### Option C — A conversion tracking module with one adapter per platform

A shared core owns everything the platforms have in common: which events go
out, which identifiers may be read, hashing, batching, retries and erasure.
Each platform is an adapter that owns only its credentials, its wire format
and its own normalization quirks. Meta is the first adapter.

- Pro: the privacy rules live in one place, so a new adapter cannot widen
  what leaves the box by accident. The second platform is an adapter, not a
  redesign.
- Con: an abstraction designed with one implementation. The bounds below are
  drawn from four platforms' published APIs, not guessed, which lowers that
  risk but does not remove it.

## Decision

**Option C.**

### Connections, per funnel

A **connection** links one funnel to one ad platform account. A funnel owns
its connections (ADR-0009), and may have one per platform. They live in a
`conversion_connections` table: `id`, `pipeline_id`, `provider`, `enabled`,
`config` (JSON, the adapter's non-secret settings), `secret` (JSON, the
adapter's credentials), the shared settings below, and the last outcome.

Admins manage connections (ADR-0012), from the PWA's funnel settings, REST
(`/funnels/{id}/conversions`) and MCP (`list_conversion_connections`,
`create_conversion_connection`, `update_conversion_connection`,
`delete_conversion_connection`, `test_conversion_connection`). Users and agents
can read everything but `secret`.

**Shared settings**, the same for every provider:

| Setting | Meaning |
|---|---|
| `enabled` | Off when created. Nothing is sent while off, and turning it on sends nothing for events that already happened. |
| `stageEvents` | Which stages are reported, and what each is called on the platform. A stage not listed is not sent. For Meta the value is the `event_name` (default: the stage's name, as its CRM integration expects); for Google it would be a conversion action. The adapter validates it. |
| `clickIdKeys` | The intake keys in `fields` that hold platform-issued ids, by the adapter's id type (for Meta: `lead_id` and `fbc`). Empty means none are read. |
| `sendContact` | Whether hashed email and phone are added. On by default. |
| `requirePlatformId` | Send only leads that carry an id this platform issued. On by default. |
| `consentKey` | Optional intake key in `fields`. When set, a lead is sent only if that answer is true (`true`, `"true"`, `"yes"`, `"on"` or `1`), and adapters whose platform takes a consent signal pass it on. Empty means not checked. |
| `phoneCountryCode` | Calling code put in front of a phone number written without a `+`. Empty means such a number is not sent. |

**Credentials** are stored as-is (sending needs them) in `secret`, write-only
like the SMTP password: never listed, and cleared when the account they
belong to changes in `config`. A connection cannot be enabled until the
adapter accepts its config and credentials and at least one stage is listed.

**Providers are code.** Which providers exist is fixed by the release, never by
settings. There is no way to point a connection at a URL of the operator's
choosing; that is what webhooks are for.

### What the core sends, and what it never sends

One conversion per lead entering a listed stage:

- **When.** On `lead.created` (the lead entered its first stage) and on
  `lead.stage_changed`, from the change feed, after the commit. A move by a
  person, an agent or a rule (`rule:<id>`, ADR-0014) counts the same, since
  each is the CRM's stage. A move into another funnel is judged by the
  destination funnel's connections. Quarantined leads publish nothing to the
  feed, so they send nothing. Promoting a lead out of spam publishes
  `lead.created`, so it sends then.
- **What an adapter is given**, and nothing else: the event name or
  conversion from `stageEvents`; the time of the change; an id unique to the
  change (`philo-<lead id>-<change event id>`), used for deduplication; the
  platform ids from `clickIdKeys`; SHA-256 hashes of the email and phone (if
  `sendContact`); a SHA-256 of a random per-instance salt (generated once and
  kept in `settings`) and the lead id, as an external id that ties a lead's
  events together without exposing Philo's numbering, and that survives a
  change of the instance's URL;
  and the consent answer, if `consentKey` is set.
- **Hashing.** The core normalizes and hashes: email trimmed and lowercased;
  phone reduced to digits with the country code in front (E.164). An adapter
  may ask the core for a stricter normalization its platform defines (Google's
  Gmail rule), applied before hashing. It never receives the plaintext
  email or phone.
- **Never sent:** names, `details`, typed field values, checklist answers,
  attachments, the timeline, IP addresses or user agents. Philo does not start
  collecting IP addresses or user agents at intake to improve matching.
- **Skipped** when the lead has no identifier left after these rules, when
  `requirePlatformId` is on and it has no id from this platform, or when
  `consentKey` is set and the answer is not true. Skips are counted on the
  connection, not logged per lead.

`requirePlatformId` is on by default because it keeps the sharing to people
who came through that platform's ads in the first place. A lead who heard
about the operator by word of mouth is not reported to an ad platform unless
the admin turns that off on purpose.

### Delivery

The same model as webhooks: best-effort, in memory, and gone on restart.
Conversions for a connection are gathered for up to 5 seconds and sent in one
batch, within the adapter's batch limit. A failure (a non-2xx status, a 10 s
timeout or a network error) is retried twice, after 10 s and 60 s. An adapter
may say a failure is permanent (a revoked token, a malformed id), and then it
is not retried. A retry is dropped once the lead is gone, or once the
conversion is older than the adapter's maximum age (7 days for Meta). A retry
resends what was worked out when the change happened, not the lead as it now
stands, because the conversion is about that moment. The last outcome (time,
status, the platform's error message, and the counts sent and skipped since
boot) is kept on the connection for the settings screen. `test` sends the
platform's test event where it has one (Meta's `test_event_code`), or checks
the credentials where it does not.

Each adapter talks only to its platform's fixed API host, so the
private-address checks that webhook URLs need do not apply.

### The first adapter: Meta

- `config`: `datasetId` (digits) and an optional `testEventCode`, sent as
  `test_event_code` on every event while set, for Events Manager's Test
  Events tab.
- `secret`: a Conversions API access token from Events Manager.
- Ids: `lead_id`, sent only if it is 15 to 17 digits, and `fbc`, sent only if
  it has the `fb.<n>.<time>.<id>` shape. Meta rejects an event with a
  malformed lead id.
- Each event: `event_name` from `stageEvents`, `event_time`,
  `action_source: "system_generated"`, `event_id`, `user_data` (`lead_id`,
  `fbc`, `em`, `ph`, `external_id`), and `custom_data: { event_source: "crm",
  lead_event_source: "Philo" }`.
- Batches of up to 1,000 events. Maximum age 7 days. The Graph API version is
  a constant in the code, moved forward in an ordinary PR before Meta retires
  it.

### Adding a provider

A new adapter is a PR that adds the adapter and a DESIGN.md section listing
its config, credentials, ids and wire format, within the bounds above. It
needs a new ADR if it would go past them: sending anything on the
never-sent list, a value or currency, reading another column, or an OAuth
consent flow that Philo hosts (which Google's API needs, so the Google adapter
will come with its own short ADR for that part).

### Erasure and the timeline

- Deleting a lead drops any of its conversions still waiting to send. What a
  platform already received is out of Philo's reach, the same as a webhook
  receiver's copy (DESIGN.md, Erasure). These APIs have no call to take an
  event back. The docs and the settings screen say so.
- The timeline records nothing per send. It is a log of what happened to the
  lead in the business, and an entry per ad-platform call would be noise.
- Turning a connection off, or deleting it or its funnel, drops what is
  waiting for it.

### Guardrail

The scope guardrail is unchanged, and this is not a regulated workflow. What
this ADR adds to it, worded in AGENTS.md by the implementing PR: Philo sends
lead data to a third party only where an admin configured it, and to an ad
platform only as hashes and platform-issued ids, never field values. Getting
consent for ad measurement, and any notice the law requires, is the
operator's job, the same as for what they collect. `consentKey` reads an
answer the operator's form already collected; Philo does not build a consent
capture or record-keeping flow.

## Consequences

- An operator running ads can optimize them toward qualified or hired leads,
  not just form fills, by adding a connection to a funnel and picking stages.
- Google, TikTok or LinkedIn become adapters behind the same settings
  screen and the same privacy rules, not new designs.
- Philo carries vendor integrations. When a platform retires an API version,
  sends fail until a release moves forward, and the failure shows on the
  connection.
- One more consumer of the change feed. A route that publishes correctly
  already does what this needs, so no route changes.
- Lead data leaves the box in a new direction. The defaults keep it narrow
  (off, only leads the platform sent, no field values), and the docs say
  plainly that hashed contact details are personal data.
- Sends are lost on restart, and conversions past a platform's maximum age
  cannot be sent at all. A Philo that was down for a week leaves a gap that
  nothing fills. Revisit with a durable outbox if that matters to an operator.
- Not built: pulling leads in from platform lead forms (a relay into intake
  does that today), browser pixels or tags, values or currencies, and sending
  names or other hashed fields. Each would be a new decision.
