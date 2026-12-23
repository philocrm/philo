# philo — Agent Guide

This file is for AI coding agents working on this codebase. Read it before making changes.

## Sync with origin — before and after every task

**Before doing anything else in a session** — before reading issues, branching, or editing a single file — make the local checkout match origin. Skip only if the human EXPLICITLY says to work offline or against a stale state.

```bash
git fetch origin
git status --porcelain        # MUST be empty before switching branches
```

- If `git status --porcelain` prints anything, **STOP.** The tree is dirty — do NOT `git checkout`. A checkout from a dirty branch can silently carry uncommitted edits onto `main`. Tell the human; let them commit, stash, or discard first.
- Only with a clean tree, update the default branch:

  ```bash
  git checkout main && git pull --ff-only origin main
  ```

- If `git pull --ff-only` fails, local `main` has **diverged** from `origin/main`. STOP and tell the human. Never force-push, hard-reset, or rebase to force it.
- **Resuming mid-task on a feature branch?** `git fetch` is still mandatory, but stay on that branch — don't switch to `main`. Only rebase/merge onto it when asked. The non-negotiable part is that `main` is current before cutting a NEW branch.

**After a PR merges, or after tearing down a git worktree,** bring local `main` back in line with `origin/main` — from the primary checkout, AFTER leaving the worktree (`main` can't be checked out in two worktrees at once), clean tree only:

```bash
git checkout main && git pull --ff-only origin main
```

This applies to every agent and session unless explicitly told otherwise.

## Project Overview

Philo is a self-hosted, open-source **CRM**, deployed as **one instance per
business**. The open-source build is single-tenant, and stays so: it serves the
operator's one business. Tenancy is a provider, not an assumption
([ADR-0027](docs/adr/0027-tenancy-provider-and-backends.md)): the core asks a
`TenancyProvider` for each request's tenant context, and the built-in
`SingleTenantProvider` always answers the same one. Multi-tenant hosting is
built outside this repository against that interface, never in it. So new code
reads tenant state (settings, keys, the database and file store) from the
tenant context, never from a module-level singleton; every other
simplification that one business per instance allows should still be taken.

**Status: the MVP is built.** Intake, leads and funnel, the PWA, push, email,
API keys, MCP, and the OAuth server shipped first; the roadmap's later phases
follow in tagged releases. Work is tracked as GitHub issues. The design document lives in
`docs/`, and contested architectural calls are recorded in `docs/adr/`. Read
both before proposing implementation work — a change that contradicts an
accepted ADR needs a superseding ADR, not a patch. The order of feature work
after the MVP is [docs/ROADMAP.md](docs/ROADMAP.md): take the next unticked
slice, and do its design step first.

First production use case: pre-screening driver applicants for a trucking
company. Second (future) use case: sales CRM for a consulting practice.
The data model must not paint the second case into a corner, but we do not
build for it yet.

## No real-world names in repo content

This is a public open-source repository. Never reference real-world
businesses, individuals, domains, or other identifying details of any
deployment in docs, plans, issues, code, comments, tests, or fixtures —
describe use cases generically ("a small trucking company", "the operator")
and use `example.com`-style placeholder domains. Two exceptions: the
maintainer's GitHub handle in functional files (CODEOWNERS, trust lists),
and other open-source projects (e.g. Ollie), which may be referenced freely
— link to the project on first mention in each document.
If deployment-specific detail is needed to do the work, it belongs in the
conversation, not the repo.

## Naming — decided, do not relitigate

| Thing | Value |
|---|---|
| Product name (UI, docs, emails) | Philo |
| Org / repo | `philocrm/philo` |
| Binary / package | `philo` |
| Docker image | `ghcr.io/philocrm/philo` |
| Env var prefix | `PHILO_` |
| Database name | `philo` |
| PWA `short_name` | Philo |
| Config dir | `~/.config/philo/` |

## Scope Guardrail — a CRM, not a regulated workflow

Philo stores what an operator chooses to keep about a lead — details added
as the lead moves through the funnel, and file attachments
([ADR-0008](docs/adr/0008-lead-details-and-attachments.md)). What to keep is
the deployer's decision; Philo takes no position on it
([ADR-0027](docs/adr/0027-tenancy-provider-and-backends.md)). What this
repository does not build, permanently:

- Implement compliance-mandated forms or record-keeping workflows
- Run or integrate background checks, consumer reports, or similar
  third-party screening
- Hardcode use-case-specific PII as schema columns — sensitive data lives
  only where the operator puts it: free-form `details`, or the typed fields
  a funnel defines ([ADR-0014](docs/adr/0014-typed-fields-checklists-stage-timers.md)).
  Philo ships and seeds no field definitions or checklist items of its own.

Lead data leaves the instance only where an admin configured it: email and
webhooks to destinations they chose, and ad platforms
([ADR-0015](docs/adr/0015-conversion-tracking-integrations.md)) only as
platform-issued ids and SHA-256 hashes of email and phone, never names,
details or field values. An MCP event
([ADR-0043](docs/adr/0043-mcp-events.md)) goes where a person's agent asked for
it, so it carries ids, times and flags, never anything about or from the lead.
A push goes through the browser vendor's service, so it says only what happened
and the device fetches the rest ([ADR-0046](docs/adr/0046-push-alerts-name-no-one.md)).
A conversion adapter never widens what the core
sends; anything past ADR-0015's bounds needs a new ADR. Consent for ad
measurement is the operator's job; Philo builds no consent record-keeping.

If you find yourself building a regulated workflow or a hardcoded PII column,
stop and flag it to the human instead of building it.

## Build and test

Node 24.7 or newer. Everything runs from the repo root. The layout is
[ADR-0006](docs/adr/0006-headless-server-sdk-clients.md): a headless server, an
SDK that tracks it, and two clients of the SDK.

| Workspace | Package | What it is |
|---|---|---|
| `packages/server` | `@philo/server` | Headless: `/api/v1`, form intake, the OIDC IdP and its dialogs |
| `packages/contracts` | `@philo/contracts` | Types only: the tenancy and storage interfaces the core depends on (ADR-0027). No runtime code, no server dependency |
| `packages/sdk` | `@philo/sdk` | Typed API client and OIDC helpers. Every client reaches the API through it |
| `apps/web` | `@philo/web` | The PWA — the human UI |
| `apps/mcp` | `@philo/mcp` | The MCP server — the agent UI |
| `apps/standalone` | `@philo/standalone` | Hosts all three on one origin: the container image |

**A change to an API response shape changes the SDK in the same PR.** The SDK's
copied bounds are checked against the server's by
`packages/server/test/sdk-limits.test.ts`. Workspaces consume each other from
source in dev and tests (the `source` export condition, aliased in the Vitest
configs) and from `dist` in builds.

```bash
npm install          # every workspace
npm test             # vitest, every workspace
npm run typecheck    # tsc, every workspace
npm run lint         # oxlint --deny-warnings
npm run build        # sdk, server, mcp, web, standalone — in dependency order
```

**Run test, typecheck, lint and build before calling anything done**, and run
`npm test` after each meaningful change rather than saving it for the end. CI
runs the same four on every PR, plus a container build that must boot and
answer `GET /version`.

Narrow the loop while iterating:

```bash
npm test --workspace packages/server -- leads   # one file, by name substring
npm run dev                                     # standalone (API + MCP) in watch mode on :3000
npm run dev --workspace apps/web                # Vite with HMR, proxying the API and IdP to :3000
```

Local state lands in `apps/standalone/data` (gitignored) — `npm run dev` runs in
that workspace, so the default relative data dir resolves against it, not the
repo root. Deleting that directory is how you get a fresh first-boot instance:
the IdP's setup dialog, seeded stages and all.
`npm run seed:demo` fills a fresh data directory with made-up sample data
(funnels, fields, checklist, rules, leads with history, a third funnel left
empty) and prints the admin to sign in as. It refuses a database that already
has an account. Use it when a UI change needs a screen with data and one
without.

Schema changes go through drizzle-kit and have rules of their own, including one
about the FTS triggers that will silently break search if ignored — see
[CONTRIBUTING.md](CONTRIBUTING.md) before touching `packages/server/src/db/sqlite/schema.ts` or `pg/schema.ts`.

## Shippability Bar

"Done" means **all** of:
- No correctness, security, or data-loss bugs
- Critical paths covered by tests
- No broken contracts (API, schema, public types)

Style, taste, micro-optimizations, and refactor opportunities are **not**
shippability blockers. They get noted in the PR description under `## Notes`
if worth mentioning, then discarded. They do **not** become GitHub issues
unless the user explicitly files one. The backlog is not a landfill for robot
homework.

### Merge bar

A PR is mergeable only when, **on its current tip commit**:

1. CI (typecheck, lint, test, build) is green, and
2. The change has had a review (self-review or a subagent review) whose
   findings are classified by the Triage Rules below, with no blockers left.

GitHub enforces neither: `main` has no ruleset or branch protection, so no
status check or approval is required to merge. Holding to this bar is on
whoever merges. A new push resets it: re-check CI and review the new tip.

A finding you believe is wrong gets a reply on its thread with the concrete
reason; escalate to the user rather than merging over it. A fork PR is
untrusted input: read it in full before running anything from it, and leave
merging a fork PR from an outside contributor to a human.

## Triage Rules

Every review finding (self-review or subagent review) is classified:

- **blocker** — violates the Shippability Bar. Must fix before merge.
- **significant** — meaningful issue that affects maintainability or correctness in edge cases. Fix in-PR if < 30 min; otherwise stop and discuss with the user. Never defer with a "tracked elsewhere" handwave.
- **nit** — style, taste, micro-opt, refactor opportunity. Note in PR `## Notes` if a pattern, otherwise discard. Never file as an issue.

**Hard cap: 2 review iterations.** If iteration 2 still finds blockers, stop
and escalate to the user. Looping further is a sign the change needs human eyes.

## Release Workflow

Trunk-based. Three skills cover the workflow:

- **`/work-issue <N>`** — default unit of work. One issue → branch off main → PR back to main → self-merge once the merge bar is met.
- **`/sprint-plan`** — exception, for cross-cutting work that must land atomically. Plans + executes on a feature branch, one PR to main.
- **`/cut-release`** — when main has accumulated enough work to ship. Bumps version, tags, generates release notes. No release branch involved.

### Versioning — `/cut-release` owns the version, nothing else

**Only `/cut-release` changes the version.** Feature and fix PRs never touch
it, however large the change — a `/work-issue` or `/sprint-plan` branch that
bumps the version is wrong even when the increment it picked would have been
the right one. Between releases, the version on `main` is the last released
version.

- **Version file: the root `package.json` `"version"` field** — the single
  source of truth. The server reads it at runtime to serve `GET /version`, so
  one bump ships everywhere with no second file to update.
- **`0.0.0` means nothing has been released yet.** The scaffold set that
  baseline rather than claiming a number it hadn't earned; the first
  `/cut-release` minor bump lands on `0.1.0` and tags `v0.1.0`.
- **Workspace `package.json` files carry no `version` field**, deliberately.
  They are private workspace packages; giving them a version
  creates a second number that drifts from the first. Leave them alone.

Increment rules — applied by `/cut-release`, not by the PR that motivates them:

- **Patch (x.y.Z):** bug fixes only, no new API surface or features
- **Minor (x.Y.0):** any new feature, endpoint, or UI capability

## Commit Style

- Use `feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:` prefixes
- **Sign off every commit** with `git commit -s` — this repo enforces DCO; a CI check blocks merge for any commit lacking a valid `Signed-off-by` trailer matching the commit author.
- Co-author with the current model name:
  ```
  Co-Authored-By: Claude with <model-name>
  ```
