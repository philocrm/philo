import { VERSION } from './version.ts'
import { trimTrailingSlashes } from './trim-slashes.ts'

/**
 * The agent tour — DESIGN.md (MCP surface): a public, hand-written `GET
 * /llms.txt`, the convention carried from Ollie.
 *
 * Hand-written on purpose. A generated listing of routes and JSON schemas is
 * what `tools/list` and the OpenAPI-shaped surfaces already give a client; what
 * an agent arriving cold cannot get anywhere else is which surface to reach for,
 * what a credential is called and where it comes from, and the two or three
 * facts about this CRM that make a call wrong rather than malformed.
 *
 * Unauthenticated, because an agent has to read it before it has a credential.
 * Nothing here is a secret: every path is fixed by the code or by an RFC, and
 * the base URL is the one the caller already used to ask.
 */
export function llmsTxt(publicBaseUrl: string, mcpUrl: string): string {
  const base = trimTrailingSlashes(publicBaseUrl)
  const mcp = trimTrailingSlashes(mcpUrl)
  return `# Philo

> Philo is a self-hosted CRM that serves exactly one business. Leads arrive from
> forms on that business's website, move through the stages of a funnel — one
> per intake flow — and each carries an append-only timeline. There is no tenant, organization or workspace
> to select — this instance is the business.

This file is a hand-written tour of the machine-facing surfaces, for agents and
scripts. It describes this instance: ${base} (philo ${VERSION}).

## Before you write anything

What a lead submitted is in \`fields\` and never changes. What is learned
afterwards goes in \`details\` or as an attachment. A funnel may also define
typed fields; their values are in \`fieldValues\`, filled from the intake
answers a definition names, and \`fieldIssues\` lists the keys whose answer
did not fit (the answer stays in \`fields\`). A funnel may define a screening
checklist; each lead's results are in \`checklist\` by item key, and
\`checklistStatus\` rolls them up. Where the lead came from (UTM tags, the
referring site's host, the landing path, ad click ids) is in
\`attribution\`, captured once at intake and never changed. All of these may hold sensitive
personal data when the business needs it; the timeline records which keys
changed, never their values.

Email templates are live. Editing one changes what the business sends out under
its own name from the next lead onwards. A funnel may also keep an email per
stage (\`stage_changed:<stage id>\`). It goes to the lead only when whoever
moves the lead into that stage asks for it; a stage rule's move never sends it.

A business may run several funnels. Each has its own stages, intake forms,
email templates, sender name, reply-to and notification recipients; the mail
server, From address and business name are shared. Calls that name no funnel
act on the default one, so read the funnel list first.

## Surfaces

- ${mcp} — MCP over streamable HTTP, POST only. The agent surface; start here.
- ${base}/api/v1/... — REST: the API itself. MCP is a client of it.
- ${base}/api/intake/{form_key} — public form intake. No credential, and not for you.
  Each funnel has its own form key, so the URL alone files a submission into the
  right funnel; GET /funnels lists every form's \`intakeUrl\`.
- ${base}/version — {"name":"philo","version":"..."}. No credential.
- ${base}/llms.txt — this file.

Prefer MCP. It carries the tool schemas and instructions this file would
otherwise have to repeat. REST is there for a script that has no MCP client; the
TypeScript SDK, \`@philo/sdk\` in the repository, is the typed way to call it.

## Credentials

Both machine surfaces take \`Authorization: Bearer <token>\`. Two kinds of token
work, and neither is the operator's password:

1. **An API key**, created by the operator in the app under Settings and shown
   exactly once. Starts \`philo_\`.
2. **An OAuth 2.1 access token**, for a connector client that will not hold a
   static key.

Both reach MCP and /api/v1 with the same authority. MCP forwards your token to
the API unchanged, so what one refuses the other refuses too.

### Roles

Every person on the instance is a **user** or an **admin**, and a credential
acts with its person's role. A user works leads: everything under /leads, reading
/funnels (fields and checklists included) and /stages, their own /api-keys and push devices, /agent-events, and /auth. Everything
else needs an admin — funnel and stage changes, all of /settings (email
settings and templates, reads included) and all of /webhooks. A call that needs
an admin answers 403 \`{"error":"admin_required"}\`; GET /auth/principal says
which role your credential has. GET /users lists the people on the
instance and GET/PATCH /account is your own (\`language\`: \`en\`, \`es\` or null
to follow the browser, ADR-0040; the business's \`leadLanguage\` is in
/settings/email); inviting, changing and
deactivating people is admin-only, and the API only (there are no people tools
over MCP). Over MCP, a user's token lists only the tools a
user can call.

### OAuth, if you need it

POST to the MCP endpoint without a token answers 401 and a \`WWW-Authenticate\`
header naming the protected-resource metadata. From there it is the ordinary
discovery chain:

- ${mcp.replace(/\/mcp$/, '')}/.well-known/oauth-protected-resource/mcp (RFC 9728)
- ${mcp}/server-card, also found through /.well-known/ai-catalog.json (MCP server card)
- ${base}/.well-known/openid-configuration (OIDC Discovery; RFC 8414 at
  /.well-known/oauth-authorization-server)
- ${base}/oauth/register — dynamic client registration (RFC 7591), open
- ${base}/oauth/authorize — authorization code + PKCE, S256 only
- ${base}/oauth/token — code exchange and refresh

Your client is granted \`mcp\` whatever it asks for (plus \`openid\` if you
ask), and the token response says so. Access tokens last an hour, refresh
tokens thirty days. The operator signs in and consents on one page, so an
unattended client cannot complete the flow.

## What you can do over MCP

Workflow guides that span these tools ship as MCP skills (\`skills/list\`,
or read \`skill://philo/<name>/SKILL.md\`): find-leads, follow-up, screen-lead,
email-leads, watch-leads and set-up-funnel. The server instructions name each one.

The server also speaks MCP events (\`events/list\`): lead.created,
lead.stage_changed, lead.message_received, lead.booked, lead.follow_up_due and
lead.went_quiet, by poll, stream or webhook. They carry ids, not lead details.
In a client with MCP Apps, \`show_lead\`, \`draft_message\`, \`update_draft\` and
\`preview_stage_rule\` show their answer to the person as a card.

Call \`tools/list\` for the schemas. In outline (the funnel and stage changes,
email and webhook tools are for admins):

- Funnels: \`list_funnels\`, \`create_funnel\`, \`update_funnel\`,
  \`delete_funnel\`, \`funnel_report\`. Stage and template tools take an
  optional \`funnelId\`.
- Leads: \`list_leads\` (funnel, stage, form, spam, date and typed field
  filters and a full-text \`search\`), \`get_lead\` (record, attachments and
  whole timeline), \`create_lead\`, \`update_lead\` (contact, \`details\`,
  \`fieldValues\` and \`checklist\`),
  \`move_lead_stage\` (\`send_email\` sends the stage's email; never by
  default), \`preview_stage_email\`, \`preview_bulk_action\` and
  \`apply_bulk_action\` (move, close or email up to 200 leads), \`get_lead_thread\`, \`send_message\`
  (plain-text email to the lead), \`add_lead_note\`, \`delete_lead\`
  (permanent, no undo)
- Review queue (inbound email that named no lead): \`list_unmatched_messages\`,
  \`assign_message\`, \`discard_message\`
- Drafts (approve before send): \`draft_message\` (always a draft),
  \`update_draft\`, \`discard_draft\`. Where a funnel holds agents' email,
  \`send_message\` answers with a draft too. Only a person approves, in Philo.
- Attachments: \`add_lead_attachment\`, \`get_lead_attachment\`,
  \`remove_lead_attachment\`
- Fields: \`list_fields\`, \`create_field\`, \`update_field\`,
  \`reorder_fields\`, \`delete_field\`, \`fill_field_from_intake\`
- Checklist: \`list_checklist_items\`, \`create_checklist_item\`,
  \`update_checklist_item\`, \`reorder_checklist_items\`, \`delete_checklist_item\`
- Rules: \`list_stage_rules\`, \`create_stage_rule\`, \`preview_stage_rule\`,
  \`enable_stage_rule\`, \`update_stage_rule\`, \`delete_stage_rule\`
- Funnel: \`list_stages\`, \`create_stage\`, \`update_stage\`,
  \`reorder_stages\`, \`delete_stage\`
- Email: \`list_email_templates\`, \`get_email_template\`,
  \`update_email_template\` (saving a new \`stage_changed:<stage id>\`
  creates it), \`delete_email_template\` (stage emails only),
  \`preview_email_template\`
- Webhooks: \`list_webhooks\`, \`create_webhook\`, \`update_webhook\`,
  \`test_webhook\`, \`delete_webhook\`
- Ad-platform conversion tracking: \`list_conversion_connections\`,
  \`create_conversion_connection\`, \`update_conversion_connection\`,
  \`test_conversion_connection\`, \`delete_conversion_connection\`;
  the opt-out list: \`suppress_conversions\`,
  \`list_conversion_suppressions\`, \`delete_conversion_suppression\`

## The REST surface

Every path below is under ${base}/api/v1, answers JSON, and refuses an
unauthenticated caller with 401. Bodies are JSON, except an attachment's.

- GET /funnels, POST /funnels, GET /funnels/{id}, PATCH /funnels/{id},
  DELETE /funnels/{id} — intake flows, each with its forms' intake URLs and its
  \`fromName\`, \`fromAddress\`, \`replyTo\` and \`notifyRecipients\` overrides
  (empty inherits; the mail provider has to allow sending as \`fromAddress\`),
  and \`approval\` (\`off\`, \`agents\` or \`everyone\`): email held for a
  person to approve. Only a person signed in to Philo changes \`approval\`.
  A funnel holding leads will not delete, and neither will the last one left.
- GET /forms/{id} — an intake form: \`intakeUrl\`, and the page Philo serves
  for it (\`pageUrl\`, \`definition\`), both null when it has none.
- PATCH /forms/{id} (admin) — \`{ definition }\` replaces the page's
  questions; \`{ definition: null }\` stops serving it. A definition has a
  \`title\` and \`questions\`, each with an \`id\` slug, a \`kind\` (contact,
  field, text, file, consent), a \`label\`, and optional \`required\` and
  \`showIf: { question, answers }\`. It must ask for an email or a phone.
  Refused with 422 \`invalid_definition\` and \`key\` naming the part.
- POST /funnels/{id}/import (admin, body \`text/csv\`, at most 2 MB and 2,000
  rows; \`?dryRun=true\` only checks) — files each row as a lead, sending no
  email. Columns: \`name\`, \`email\`, \`phone\` (one of those two
  required), \`source\`, \`stage\` (a stage name), \`created_at\`,
  \`field:<key>\` for a typed field; any other column is an intake key. Any
  row in error files nothing: 422 \`invalid_rows\` lists them.
- GET /funnels/{id}/report?from=&to=&target=&by= — how the funnel performs
  for the leads created from \`from\` to \`to\` (days in the business time
  zone, both inclusive, at most 366; default the last 90 days). A lead counts
  in the funnel it entered; spam is left out, and erased leads are gone. Gives
  new leads by ISO week, each stage's leads reached and in it now, time in
  stage (median and p90 of finished stays, in seconds, and open stays), moves
  by \`person\`, \`rule\`, \`agent\` or \`system\`, a breakdown \`by\` \`form\`
  (default), \`utm_source\`, \`utm_medium\`, \`utm_campaign\` or \`platform\`
  (the largest 25 groups, the rest as \`(other)\`) with conversion to an
  optional \`target\` stage, and close reasons on terminal stages that ask for
  a field. \`model\` (ADR-0037) sets how a UTM or platform breakdown credits
  each lead: \`lead\` (default, the attribution it arrived with), or
  \`first_touch\`, \`last_touch\` or \`linear\` across its website visits
  before it became a lead; \`linear\` gives counts to two decimals, and a lead
  with no visits counts as it arrived. Errors: \`invalid_range\`, \`invalid_by\`,
  \`invalid_model\`, \`invalid_target\`.
- GET /funnels/{id}/fields, POST /funnels/{id}/fields, PATCH and DELETE
  /funnels/{id}/fields/{fieldId}, POST /funnels/{id}/fields/reorder — a funnel's
  typed fields: \`{"key", "label", "type", "options", "intakeKeys"}\`. \`type\` is
  \`text\`, \`number\`, \`date\` (YYYY-MM-DD), \`boolean\`, \`select\` or
  \`multi_select\`; \`key\` and \`type\` never change. \`options\` (choices
  only) are \`{"value", "label"}\` or a bare string. \`intakeKeys\` are the form
  keys that fill the field when a lead arrives, the first one answered winning.
  Deleting a field keeps the values already on leads.
- POST /funnels/{id}/fields/{fieldId}/fill — fills the field from intake
  answers on the funnel's leads that have no value for it; answers
  \`{"filled", "issues"}\`.
- GET /funnels/{id}/checklist, POST /funnels/{id}/checklist, PATCH and DELETE
  /funnels/{id}/checklist/{itemId}, POST /funnels/{id}/checklist/reorder — a
  funnel's screening checklist: \`{"key", "question"}\`; \`key\` never changes.
  Deleting an item keeps the results already on leads. A working aid for
  sorting candidates, not a compliance record.
- GET /funnels/{id}/rules, POST /funnels/{id}/rules, PATCH and DELETE
  /funnels/{id}/rules/{ruleId}, POST /funnels/{id}/rules/{ruleId}/preview,
  POST /funnels/{id}/rules/{ruleId}/enable — stage rules:
  \`{"fromStageId", "condition", "hours", "answers", "visitPath", "toStageId"}\`. A lead in
  \`fromStageId\` moves once every condition holds. \`condition\` is
  \`time_in_stage\` or \`no_contact\` (hours without contact, counted from the
  later of the last contact and the stage entry), or null with \`hours\` for no
  wait. \`answers\` (up to 10) are conditions on typed fields:
  \`{"field", "op", "value"}\`, where every type takes \`set\` and \`empty\`;
  text \`eq\`; number \`eq\`, \`gt\`, \`gte\`, \`lt\`, \`lte\`; date \`eq\`,
  \`before\`, \`onOrBefore\`, \`after\`, \`onOrAfter\`; boolean \`eq\`; select
  \`in\` and multi_select \`includes\`, with a list of option values; or on
  the checklist: \`{"checklist": "pass"|"flag"|"pending"}\` for the overall
  result, \`{"check": "<item key>", "result": "pass"|"flag"|"unknown"}\` for
  one item. \`visitPath\` (ADR-0037, needs website tracking) is a path
  prefix such as \`/pricing\`, or \`/\` for any page: the lead must have
  viewed a matching page on your site since entering the stage; anything not
  starting with \`/\`, or with \`?\`, \`#\` or a space, is 400
  \`invalid_visit_path\`. A rule must test something. A rule is created off.
  \`preview\` answers \`{"total", "leads"}\`, who it would move now (a body
  with any of the five previews an unsaved edit); \`enable\` takes
  \`{"expectedCount"}\`, the total you showed the person, and is a 409
  \`preview_changed\` with the new \`count\` if more would move now, or a 409
  \`rule_cycle\` naming \`rules\` if a rule with no wait would close a loop of
  such rules. Changing what an enabled rule tests takes \`expectedCount\` the
  same way; \`{"enabled": false}\` turns one off. Leads it moves show actor
  \`rule:<id>\`. A field, or a select option, that a rule names will not
  delete: a 409 \`field_in_use\` naming \`rules\`; nor will a checklist item
  one names (409 \`checklist_item_in_use\`).
- GET /leads — \`?funnel=&stage=&form=&spam=&search=&createdAfter=&createdBefore=&inStageOver=&noContactOver=&noReplyOver=&utmSource=&utmMedium=&utmCampaign=&sort=&order=&limit=&offset=\`.
  \`utmSource\`, \`utmMedium\` and \`utmCampaign\` match \`attribution\` exactly, ignoring case.
  \`createdAfter\` and \`createdBefore\` are inclusive. Each takes a full ISO
  timestamp, or \`YYYY-MM-DD\` for a whole day on the business's clock (its
  time zone setting): the day's start for \`createdAfter\`, its end for
  \`createdBefore\`, so the same day in both is that day.
  Newest first, with a total. \`limit\` defaults to 50, maximum 200. \`spam\`
  defaults to false, so the quarantine is opt-in. \`inStageOver\`,
  \`noContactOver\` and \`noReplyOver\` are whole hours (1 to 8760); a lead
  never contacted (or never replied) counts as over. \`sort\` is \`created\`
  (default), \`stageEntered\`, \`lastContact\`, \`lastReply\` or \`nextStep\`,
  \`order\` is \`desc\` (default) or \`asc\`; leads with no value sort last
  either way. Each lead carries \`stageEnteredAt\`, \`lastContactAt\` (null
  until a contact is logged or an email sent) and \`lastReplyAt\` (null until
  the lead replies by email; auto-replies do not count). Typed fields filter
  as \`f.<key>=value\` (a multi-select: holds that choice), \`f.<key>.gte=\` and
  \`f.<key>.lte=\` (numbers and dates), \`f.<key>.in=a,b\` (choices) and
  \`f.<key>.empty=true|false\`; a choice is named by its value or label, any
  case, and one the field does not offer is refused; \`fieldIssues=true\` keeps leads with an answer
  that did not fit; \`sort=field:<key>\` sorts by one, empties last.
  \`checklist=pass|flag|pending|none\` filters by the overall result (\`none\`:
  the funnel has no checklist) and \`check.<key>=pass|flag|unknown\` by one
  item (\`unknown\` includes not yet answered). Field and item
  filters act on one funnel, \`funnel\` or the default; a key it does not
  define is a 400 \`unknown_field\` (\`unknown_checklist_item\`) naming the key. A filter that does
  not parse is a 400, never a filter silently dropped.
- POST /leads — files a lead by hand: \`name\`, \`email\`, \`phone\`, \`source\`,
  \`funnelId\`, \`stageId\`, \`fields\`, \`fieldValues\`. At least one of email
  or phone. \`fields\` fill typed fields as intake does. Sends no email.
- GET /leads/export — the leads the same filters match (no paging, at most
  10,000), as one \`text/csv\` file: the lead's own columns, \`field:<key>\`
  per typed field, then \`details\` and \`intake\` as JSON. A downloaded file
  is out of erasure's reach.
- GET /leads/{id} — the lead, its attachments and its whole timeline, oldest first,
  and \`related\`: up to 10 other leads with the same email or phone (last ten
  digits), newest first, each with \`matchedOn\`. A hint, never merged.
- GET /leads/{id}/events — the timeline alone, newest first and paged:
  \`?types=note_added,stage_changed&limit=&offset=\`, with a total.
- PATCH /leads/{id} — \`name\`, \`email\`, \`phone\`, \`details\`,
  \`fieldValues\`, \`checklist\`. Null clears a field; the lead must still have an email or a
  phone afterwards. \`details\` and \`fieldValues\` merge by key, null removing
  one; a value that does not fit its field is a 422 \`invalid_field_value\`
  naming the key. \`checklist\` takes \`{"<key>": {"result": "pass" | "flag" |
  "unknown", "answer": "..."}}\` or null to remove one; an answer left out
  keeps the stored one; an item the checklist lacks is a 422
  \`invalid_checklist_item\`. The submitted \`fields\` are the record of
  what the lead sent and are not editable.
- DELETE /leads/{id} — erases the lead with its timeline, details and files.
  204, or 404 if there is no such lead. Permanent: there is no undo, and
  nothing about the lead is kept apart from its id in the server log, though
  backups taken before now still hold it, and so does any webhook receiver
  already sent it — deleting reaches neither. To take a lead out of the funnel,
  move it to a final stage instead.
- POST /leads/{id}/attachments?filename=... — the file is the raw body, typed by
  its Content-Type; up to 10 MB.
- GET /leads/{id}/attachments/{attachmentId} — the file, always as a download.
- DELETE /leads/{id}/attachments/{attachmentId} — removes it for good.
- POST /leads/{id}/stage — \`{"stageId": n}\`. Any stage to any stage. Add
  \`"sendEmail": true\` to send the stage's email to the lead; nothing is sent
  otherwise. The answer's \`stageEmail\` is \`{"status": "sending", "to"}\` or
  \`{"status": "not_sent", "reason"}\` (\`not_requested\`, \`unchanged\`,
  \`no_template\`, \`no_email\`, \`not_configured\`, \`spam\`). Pass the preview's
  \`"emailHash"\` too and the move is refused (409 \`stage_email_changed\`)
  unless that exact email would still go.
- POST /leads/bulk/preview — \`{"leadIds": [1, 2], "action"}\`, up to 200
  leads. \`action\` is \`{"type": "move", "stageId", "sendEmail", "answer"}\`
  (a terminal stage closes them; \`answer\` is one value for the field the
  stage asks for) or \`{"type": "message", "subject", "body", "draft"}\`, whose
  text takes the template placeholders. Answers \`{"preview": {"items",
  "ready", "skipped", "stage"}}\`: each item is \`skipped\` with a reason or
  has a \`hash\` and the \`email\` it would get. Changes nothing.
- POST /leads/bulk — \`{"items": [{"leadId", "hash"}], "action"}\` with the
  previewed action. Answers \`{"results", "done"}\`; a lead that is no longer
  what the preview showed is \`changed\` and left alone. 409 \`bulk_running\`
  while another one is going.
- GET /leads/{id}/stage-email/{stageId} — what that move would offer to send:
  \`{"email": {"to", "subject", "body", "hash"}, "reason": null}\` or \`{"email": null, "reason"}\`.
- GET /leads/{id}/messages — the lead's emails, newest first:
  \`{"messages": [...], "nextBefore"}\`. Page with \`?limit=\` (1-100) and
  \`?before=<nextBefore>\`.
  A message's \`flags\` may hold \`unverified\` (failed DMARC, or claims a business address without passing it), \`unsplit\`
  (a forward kept whole) or \`sensitive\` with \`id_number\`, \`birth_date\`
  or \`document\`: inbound mail that looks like it holds that. A label only;
  nothing is hidden.
- POST /leads/{id}/messages — \`{"subject", "body"}\`, plain text. 201
  \`{"message"}\`, queued and sent at once, retried if the server is down.
  422 \`no_email\` or \`spam\`, 409 \`not_configured\`.
- POST /leads/{id}/messages with \`{"channel", "body"}\` (no subject) writes
  on a chat channel instead, ADR-0034: 409 \`not_on_channel\` until the lead
  started a chat there, 409 \`opted_out\` after they stopped it.
- GET /leads/{id}/channels — the business's chat channels (email is not
  listed), each \`{ channel, capabilities, address, optedOut }\`; address is
  null until the lead is on it.
- POST /leads/{id}/channels/telegram/start-link — \`{ link }\`, a t.me link
  that starts a chat with the business's bot as this lead. Send it to them.
- POST /leads/{id}/channels/{channel}/address — \`{ address }\`: a person
  names the lead's address on a channel the business may open (the gateway);
  409 \`lead_first\` on one the lead must start.
- GET and PATCH /settings/gateway — admin only: \`{ url }\` connects the
  message gateway, \`{ url: null }\` disconnects, \`rotateSecret: true\`
  makes a new secret. Answers \`{ gateway: { connected, url, inboundUrl } }\`
  and, only when it was made, \`secret\`. Outgoing messages are POSTed to
  url as \`{type: "message", id, to, text}\`, signed like webhooks; the
  gateway posts \`{type: "message", from, text, id, token?}\` or
  \`{type: "opt_out", from}\` to inboundUrl, signed the same way.
- GET and PATCH /settings/telegram — admin only: \`{ botToken }\` connects
  a bot (checked with Telegram; 400 \`invalid_token\`, 422
  \`token_refused\`), \`{ botToken: null }\` disconnects. Answers
  \`{ connected, botUsername }\`; the token is never read back.
- POST /leads/{id}/messages/import — the raw body is a .eml file
  (\`Content-Type: message/rfc822\`, at most 10 MB). Filed on the lead as
  \`imported\` mail with its own date; outbound (counts as contact) when its
  sender is one of the business's addresses, else inbound (counts as a
  reply). A forward from the business is split into the messages it carries.
  201 \`{"messages", "duplicates", "dropped"}\`, or 200 with no messages when
  Philo already held it. 400 \`invalid_email\`, 413 \`email_too_large\`.
- GET /messages/unmatched — the review queue: inbound mail that named no
  lead, newest first, each with \`suggestedLeadIds\` (leads with the
  sender's email) and \`attachments\` (files held until it is assigned,
  when they become lead attachments). Paged like the thread.
- GET /messages/{id}/attachments/{attachmentId} — a held file, as a download.
- POST /messages/{id}/assign — \`{"leadId": n}\`: files a queued message on
  the lead. 404 \`message_not_found\` or \`lead_not_found\`.
- DELETE /messages/{id} — discards a queued message or a draft. 204.
- GET /messages/drafts — drafts waiting for approval, across funnels.
- PATCH /messages/{id} — \`{"subject", "body"}\`: edits a draft.
- POST /messages/{id}/approve — \`{"emailHash": "..."}\`, the draft's
  \`draftHash\` as it was read: sends that draft. 409 \`draft_changed\` when
  its subject or body changed since. Only a person signed in to Philo: an
  API key or connector gets 403 \`approval_needs_person\`.
- POST /leads/{id}/messages takes \`"draft": true\` to save without sending;
  where the funnel holds the caller's email the answer's status is \`draft\`.
- POST /leads/{id}/notes — \`{"note": "..."}\`. Append-only. Add
  \`"contact": "call" | "email" | "text" | "meeting"\` when the note records
  reaching the lead; that moves \`lastContactAt\`. A contact note may take
  \`"contactedAt"\` (ISO 8601 with a zone, or a \`YYYY-MM-DD\` date, which
  means some time that day) for a contact logged late: not in the future, not
  before the lead was created. A late entry never
  moves \`lastContactAt\` backwards.
- POST /leads/{id}/not-spam — promotes a quarantined lead and fires the
  notifications that were suppressed when it arrived.
- GET /stages, POST /stages, PATCH /stages/{id}, DELETE /stages/{id},
  POST /stages/reorder — a funnel's stages; \`?funnel=\` picks which, default
  otherwise. A stage holding leads will not delete, and neither will the last one left;
  one a rule names is a 409 \`stage_in_use\` with the rule ids in \`rules\`.
  A stage's \`askFieldId\` (null, or a typed field of its own funnel; another
  is a 400 \`invalid_ask_field\`) is the field the PWA asks a person to fill
  when they move a lead in, such as a close reason on a terminal stage. It can
  be skipped, and moves by rules, the API or agents are never asked. Deleting
  the field clears it.
- GET /stages/{id}/sequence — the stage's follow-up sequence, ADR-0035:
  \`{ sequence: { enabled, businessHours, steps } }\`, each step
  \`{ delayMinutes, channel, subject, body, sendMode, waitForVisit }\`. PATCH (admin)
  takes any of those three; \`steps\` replaces them all (at most 10; delay 0
  to 129600 minutes, from entering the stage for the first step and from the
  previous step after; an email step needs a subject; \`sendMode\` \`draft\`
  by default or \`send\`; \`waitForVisit\` true holds a due step until the
  lead starts a new visit on your website, ADR-0037). A bad step is 400 \`invalid_step\` or
  \`invalid_template\` with its index in \`step\`. A run starts when a lead
  enters the stage while the sequence is on, and stops on a reply on any
  channel, leaving the stage, spam, an unreachable channel, or turning it off.
  With \`businessHours\`, steps wait for Monday to Friday, 9:00 to 17:00 in
  the business's time zone. POST /stages/{id}/sequence/preview (admin) takes
  optional \`steps\` and \`leadId\` and answers \`{ steps: [{ subject, body,
  error }] }\` for that lead or a sample one.
- GET /booking-types — meeting types leads can book, ADR-0036: \`{ types }\`,
  each \`{ id, funnelId, slug, name, durationMinutes, bufferMinutes,
  minNoticeMinutes, horizonDays, availability, location, hostUserId, stageId,
  caldavSet, enabled, url }\`. \`availability\` maps weekday \`"0"\` (Sunday)
  to \`"6"\` to windows like \`"09:00-17:00"\` on the business's clock. POST,
  PATCH /booking-types/{id} and DELETE are admin only; \`caldavUrl\` is
  write-only: a CalDAV calendar or an iCal feed whose busy times are left out
  of the page; put credentials in the URL. Errors: \`invalid_slug\`, \`slug_taken\`,
  \`invalid_availability\`, \`invalid_stage\` (another funnel's),
  \`invalid_host\`.
- GET /leads/{id}/bookings — \`{ bookings }\`, newest first, each
  \`{ id, typeId, typeName, startsAt, endsAt, status: booked|cancelled }\`.
  GET /leads/{id}/booking-links — \`{ links: [{ typeId, name, url }] }\`, the
  lead's own link to each type: it books as them. POST /bookings/{id}/cancel
  cancels and emails the lead a calendar cancellation; 409
  \`already_cancelled\`. A booking sets the lead's next step to the meeting
  and may move it to the type's stage. Templates may use
  \`{{booking_link.<slug>}}\`.
- GET /leads/{id}/visits — the lead's website visits, ADR-0037: \`{ visits }\`,
  newest first, each \`{ id, startedAt, lastAt, landingPath, referrerHost,
  attribution, pageCount, pages: [{ path, at }] }\`. Admins configure tracking
  at GET/PATCH /settings/tracking: \`{ enabled, origins, retentionDays }\`,
  and the answer adds \`scriptTag\` to paste on the site. Templates may use
  \`{{track_link "https://…"}}\` for a link that joins the visit to the lead.
- GET /leads/{id}/portal-link — the lead portal, ADR-0041: \`{ portal:
  { enabled, link: { url, expiresAt, lastUsedAt } | null } }\`. POST issues a
  new link and voids the old (201; 409 \`portal_off\`); DELETE voids it.
  Templates may use \`{{portal_link}}\`, which reuses the live link and keeps
  it alive. Stages take \`portalLabel\` and \`portalMessage\` (PATCH
  /stages/{id}): what a lead sees as their status; empty shows a neutral line.
  \`portalRequests\` \`{ fields: [fieldKey], files: [{ id, label, help,
  accept: documents|images|any }], meetings: [bookingTypeId] }\` asks the lead
  for what is still missing and offers those meeting types to book;
  answers land in the lead's fields and attachments, with a
  \`portal_answered\` timeline event (keys only; actor \`lead\`).
  Admins configure it at GET/PATCH /settings/portal: \`{ enabled, linkDays }\`.
- GET /chats?status=open|closed|all — website chats, ADR-0038: \`{ chats }\`,
  each \`{ id, status, leadId, leadName, origin, createdAt, lastAt }\`; a
  null \`leadId\` is an anonymous visitor. GET /chats/{id} — \`{ chat,
  messages }\` as the visitor sees them, \`chat.watched\` true while the
  visitor has it open, \`chat.aiPaused\` true once the AI stopped answering it.
  POST /chats/{id}/suggest answers \`{ text }\`, a reply the AI proposes (sends
  nothing). POST /chats/{id}/messages \`{ text }\` answers: on a
  chat joined to a lead it is the lead's message on channel \`webchat\`
  (approval rules apply), else it goes straight to the visitor. POST
  /chats/{id}/typing and /chats/{id}/close. Admins configure the widget at
  GET/PATCH /settings/chat: \`{ enabled, origins, greeting, askContact:
  before|after_first|never, retentionDays, answerPolicy:
  people|ai_draft|ai_live, aiNotes }\`, plus \`scriptTag\`. With \`ai_live\` the AI
  answers visitors from \`aiNotes\`, saved replies and booking links, and
  hands the chat to a person when unsure, asked, or after six answers.
- GET /settings/status (admin, ADR-0039) — \`{ status: { version, database,
  files, migrations: { applied, known }, backups, jobs, update } }\`.
  GET/PATCH /settings/backups (admin, ADR-0039): \`{ enabled, hour, keep }\`;
  the answer adds \`target\` (set by the operator, null when none), \`running\`,
  \`last\` and \`held\` backups. POST /settings/backups/run starts one (202).
- GET /audit (admin, ADR-0039) — who changed the setup, newest first, 100
  at a time (\`?before=<id>\`, \`?userId=\`): \`{ entries: [{ id, at, userId,
  userName, actor, action, target, fields }] }\`. \`fields\` are the names a
  change sent, never values. Kept a year.
- Two-step sign-in (ADR-0039), built-in sign-in only: GET
  /account/second-factor → \`{ secondFactor: { totp, passkeys,
  recoveryCodesLeft, required } }\`. POST /account/second-factor/totp \`{ currentPassword }\` →
  \`{ totp: { secret, uri, qrSvg } }\`; POST .../totp/confirm \`{ code }\` →
  \`{ recoveryCodes }\` (shown once). POST .../recovery-codes and .../remove
  take \`{ code }\`. Admins: GET/PATCH /settings/security
  \`{ requireSecondFactor }\` (409 \`enroll_first\` until their own is on),
  DELETE /users/{id}/second-factor. Passkeys: GET /account/passkeys →
  \`{ passkeys: [{ id, name, createdAt, lastUsedAt }] }\`; POST
  /account/passkeys/options \`{ currentPassword }\` → \`{ options }\` for
  navigator.credentials.create (binary as base64url); POST /account/passkeys
  \`{ response: { id, response: { clientDataJSON, authenticatorData,
  publicKey (null if getPublicKey() is), publicKeyAlgorithm, transports } }, name }\` → \`{ passkey,
  recoveryCodes }\`; DELETE /account/passkeys/{id}.
- GET /desk — open conversations, ADR-0038: \`{ items, people }\`. Each
  item \`{ key, kind: lead|chat, leadId, chatId, name, channel, lastAt,
  waiting, preview, claim }\`: leads whose last message came in unanswered,
  and open website chats. \`claim\` is \`{ userId, name, at }\` or null; it
  lapses after 30 minutes without a message from its holder. POST
  /desk/{lead|chat}/{id}/claim, /release and /typing. GET /desk/events
  streams presence, typing, claims and changes.
- GET /saved-replies — \`{ replies }\`, each \`{ id, title, body, updatedAt }\`.
  POST /saved-replies/{id}/render \`{ leadId? }\` answers \`{ text }\` filled in
  like a stage email (with no lead, the name reads "there"). Admins write
  them with POST, PATCH and DELETE.
- GET /leads/{id}/sequence — \`{ run }\`, the lead's latest run or null:
  \`{ status: active|done|stopped, stepsTaken, steps, nextAt, stopReason }\`.
  POST /leads/{id}/sequence/stop stops it.
- GET /ai — \`{ enabled, locked }\`: whether an admin has turned AI on, and
  whether the server's operator locked it off (\`PHILO_AI=off\`). Locked, every
  AI request and all of /settings/ai answer 409 \`ai_locked\`, and chats are
  answered by people whatever \`answerPolicy\` says.
- GET and POST /ai/leads/{id}/brief — a model's short brief of one lead,
  kept until rewritten; \`stale\` once the lead has changed. POST asks for a
  fresh one: 409 \`ai_off\` or \`busy\`, 429 \`limit_reached\`, 502
  \`model_failed\`. It never changes the lead.
- POST /ai/leads/{id}/reply — \`{ instruction? }\` (at most 500 characters):
  the model drafts an email to the lead into the approval queue, actor
  \`ai:<user id>\`. Always a draft; a person approves it to send. 409
  \`no_email\` or \`not_configured\` before the model is asked.
- POST /ai/leads/{id}/fields — suggested values for the lead's empty fields,
  each \`{ field, label, value, quote }\`, where \`quote\` is the words it
  was read from. Values fit the field as a person's would. Nothing is written:
  PATCH the lead to accept one.
- POST /ai/leads/{id}/next-step — a proposed \`{ at, note, reason }\`
  (today to 90 days out) or null. Nothing is written: set it with the
  lead's next-step update.
- POST /ai/search — \`{ text, funnelId? }\` (text at most 300 characters):
  answers \`{ query }\`, a lead-list search in the PWA's search syntax,
  written from the funnel's names alone (no lead data is sent). Read it
  before running it; nothing runs on its own.
- GET and PATCH /settings/ai, POST /settings/ai/test — admin only: the
  model endpoint (any OpenAI-compatible base URL, a model name, a write-only
  \`apiKey\`, \`enabled\`, \`dailyLimit\`). AI in Philo only proposes; an agent
  connected here is already a model and needs none of it. A field's
  \`aiExcluded\` keeps its values out of every model request.
- GET /settings/email/templates, GET and PATCH /settings/email/templates/{trigger},
  DELETE /settings/email/templates/{trigger},
  POST /settings/email/templates/{trigger}/preview — a funnel's templates:
  the two arrival emails and any \`stage_changed:<stage id>\` emails, which a PATCH
  creates (subject and body both) and a DELETE removes. \`?funnel=\` as above.
  Each email goes with a plain-text part: made from the rendered HTML, links
  as \`label (url)\`, unless \`textBody\` holds its own Handlebars source
  (not escaped; null goes back to the made text). A preview answers \`text\`,
  \`textGenerated\` and \`generatedTextSource\` (the body's source as text).
- GET /events — every change as Server-Sent Events while you hold it open,
  \`?funnel=\` to narrow it. Each event is named by its type and its data is the
  JSON a webhook would receive. The server ends the stream after 15 minutes;
  reconnect.
- GET /agent-events?name=lead.created&arguments={json}&after=<cursor> — what
  MCP events are read from, kept seven days: \`{"events": [...], "cursor": n,
  "truncated": false, "hasMore": false}\`. Leave \`after\` out to start from now.
  GET /agent-events/subscriptions lists webhooks agents asked for (yours, or
  everyone's for an admin) and DELETE /agent-events/subscriptions/{id} ends one.
- GET /webhooks, POST /webhooks, PATCH /webhooks/{id}, DELETE /webhooks/{id},
  POST /webhooks/{id}/test —
  \`{"url": "https://...", "funnelId": n, "events": ["lead.created", ...],
  "authHeader": {"name": "Authorization", "value": "Bearer ..."}}\`;
  \`funnelId\` and \`events\` left out mean every funnel and every type, and
  \`authHeader\` is optional. The answer to POST carries the signing
  \`secret\`, once. PATCH takes only \`{"authHeader": {...}}\`, or null to
  remove it; a webhook lists the header's name as \`authHeaderName\`, never
  its value.
- GET /funnels/{id}/conversions, POST, PATCH and DELETE
  /funnels/{id}/conversions/{connectionId}, POST .../{connectionId}/test — a
  funnel's ad-platform connections, Meta or Google: \`{"provider": "meta",
  "config": {"datasetId": "..."}, "secret": {"accessToken": "..."},
  "stageEvents": [{"stageId": n, "eventName": "..."}], "clickIdKeys":
  {"lead_id": "<intake key>", "fbc": "<intake key>"}}\`, or
  \`{"provider": "google", "config": {"customerId": "123-456-7890"},
  "secret": {"serviceAccountKey": "<key file JSON>"}, "stageEvents":
  [{"stageId": n, "eventName": "<conversion action ID>"}], "clickIdKeys":
  {"gclid": "<intake key>"}}\`. A Google connection may instead sign in
  through the operator's OAuth client: \`"config": {"auth": "oauth",
  "clientId": "..."}, "secret": {"clientSecret": "..."}\`, then a person opens
  the \`url\` from POST .../{connectionId}/google/authorize in a browser.
  Created off; PATCH
  \`{"enabled": true}\` turns one on. A lead entering a listed stage is sent
  once per event, as the platform's own ids and SHA-256 hashes of the
  identifiers in \`contactFields\` (\`["email", "phone"]\` by default; \`[]\`
  for ids only), never its name, details or field values, and by default only
  if it carries an id the platform issued. The secret is never answered back.
- GET /conversions/suppressions, POST, DELETE /conversions/suppressions/{id}
  — the ad-platform opt-out list, hashes only. POST \`{"email": "..."}\`,
  \`{"phone": "+1 ...", "countryCode": "1"}\` or \`{"leadId": n}\` (any
  user); nobody matching it is ever sent, whatever their consent answer, and
  entries outlive the lead. Listing and removing need an admin.
- GET /views, POST, PATCH /views/{id}, DELETE /views/{id} — saved views on
  the lead list (any user): \`{"name": "...", "query": "<search box text>",
  "sort": "nextStep", "order": "asc", "shared": false}\`. GET answers the
  shared views and the caller's own. The query is the PWA's search syntax,
  stored and never run by the server. A shared view changes only by the user
  who saved it or an admin.

## Changes, as they happen

Types: \`lead.created\` (a form submission, a lead filed by hand, or one
promoted out of spam), \`lead.updated\` (contact, details, a note or a file),
\`lead.stage_changed\` (with \`data.from\`, which may be another funnel),
\`lead.deleted\` (\`data.leadId\` only), \`funnel.changed\` (its stages or
name) and \`lead.message\` (an email received or sent on a lead:
\`data.leadId\` and \`data.message\` with \`id\`, \`direction\`, \`kind\`,
\`status\`, \`auto\` and \`at\`, never the subject, body or addresses; read
GET /leads/{id}/messages for those, and a \`lead.updated\` follows it)
and \`lead.visited\` (a known lead started a new visit on your website,
when website tracking is on: \`data.leadId\` and \`data.visit\` with \`id\`,
\`landingPath\`, \`referrerHost\`, \`startedAt\` and \`alert\`, true for
the first visit in 24 hours, the one people get a "back on site" alert for).
Quarantined leads produce none. \`actor\` says who made the change, as
the lead timeline does: \`user:<id>\`, \`api_key:<id>\`, \`oauth:<client_id>\`,
\`form:<form_key>\`, \`rule:<id>\` (a stage rule) or \`system\` (a reply the
mail receiver filed by itself) — a receiver that writes back can skip its own changes by
it. A body looks like:

    {"id":"<uuid>","type":"lead.stage_changed","occurredAt":"...","actor":"api_key:2",
     "funnelId":1,"data":{"lead":{...},"from":{"id":3,"name":"New","funnelId":1}}}

A webhook delivery is a POST of that body with \`X-Philo-Event\`,
\`X-Philo-Delivery\` (the event id), \`X-Philo-Timestamp\` (Unix seconds) and
\`X-Philo-Signature: sha256=<hex>\` — HMAC-SHA256 of \`<timestamp>.<body>\` with
the secret. A webhook with an \`authHeader\` also sends that header, as given,
for a receiver that authenticates by a fixed key instead of the signature; the
signature is still there. Answer 2xx within 10 seconds; anything else is retried twice, after
10 and 60 seconds. Delivery is best-effort and does not survive a restart, so
reconcile against GET /leads if missing a change matters.

Your credential acts for the person who created the key or approved your
connector, with exactly their authority: everything they can do in the app, you
can do here, including the mail server settings and API keys. What you do is
recorded on each lead's timeline as your credential, not as them.

- GET /auth/principal — whose credential this is, how the timeline names it, and
  \`appUrl\`, where a person opens Philo.

## Things that will trip you up

- **Stage names are the operator's.** They can be anything. Read \`list_stages\`
  rather than assuming New / Contacted / Qualified / Closed.
- **\`search\` is FTS5, not a query language.** Whole words and word prefixes over
  name, email, phone and the answers in \`fields\`. Type the words, not operators.
- **A lead you create sends no email.** Both templates are written for something
  that just arrived; an acknowledgment would thank someone for a submission they
  never made. Only an intake submission, or a promotion out of spam, sends mail.
- **The timeline is append-only.** A note cannot be edited or removed.
- **Errors are codes.** \`{"error":"not_found"}\`, \`{"error":"invalid_stage"}\`, and
  so on — over MCP, as the text of an error result. Read the code; it says which
  argument to fix.

## Where the rest is written down

- Product and architecture: docs/DESIGN.md in the repository
- Deployment, backup and environment variables: docs/DEPLOYMENT.md
- Source: https://github.com/philocrm/philo
`
}
