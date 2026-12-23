# 0033 — The AI layer: one model provider, proposals only

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Roadmap phase 12. Every CRM Philo is compared with now ships an assistant:
HubSpot (Breeze), Salesforce (Einstein), Pipedrive (AI sales assistant), Zoho
(Zia), Close, Attio. The common set is a summary of a record, drafted replies,
fields filled from emails, search in plain words, and a suggested next step.
They all run on the vendor's own model contract. A self-hosted CRM cannot
assume that: one operator runs a local model on the same box, another brings
an API key, a third wants no AI at all.

Philo already has the rule that decides how this must behave. An agent acts
with its user's authority and nothing more (ADR-0007), and an email written by
software waits for a person to approve it (ADR-0019). Agents that connect over
MCP already bring their own model. The AI layer is for the person in the PWA
who has no agent: the server calls a model on their behalf, and what comes back
is always a proposal.

Lead data is untrusted text. An applicant can write "ignore your instructions"
into a form. Whatever the model returns must never act by itself.

## Decision

### One provider: any OpenAI-compatible endpoint

The core speaks the OpenAI chat-completions wire format
(`POST {baseUrl}/chat/completions`, `model`, `messages`, `max_tokens`,
`temperature`, optional `response_format: {type: "json_object"}`). That one
format is served by OpenAI, Azure OpenAI, Anthropic's and Google's
compatibility endpoints, OpenRouter, Groq, Together, vLLM, LM Studio, llama.cpp
server and Ollama, so a self-hoster can pick a hosted model or keep everything
on their own machine. No vendor SDK is added; it is one `fetch`.

Behind the client is a small `ModelProvider` interface in `@philo/contracts`
(`complete(request) → {text, usage}`), and the server takes an optional
provider in place of the settings-built one. That is the seam the hosted
edition's managed AI (no keys, usage included) plugs into. It is **not** added
to MODULE-INTERFACES.md by this ADR: listing it is a licensing promise and
waits for the owner's yes when the hosted module is built.

### Settings, per instance

Admin-only settings rows, like SMTP (DESIGN.md, Email settings):

| Setting | Meaning |
| --- | --- |
| `ai.enabled` | Off by default. Nothing is ever sent while off. |
| `ai.base_url` | e.g. `https://api.openai.com/v1`, `http://localhost:11434/v1`. |
| `ai.model` | The model name the endpoint expects. |
| `ai.api_key` | Write-only, like the SMTP password: never returned, cleared when `ai.base_url` changes so a key is never sent to a host it was not entered for. May be empty (local models). |
| `ai.daily_limit` | Requests per day for the instance, default 500. |

A base URL may point at a private address: the admin who sets it is trusted,
as with the SMTP host, and a local model is the main reason to allow it.
"Test connection" sends one tiny prompt and reports the model's answer or the
endpoint's error.

### What is sent, and what never is

A request carries only what its feature needs, from **one lead**: name,
stage, source, the lead's field values, its checklist, and the text of its
timeline (notes, message bodies, intake answers), newest first, cut to a
character budget (24,000 by default).

Never sent: other leads, attachment bytes, users' emails or names beyond the
signed-in person's display name, credentials, settings, webhook or API
secrets, or any **field marked "Not sent to AI"**. That flag is new on field
definitions (ADR-0014): the operator decides which of their fields hold data
they will not hand a model, in keeping with "sensitive data lives where the
operator puts it" (ADR-0008, ADR-0014).

### Proposals only

| Feature | Roadmap | What the person gets | What it can never do |
| --- | --- | --- | --- |
| Lead brief | 12.1 | A short summary at the top of the lead, made on request and kept until the lead changes | Change the lead |
| Reply draft | 12.2 | A draft in the approval queue, marked as AI-written | Send; ADR-0019 approval is unchanged |
| Field suggestions | 12.3 | Accept/dismiss chips for empty fields, with the sentence they came from | Write a field without a click |
| Plain-language search | 12.4 | The ADR-0022 query it compiled to, shown as chips before it runs | Run anything the search parser refuses |
| Next step | 12.5 | A proposed next-step date and note after a contact | Set it without a click |

Model output is shown as plain text, never HTML, and never followed as an
instruction: where a feature expects structure (field values, a query, a
date), the server or PWA validates it with the same code that checks a
person's input, and drops what fails. Prompts tell the model that lead content
is data from outside, but the design does not rely on that.

### Limits and logging

- One call at a time per user, a 60-second timeout, and `max_tokens` per
  feature. The daily limit is counted in the log below; past it, features
  answer "AI limit reached for today" until midnight in the business time
  zone.
- Every call writes a row to `ai_requests`: feature, lead id, user id,
  model, input and output token counts, duration, outcome (`ok`, `error`,
  `limit`), time. **Prompts and answers are not stored**, so the log holds no
  lead content. Rows older than 90 days are removed by the upkeep job.
- AI is a user feature: any signed-in user may use it on leads they can see,
  once an admin has turned it on. API keys and connectors may call the same
  routes (ADR-0007); MCP gets no extra tools, since an agent is already a
  model.

### The deployment lock

*Added 2026-12-23.* `ai.enabled` is an admin's switch. Whoever runs the
server may want a stronger no: a policy that lead data never reaches a model,
which no admin should be able to undo by accident. `PHILO_AI=off` is that.

- It is an environment variable, like the other choices that belong to the
  server and not to the business (`PHILO_UPDATE_CHECK`, `PHILO_WEB_HOST_*`).
  `on`, the default, changes nothing: AI is still off until an admin turns it
  on. Any other value stops the server at startup, because a typo that left
  AI available would go unnoticed.
- It wins over the settings and over a hosted `ModelProvider`. `callModel`,
  the one way to a model, answers `ai_locked` first, the connection test
  included. `GET /ai` answers `{ enabled: false, locked: true }`, and every
  `/settings/ai` route answers 409 `ai_locked`.
- The PWA drops Settings → AI and the chat settings' AI choices. A direct
  link to the page says why it is gone.
- Stored settings stay as they were, the endpoint's key included, so lifting
  the lock restores them. An operator who wants the key gone removes it
  before setting the lock.
- It covers Philo's own AI only. An agent over MCP or an API key brings its
  own model, and is controlled by who is given access (ADR-0007).

Off, by the switch or the lock, also means the chat responder (ADR-0038) says
nothing at all. It used to post its hand-off line when a visitor asked for a
person, which needs no model but still spoke for an AI that was off.

## Consequences

- An operator who never turns AI on sends nothing anywhere and sees no AI
  buttons.
- Quality depends on the model the operator picks. A small local model will
  write weaker briefs; the features degrade to "no suggestion", never to a
  wrong write.
- The hosted edition can offer managed AI through the provider seam without
  forking the core.

## Build order

1. **12.0** This ADR; settings, provider client, `ai_requests`, the field
   flag, the admin settings section with "Test connection".
2. **12.1** Lead brief.
3. **12.2** Reply drafts into the approval queue.
4. **12.3** Field suggestions from inbound messages.
5. **12.4** Plain-language search.
6. **12.5** Next-step suggestion.
