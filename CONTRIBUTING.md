# Contributing to Philo

Thanks for your interest in contributing.

## Scope

Philo targets **single-business self-hosting** — one business running its own
instance. Multi-tenancy is a permanent non-goal. Contributions that fit that
scope are welcome; features outside it will not be merged into the core.

Philo is a CRM, not a regulated workflow. Compliance-mandated forms or
record-keeping, background-check or consumer-report integrations, and hardcoded
PII columns are out of scope and will not be merged; sensitive data an operator
chooses to keep lives in a lead's free-form `details`
([ADR-0008](docs/adr/0008-lead-details-and-attachments.md)) or in fields the
operator defines for a funnel
([ADR-0014](docs/adr/0014-typed-fields-checklists-stage-timers.md)).

## License of contributions

Philo is licensed under the [AGPL-3.0](LICENSE) with the
[Philo Module Exception](LICENSE-EXCEPTION.md), an additional permission under
section 7 of the AGPL. By contributing, you license your contribution under
those same terms: the AGPL together with that exception. You keep the
copyright in your contribution; there is no contributor license agreement.

## Developer Certificate of Origin (DCO)

All commits must be signed off. Signing off certifies that you wrote the patch
or otherwise have the right to submit it under the project's license (the AGPL
with the Philo Module Exception), per the
[Developer Certificate of Origin](https://developercertificate.org/).

Add a sign-off to each commit:

    git commit -s -m "your message"

This appends a trailer to the commit message:

    Signed-off-by: Your Name <your@email>

The name and email must match your commit author identity. A CI check enforces
this on every pull request — commits without a valid sign-off block the merge.
If you forget, amend the most recent commit with:

    git commit --amend -s --no-edit

## Development setup

Node 24.7 or newer. From the repo root:

    npm install          # every workspace
    npm test             # every workspace's test suite
    npm run typecheck    # every workspace
    npm run lint         # oxlint, whole repo
    npm run build        # sdk, server, mcp, web, standalone — in that order

The workspaces and how they fit are in [AGENTS.md](AGENTS.md#build-and-test)
and [ADR-0006](docs/adr/0006-headless-server-sdk-clients.md).

CI runs typecheck, lint, test, and build on every pull request, plus a
container build that must boot and answer `GET /version`.

Run the standalone host (server and MCP) in watch mode with `npm run dev`; for
the PWA with hot reload, run `npm run dev --workspace apps/web` alongside it.
Vite proxies the API and the IdP to port 3000, and serves the PWA on 5173 — so
set `PHILO_APP_URL=http://localhost:5173` for the sign-in redirect to land
there.

Configuration is environment-driven; every variable is in
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#configuration).

The container is built from the repo root and keeps all state in one volume:

    docker build -t philo:dev .
    docker run -p 3000:3000 -v philo-data:/data philo:dev

## Database changes

The schema is Drizzle, in `packages/server/src/db/sqlite/schema.ts` (`src/db/schema.ts`,
which services import, picks it or the Postgres one). Migrations are plain SQL
in `packages/server/drizzle/`, generated from the schema and committed — the server
applies them at startup and never generates anything at runtime. After editing
the schema:

    npm run db:generate -- --name=short_description

Commit the generated `.sql` file and the `meta/` update together with the
schema change.

Postgres (ADR-0027) has its own schema module, `src/db/pg/schema.ts`, and its
own migrations in `packages/server/drizzle-pg/`. Make the same change there and
run

    npm run db:generate:pg -- --name=short_description

`test/pg-schema.test.ts` fails until both modules describe the same tables,
columns, indexes, keys and checks. Lead search on Postgres is a generated
`tsvector` column (`drizzle-pg/0001_search_triggers_defaults.sql`), so a
change to what search covers goes in both places too.

The suites run on SQLite by default. To run them on Postgres too, as CI
does, point them at a server whose role can create databases:

    PHILO_DB=postgres PHILO_TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test -w @philo/server

Each test gets a database of its own, copied from a template migrated once
per run. SQL that differs between the two goes in `src/db/dialect.ts`
(ADR-0028). **Never edit a migration that has already shipped** — an
installed instance has recorded it as applied and will not re-run it; correct
it with a new migration instead.

Things drizzle-kit cannot express — the `leads_fts` full-text index and its
triggers — live in hand-written migrations created with
`npm run db:generate -- --custom --name=...`. A migration that adds an index
over existing rows must backfill them; the triggers only cover writes from that
point on.

**A migration that alters the `leads` table must re-create the three
`leads_fts_*` triggers.** SQLite cannot change most of a column in place, so
drizzle-kit migrates by building a new table, copying the rows, and dropping
the old one — which drops its triggers too. Nothing fails when that happens:
search simply stops seeing new leads. In the same migration, re-create the
triggers and then rebuild the index with

    DELETE FROM `leads_fts`;

before re-running the backfill `INSERT`. The `DELETE FROM leads` inside a table
rebuild does not fire `leads_fts_delete`, so the old index rows are still
there; backfilling on top of them gives every lead two index rows and every
search duplicate hits. `packages/server/test/db.test.ts` asserts that all three triggers
exist after startup and that the index holds exactly one row per lead, so a
migration that gets either half wrong fails the suite.

**A migration that drops and re-creates `leads_fts` must turn its
`secure-delete` option back on** (see `0009_leads_fts_secure_delete.sql`).
The option lives in the table's own config, so it goes with the table, and
without it a deleted lead stays readable in the index's old segments. The same
test checks it.

## Translations

Philo's own words live in `apps/web/src/i18n/` (ADR-0040). To add a language,
copy `es.ts` to a file named for its code, translate what you can (a key left
out shows in English), and list it in `LANGUAGE_NAMES` there and in
`packages/server/src/i18n/languages.ts` and the SDK's `Language` type. To fix a
translation, edit the catalog; never translate what an operator typed. New
words on a translated screen go in `en.ts` first.

## Architecture decisions

Significant architectural choices are recorded in [docs/adr/](docs/adr/). If
your change contradicts an accepted ADR, open an issue to discuss superseding
it first.

## Pull requests

- Keep each PR focused on one change.
- Use conventional-commit prefixes: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`.
- A PR description should say what changed and how you verified it.
