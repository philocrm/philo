# 0040 — Translations

- **Status:** Accepted
- **Date:** 2026-12-22
- **Builds on:** [ADR-0039](0039-operator-tooling.md) (18.5 deferred here)

## Context

Roadmap 18.5. Every screen, the sign-in dialog, the pages leads see (forms,
booking, chat widget) and the emails Philo writes itself are English-only,
with words typed straight into the code. The businesses Philo is built for
often work in more than one language, and their leads more so.

Peers set the bar: Twenty, Chatwoot, Cal.com and Plausible let each person
pick a language and fall back to English for anything missing; Cal.com and
Chatwoot show lead-facing pages in the visitor's or the business's language.
All of them keep catalogs as plain files so a contributor can add a language
without touching code.

## Decision

- **Two audiences, two choices.** Staff screens follow each person's own
  language (stored on the account, defaulting to the browser's). Everything
  a lead sees (form pages, booking page, chat widget, emails Philo writes,
  such as booking invites) uses the business's lead language, an admin
  setting that defaults to English.
- **What the operator types is never translated.** Stage names, field
  labels, templates, saved replies and form questions are the operator's
  data, shown as written. Only Philo's own words move to catalogs.
- **No library.** A `t(key, values)` helper over plain TypeScript catalogs.
  The English catalog is the source of truth and its type: a missing or
  misspelt key fails the typecheck. Other languages are `Partial` and fall
  back to English key by key, so a half-done translation still ships.
  Plurals use `Intl.PluralRules` (`{ one, other, … }`); dates and numbers
  use `Intl` with the chosen language. Libraries like Lingui or i18next need
  a build plugin or a runtime several times the size of the helper, for
  features (message extraction, ICU parsing) a typed catalog makes
  unnecessary.
- **Catalogs per area,** one file per language per area (`settings`, `leads`,
  `desk`, …), so one translator's change doesn't conflict with another's.
  Non-English catalogs load on demand, so English users download nothing
  extra.
- **The server has its own small catalog** for the pages and emails it
  renders, chosen per request: the sign-in dialog follows the browser's
  `Accept-Language` among the languages Philo has, lead-facing pages the
  business's lead language.
- **Languages shipped:** English and Spanish. Spanish is drafted by the
  maintainers' tooling and marked as open to native review; other languages
  come as contributed catalog files. The contributor guide says how.
- **A guard against new hard-coded words:** a test lists literal text in
  JSX for screens already moved to catalogs, so a moved screen can't drift
  back.

## Consequences

- Every screen changes once, mechanically. Done area by area, the app is
  mixed English and translated while the work is underway; English users see
  no change at any point.
- Error messages from the API stay as codes (`wrong_code`); the PWA already
  maps codes to words, and those maps move to catalogs.
- MCP and the API stay English: they speak to agents and developers.

## Order of work

1. **18.5a** The helper, catalogs, language on the account and the business,
   the language picker, the app shell, navigation and Settings.
2. **18.5b** Leads: list, search help, lead page, timeline.
3. **18.5c** Desk, chat, reports, the remaining screens.
4. **18.5d** Server-rendered pages and emails: sign-in dialog, forms, booking
   page, chat widget, invites and digests.
