# 0037 — First-party website activity

- **Status:** Accepted
- **Date:** 2026-12-22
- **Supersedes:** the part of [ADR-0018](0018-lead-attribution.md) that ruled
  out Philo's own tracking (Option C there), as the maintainer decided on
  2026-12-21. ADR-0018's first-touch `attribution` record and its snippet
  stay as they are.

## Context

ADR-0018 gives each lead the source of the visit that ended in a form. It
cannot say that a lead came back to the pricing page twice this week, or
which visits before the form mattered. Sales teams act on exactly that: "back
on the site" is one of the strongest signals a CRM shows, and HubSpot,
Pipedrive (LeadBooster), Zoho (SalesIQ) and Freshsales all ship it. Every one
of them does it with a third-party script and cookie, and most send the data
to their own cloud.

Philo can do the same job with less data. It is self-hosted, so the visits
stay with the business. It knows which visitors became leads, so it can keep
a lead's journey and drop everyone else's quickly.

Roadmap phase 16 asks for one Philo-served script, a first-party visitor id,
page views per visit, joining visits to a lead, Global Privacy Control and Do
Not Track honored, a consent hook, anonymous visits deleted after a set
period, and erasure that removes a lead's visits. Phase 17's chat widget will
ride on the same script.

## Options considered

### Option A — A cookie set by Philo's own domain

The script calls Philo, and Philo sets a cookie on its own domain.

- Con: that is a third-party cookie on the operator's site. Browsers block
  or partition it, so it would not survive, and it is the pattern privacy
  law and users trust least.

### Option B — An id in the site's own storage (chosen)

The script keeps a random id in the site's `localStorage`, first-party to the
operator's own site, and sends it with each page view.

- Pro: no cookie at all. It survives where third-party cookies do not, and it
  is one site's id: it cannot follow anyone across sites.
- Con: a visitor who clears site data, or uses another browser, starts over.
  Acceptable: the join to a lead re-links them on their next form.

### Option C — Fingerprinting or IP-based ids

- Con: covert, unreliable, and exactly what GPC and privacy law are aimed at.
  Ruled out.

## Decision

**Option B.**

### The script

- Served by Philo at `GET /t.js`, cached a day. The operator adds one tag:
  `<script src="https://crm.example.com/t.js" async></script>`. The same
  script does what ADR-0018's snippet does (fills attribution and the visitor
  id into forms that post to Philo), so the pasted snippet is no longer
  needed, though it keeps working. Phase 17 adds the chat widget to it.
- **It does nothing when the browser sends Global Privacy Control or Do Not
  Track**: no id, no page views. The forms still work, with attribution, as
  ADR-0018's snippet would. The server also drops any page view sent with
  `Sec-GPC: 1` or `DNT: 1`.
- **Consent hook.** With `data-consent="wait"` on the tag, it waits until the
  site calls `philo('consent')`; `philo('revoke')` deletes the id and stops.
  Whether consent is needed is the operator's call under their own law, as
  ADR-0018 says for the snippet; the docs say so.
- It sends a page view on load and on history navigation (single-page sites),
  with `navigator.sendBeacon` when the browser has it.

### What a page view carries, and what is kept

`POST /api/t` takes `{ v, p, r?, u? }`: the visitor id (`v`, 22 to 32
characters of `[A-Za-z0-9_-]`), the path (`p`, no query or fragment, at most
500 characters), the referrer's host (`r`, only from another site), and the
UTM tags and click ids from ADR-0018's table (`u`), only on a visit's first
page.

- **No IP address, user agent or page title is stored.** The IP is used only
  for the rate limit, in memory.
- **Visits.** Page views more than 30 minutes apart start a new visit. A
  visit row keeps the visitor id, the lead id (null until joined), start and
  last time, landing path, referrer host, UTM tags and click ids, and a page
  count. Its page views keep the path and the time. At most 100 page views
  are kept per visit and 2,000 visits per visitor id; beyond that, page views
  are counted but not stored.
- **Where page views may come from.** Site tracking is off until an admin
  turns it on and lists the site origins it accepts
  (`https://www.example.com`). Page views from any other origin are refused,
  so another site cannot fill the table. These are instance settings
  (`tracking.*`), not per funnel: visits happen before anyone is in a funnel.

### Joining a visitor to a lead

- **Forms.** The script fills a hidden `_vid` input in each form that posts
  to Philo, and in Philo's own form pages and embeds (ADR-0032). Intake joins
  that visitor's visits, past and future, to the new lead, or to the existing
  lead it matched as a duplicate.
- **Email links.** A link in an email or follow-up step written as
  `{{track_link "https://www.example.com/pricing"}}` gets the lead's reply
  token (the same one booking links use, ADR-0036) as `philo_t`. When the
  script sees `philo_t` on a landing URL, it sends it once with the page view
  and removes it from the address bar. Philo joins the visitor to that lead.
- **Chat** (phase 17) joins the same way, once a visitor gives contact
  details.
- A visitor id joins to one lead. A later join to a different lead (two
  people on one computer) moves only visits from then on.

### Keeping and deleting

- **Anonymous visits are deleted after 30 days** by default
  (`tracking.retention_days`, 1 to 365), by the background job runner, per
  business (ADR-0029).
- **A lead's visits are kept with the lead.** Deleting or erasing a lead
  deletes its visits and page views, by foreign key cascade, and erasure
  also forgets its visitor ids so later page views are not joined again.
- Export and import (ADR-0027) carry the visit tables like any other.

### Order of work

1. **16.1** Settings, `t.js`, `POST /api/t`, tables, the form and email-link
   joins, `{{track_link}}`, the retention job, REST, SDK, MCP.
2. **16.2** Visits on the lead timeline and lead page; a "back on site"
   notification when a lead starts a new visit, at most once a day per lead.
3. **16.3** Visit conditions: a rule trigger "lead visited the site" (with
   an optional path prefix), and a sequence option to wait until the lead
   visits again instead of sending.
4. **16.4** Funnel report breakdowns by first touch, last touch and linear
   credit across a lead's visits before they became a lead.

## Consequences

- Philo now holds behavioural data about people who never became leads, for
  at most the retention period. The defaults keep that short and the data
  thin: paths and sources, no IP, no user agent.
- An operator who never turns tracking on gets none of this and loses
  nothing.
- The script is a Philo-hosted script on the operator's site, which ADR-0018
  avoided. It is opt-in, has no dependencies, and is served from the
  operator's own Philo, not a third party.
- Hosted modules can add company identification from IP and cross-domain
  journeys on top of these tables; neither is in the core.
