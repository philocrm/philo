# 0026 — An AGPL section 7 exception for modules built on listed interfaces

- **Status:** Proposed (wording pending legal review)
- **Date:** 2026-12-14

## Context

Philo is licensed AGPL-3.0-only. Contributors sign off under the DCO and keep
the copyright in their contributions; there is no contributor license
agreement. That keeps contributing simple, but it means the license terms of
contributed code can only be widened with every copyright holder's consent.

Some deployments want to run code beside Philo that its authors will not
publish: an integration with an internal system, or an operator's own
extension loaded into the server process. Under the plain AGPL, code loaded
into the same process and built against Philo's internals is likely part of a
modified version of Philo, so running it for network users would oblige the
deployer to publish it. Code that only calls Philo's HTTP API, SDK, webhooks
or MCP server from a separate program is not affected either way.

## Options considered

### Option A — plain AGPL, no exception

- Simplest; no new legal text.
- In-process extensions must be AGPL, or must be rebuilt as separate programs
  talking over the network, which costs latency and makes some things (hooks
  inside a request or a transaction) impossible.

### Option B — a contributor license agreement

- Lets the project relicense later as needed.
- Adds friction for every contributor, and asks them to trust the maintainer
  with relicensing rights. Rejected: the project keeps DCO, no CLA.

### Option C — an AGPL section 7 additional permission for modules

- A narrow, standard mechanism (compare the GCC Runtime Library Exception and
  the Classpath exception): code that uses only interfaces the project lists
  may be under any license; Philo itself and every change to it stays AGPL.
- Every copyright holder must agree before it is added. Doing it while the
  history has a single copyright holder keeps that cheap; once outside
  contributions arrive they come in under the exception from the start.

## Decision

Option C. [`LICENSE-EXCEPTION.md`](../../LICENSE-EXCEPTION.md) grants the
permission, and [`docs/MODULE-INTERFACES.md`](../MODULE-INTERFACES.md) lists
the interfaces it covers. That list starts empty: an interface joins it only
through an accepted ADR, because listing one is a licensing commitment as well
as an API promise. Contributions are accepted under the AGPL with the
exception (CONTRIBUTING.md), so the DCO sign-off covers it.

## Consequences

- Deployers can run closed modules through listed interfaces while every
  change to Philo itself stays public under the AGPL.
- The `LICENSE` file stays the verbatim AGPL text so that tooling still detects
  it; the exception lives beside it. `package.json` keeps `AGPL-3.0-only`,
  which stays true as a floor (the exception only adds permissions).
- Each module interface is now hard to change: breaking one breaks closed
  modules the project cannot see. Interfaces should be small and versioned.
- Anyone redistributing a fork may drop the exception from their version, as
  section 7 allows; they then may not use it for their changes.
- Revisit if the exception's wording changes after legal review (bump its
  version number), or if outside contributors object to it.
