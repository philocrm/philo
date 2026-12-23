# 0046 — Push alerts name no one; the device fetches the details

- **Status:** Accepted
- **Date:** 2026-12-23
- **Amends:** [ADR-0004](0004-push-best-effort-email-guaranteed.md) (what a
  push carries), [ADR-0019](0019-two-way-email.md) (a reply's push names the
  lead), [ADR-0045](0045-post-quantum-cryptography.md) (what web push still
  exposes)

## Context

A push message is encrypted to a P-256 key in the browser and held by the
browser vendor's push service until the device collects it. The standard
(RFC 8291) has no post-quantum form, so a stored message could be opened by a
future quantum computer. A new-lead alert held the lead's name, email address
and phone number.

The connection from the device to Philo does use the post-quantum key
exchange, where the operator's proxy supports it (ADR-0045). So the details can
travel there instead.

## Options considered

### Option A — A plain alert, and nothing else

- Pro: the least to build.
- Con: every alert reads "New lead". The person has to open the app to learn
  whether it matters, which is what the alert was for.

### Option B — The service worker signs in and reads the lead

- Pro: uses the API as it is.
- Con: the worker would need the refresh token, which lives with the page. A
  second copy is a second thing to steal, and two holders of a rotating token
  can sign each other out.

### Option C — A one-use token in the push, traded for the words

- Pro: no stored credential, works with the app closed, and what a recorded
  push reveals has expired long before anyone could open it.
- Con: one more public endpoint.

## Decision

**Option C, with option A's alert as the fallback.**

- The push says what happened, never to whom or in what words: "New lead",
  "Reply received", "A lead is back on your site", "New chat on your website",
  "3 follow-ups due". This holds for every push Philo sends, a failed backup's
  error included. It links to the page by id. `sendPushToUsers` takes both
  forms of an alert, so a new kind of alert cannot be added without writing
  the plain one.
- With it goes a random 256-bit token, a different one for each device. The
  service worker sends it to `POST /api/push/alert` and shows the answer.
- A token works once, for as long as the push service may hold the push (six
  hours). The words are read when the device asks. If the lead is deleted, or
  the device was removed or its account lost access, there is no answer.
- Tokens are kept in memory. After a restart, alerts already sent stay plain.
- The push is marked `mutable`, which is how Safari lets a service worker
  replace a declarative push. If the worker does not run or gets no answer,
  Safari shows the plain alert, so its reliable path (ADR-0004) is kept.
- The in-app stream (`GET /push/live`) still carries the details: it is signed
  in, and never leaves the connection to Philo.

## Consequences

- Neither the push service nor a recording of its traffic holds anything about
  a lead beyond an id and that something happened, and when.
- The details still show on a lock screen once fetched, as before. The phone's
  own notification settings control that.
- An alert opened with no connection to Philo is plain, and so are all alerts
  when the PWA is hosted apart from the API, because the worker asks only its
  own origin.
- A device still running the previous service worker shows the plain alert
  until the app next updates.
