# 0032 — Forms served by Philo

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Roadmap phase 11. Today a lead arrives by a form on the operator's own website
that posts to `POST /api/intake/{form_key}` (DESIGN.md, Intake endpoint). That
asks the operator for a website, someone to build the form, and the care to
keep its names in step with the funnel's typed fields (ADR-0014). Many small
operators have none of those, or have a page builder that cannot post a form
anywhere useful.

Every CRM Philo is compared with serves forms: HubSpot, Pipedrive (Web
Forms), Zoho (Webforms), Close, Jotform-style builders, and recruiting tools
that host the application page. The common set is a form built from the CRM's
own fields, a hosted page and an embed, required questions, questions shown
only for some answers, file uploads, and spam protection. Most of them use a
third-party CAPTCHA, which sends every visitor to a vendor; the roadmap rules
that out for the core.

What already exists and must keep working:

- Each funnel has an intake form row (`intake_forms`: name, key, allowed
  origins, funnel). Its endpoint, honeypot, rate limit, dedupe window and
  attribution keys (ADR-0018) stay as they are.
- Typed fields name the intake keys they read (`intake_keys`), and every
  answer is kept in `fields` as sent.
- Attachments (ADR-0008, ADR-0027) take files up to 10 MB each.

## Decision

### A form definition on the intake form

`intake_forms` gains a nullable `definition` (JSON). Null means what it means
today: an endpoint only, for a form the operator built. A definition turns on
the page Philo serves for that form. One funnel can have several intake forms,
each with its own key and definition (one for a job ad, one for the website).

A definition holds a title, an optional intro, the submit button's label, the
message shown after submitting, an accent colour, and an ordered list of
questions. Each question has a stable `id`, a `label`, optional `help`,
`required`, and one of these kinds:

- `contact`: `name`, `email` or `phone`, filed into the lead's own columns.
- `field`: one of the funnel's typed fields, by key. The control follows the
  field type (text, number, date, yes/no, one choice, several choices), and
  the answer is sent under the key `field:<key>` so intake fills that field
  exactly, as CSV import does.
- `text`: a free question that is not a field. Its answer lands in `fields`
  under the question's `id`, like any form key today, and a typed field can
  still list it as an intake key.
- `file`: one or more files (at most 5 per question), stored as the lead's
  attachments, with an allowlist of kinds (documents, images, or any).
- `consent`: a checkbox with the operator's own wording, kept as an answer.
  Philo adds no consent record beyond that answer (ADR-0019's D2; the
  guardrail rules out compliance record-keeping).

**Conditional questions:** a question may carry one `showIf`: an earlier
yes/no or choice question and the answers that show it. One condition, no
nesting and no boolean expressions, so a form stays readable in the builder.
The server applies the same rule: an answer to a hidden question is dropped,
and a hidden required question is not required.

Validation on the definition: at least one `contact` question for email or
phone and one of them required, or the form could not file a lead; question
ids unique and safe as intake keys; `showIf` pointing only backwards; field
questions naming a field of this funnel. A field deleted later leaves its
question in place and shows a warning in the builder, and the page skips it.

### The page and the embed

- `GET /f/{form_key}` serves the page: server-rendered HTML, no framework,
  that works with JavaScript off. A small inline script (CSP nonce) adds the
  conditional questions and client-side checks; without it every question
  shows and the server checks. It submits to the existing intake endpoint.
- The page is plain and accessible: labels on every control, errors tied to
  their questions, a focus order that follows the questions, the business
  name and the form's accent colour. No third-party fonts, scripts or
  trackers.
- **Embed:** a one-line `<script>` snippet that inserts an iframe of the page
  sized to its content (postMessage of the height). The snippet passes the
  host page's query string and referrer into the iframe's URL, so ADR-0018's
  attribution keys are captured without the operator copying them. The
  page also reads them from its own URL when opened directly. A plain iframe
  works too, without attribution.
- The page sends `X-Frame-Options`-equivalent `frame-ancestors` from the
  form's `allowedOrigins` when set, so another site cannot frame the form to
  harvest answers; with none set, any site may embed it.

### Submissions

The page posts `multipart/form-data` to `POST /api/intake/{form_key}`, which
gains multipart parsing for forms with a definition. Everything after parsing
is today's intake path: honeypot, rate limit, dedupe, attribution, typed
fields, the created event, acknowledgement and notification. Then:

- Required questions are checked on the server; a missing answer is a 422
  that names the questions, and the no-JS page re-renders with the answers
  kept and the errors shown.
- Files are stored as attachments after the lead is created. A lead whose
  files failed to store keeps its answers and the failure is logged, rather
  than the applicant being lost. A quarantined lead's files are not kept. The intake body limit
  for a multipart post is the sum of the file limits: at most 5 files of
  10 MB per form, 50 MB in all.
- After success the page shows the definition's message (or redirects to a
  URL the operator set).

### Spam protection without a CAPTCHA vendor

On top of the honeypot and rate limit:

- **A timing token.** The page embeds a signed token with the time it was
  served (HMAC with the instance key, ADR-0029). A submission without a
  valid token, sooner than 3 seconds after serving, or older than 24 hours
  is quarantined as spam, never refused, by DESIGN.md's rule that a bot must
  learn nothing. Once a form has a definition, every post to it is read
  against its questions and needs the token, so the page is the way in;
  forms the operator built (no definition) are not affected.
- Proof-of-work and content scoring stay out until spam shows a need; the
  quarantine view already lets a person promote a false positive.

### Where it lives

All of this is core. Nothing needs a vendor. Hosted adds nothing in this
phase; a custom domain for the page is a hosting concern (roadmap 18,
hosted).

## Consequences

- Operators without a website, or with a page builder, can take leads with a
  link or one snippet.
- The definition is the single place a form's questions live; the builder,
  REST, SDK and MCP all edit the same JSON, checked by one validator.
- Intake gains multipart parsing and file storage, a larger attack surface:
  the size limits, the attachment kind allowlist and the existing sandboxed
  download headers bound it.
- The timing token adds a signed value per page view; a page cached for more
  than 24 hours by a proxy would quarantine its leads. The page is sent with
  `Cache-Control: no-store`.
- Not done: multi-page forms, payment, calculations, scoring, and pre-filling
  from a known lead (that is phase 19's portal).

## Build order

1. **11.1** Definitions: the column (SQLite and Postgres), the validator,
   `GET` and `PATCH /api/v1/forms/{id}` (the definition replaced whole), SDK and MCP.
2. **11.2** The page, the embed snippet, multipart intake with files, the
   timing token.
3. **11.3** The PWA form builder under funnel settings (Website form), with
   the saved page's address and embed line to copy.
