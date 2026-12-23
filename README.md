# Philo

A self-hosted, open-source **CRM** for small businesses.

Philo captures leads from your website, moves them through a funnel you define,
and notifies you the moment a new one arrives — push to your phone, email to
your inbox, and an acknowledgment to the person who applied or inquired.

**Deployment model: one instance per business.** Philo is deliberately
single-tenant: no organizations table, no sign-up flow, no plan tiers. One
container and one data directory hold everything. Inside, tenancy and storage
sit behind interfaces ([ADR-0027](docs/adr/0027-tenancy-provider-and-backends.md)),
so the same core can later run on Postgres and keep files in S3 as well as on
SQLite and local disk. That work is planned, not shipped.

![The lead list](docs/images/leads.png)

## Quick start

```bash
docker run -d --name philo --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v philo-data:/data \
  -e PHILO_PUBLIC_BASE_URL=https://philo.example.com \
  -e PHILO_TRUSTED_PROXY=true \
  ghcr.io/philocrm/philo:latest
```

Point a reverse proxy with TLS at `127.0.0.1:3000`, open your base URL, and sign
in — the first time, the sign-in dialog creates the operator account instead. Then `docker logs philo` — the boot log
prints the intake URL your website's form should POST to.

Do that first sign-in **promptly**. It is reachable without credentials and closes
for good at the first success, so between the instance becoming publicly
reachable and you filling that form in, whoever gets there first becomes the
admin. On an instance with no data in it the fix is cheap — delete the volume
and start over — but it is easier not to need it.

Serve it over **https**. Browsers refuse push notifications outside a secure
context, and every request carries a bearer token that should not cross a
network in the clear.

> **Tags:** `:latest` tracks the newest release, and each one also publishes
> `:X.Y.Z`, `:X.Y`, and `:X` — pin to whichever you want to hold still.
> `:edge`, built from every push to `main`, runs ahead of the releases.

Full walkthrough, including reverse-proxy examples and backups:
**[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**. Mail setup:
**[docs/EMAIL.md](docs/EMAIL.md)**.

## What it does

**Lead intake.** A form on your existing website POSTs to
`/api/intake/{form_key}`. It takes JSON or a plain urlencoded form, so an HTML
form with no JavaScript works. Known field names map to columns; everything else
is kept as submitted, so adding a question to your form can never drop a
submission. A hidden honeypot field and a per-caller rate limit handle bots —
and a bot's submission is quarantined rather than dropped, so nothing vanishes
silently.

**Funnels you define.** Rename, reorder, add and remove stages to match how you
actually work — and run a separate funnel per intake flow, each with its own
stages, intake form, email templates and notification recipients. Every lead carries an append-only timeline: created, moved,
noted, emailed.

**Details and files that grow with the lead.** What the form submitted stays as
it was sent; what you learn afterwards — on a call, from a document — goes in the
lead's details or as an attached file, up to 10 MB each. The timeline records
which details changed but never their values. Deleting a lead erases all of it,
down to the bytes in the database file.

![The funnel board](docs/images/funnel.png)

**Email that you write.** A notification to you and an acknowledgment to the
submitter, both Handlebars templates edited in the app, with a live preview and
a test-send. Any SMTP provider works. Email is the guaranteed channel — a failed
send is retried, and a restart mid-retry does not lose it.

![The email template editor](docs/images/email-templates.png)

**Push to your phone.** An installable PWA with Web Push. VAPID keys generate
themselves at first boot, so there is nothing to configure; on iOS the app walks
you through adding it to the Home Screen, which is what Apple requires before
push will work at all.

**Full-text search** over names, contact details, every answer a form
submitted, and every detail added since.

**And the rest of the job**, each one optional: forms Philo serves for you,
typed fields and rules, timed follow-ups, booking links with calendar
invites, Telegram and other message channels, first-party website activity, a
chat button with a shared desk, AI that proposes and never acts alone, a
private portal where each lead sees their status and sends what's missing,
reports, CSV import and export, scheduled backups, two-step sign-in with
passkeys, an audit log, and Spanish as well as English.
[docs/GUIDE.md](docs/GUIDE.md) walks through each one.

![A lead and its timeline](docs/images/lead-detail.png)

## Agent-usable from day one

MCP is a first-class surface, not a bolt-on. `POST /mcp` speaks streamable HTTP,
with read-and-write tools for leads and the email templates and a read of the
funnel — so an agent can pre-screen an applicant, write up the call, and advance
them to the next stage.

Two ways to authenticate, both bearer tokens:

- **An API key** from Settings, for Claude Code, a script, or a cron job.
- **OAuth 2.1**, for connector clients that will not hold a static key. Philo is
  its own OIDC identity provider — dynamic client registration, PKCE, refresh
  tokens, one sign-in-and-consent page — or defers to one you already run.

An agent can also be told when a lead arrives, writes back, books, comes due or
goes quiet, through MCP events, and have a draft waiting for you to approve.

There is also a hand-written `GET /llms.txt` — a tour of every machine-facing
surface, written for an agent that has just arrived and has no credential yet.

Underneath both the app and MCP is a conventional REST API at `/api/v1`, and
`@philo/sdk`, the typed client they both use, is there for anything else.

## What it will not do

- **Multi-tenancy.** One business, one instance, forever.

## How it is built

A headless API server that also hosts the identity provider; a TypeScript SDK
that tracks it; and two clients of that SDK — the Vite/React PWA for people and
the MCP server for agents. The container runs all of them in one Node process on
one origin, over one SQLite file by default, or Postgres if you prefer.
TypeScript and Hono throughout, Drizzle for the schema, full-text search in
the database. By default all state (the database, attached files, and the keys
Philo generates for itself) lives in one directory. Scheduled backups write the
whole instance, rows and files, to a folder or an S3 bucket. That includes
anything sensitive you record about a lead, so protect the data and its
backups the way you would the records themselves.

The reasoning is written down: [docs/DESIGN.md](docs/DESIGN.md) for the
architecture, [docs/adr/](docs/adr/) for the contested calls.

## Documentation

| | |
|---|---|
| [docs/GUIDE.md](docs/GUIDE.md) | Using it: funnels, forms, messages, meetings, chat, the lead portal |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Running it, HTTPS, environment variables, backup, upgrades |
| [docs/EMAIL.md](docs/EMAIL.md) | SMTP setup, Resend walkthrough, deliverability, templates |
| [docs/DESIGN.md](docs/DESIGN.md) | Product and architecture |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [docs/ROADMAP.md](docs/ROADMAP.md) | The order of feature work after the MVP |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development setup, tests, database changes |
| [AGENTS.md](AGENTS.md) | Guide for AI coding agents working on this repo |
| `GET /llms.txt` | On a running instance: the agent tour of its own API |

## Status

Every MVP feature shipped in `v0.1.0`: intake, leads and funnel, the PWA,
push, email, API keys, MCP, and the OAuth server. `v0.2.0` makes the server
headless, with `@philo/sdk` as the client the PWA and MCP use, and `v0.3.0`
lets MCP clients create, update, reorder and delete pipeline stages. `v0.12.0`
adds Postgres, S3 file storage and moving an install between them. `v0.13.0`
adds everything in [docs/ROADMAP.md](docs/ROADMAP.md) since: Philo's own forms,
follow-ups, booking links, website chat, the lead portal, reports, AI help,
backups and Spanish. `v0.14.0` adds bulk actions on the lead list, and MCP
events and in-chat cards for agents. Run the latest release unless you want
`main`, which `:edge` tracks.

## Naming

| Thing | Value |
|---|---|
| Product name | Philo |
| Binary / package | `philo` |
| Docker image | `ghcr.io/philocrm/philo` |
| Env var prefix | `PHILO_` |
| Database name | `philo` |
| Config dir | `~/.config/philo/` |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Philo is a sibling project of
[ollie](https://github.com/olliefms/ollie) and follows the same conventions:
DCO sign-off, conventional commits, trunk-based releases.

## License

[AGPL-3.0](LICENSE), with the [Philo Module Exception](LICENSE-EXCEPTION.md):
a module that talks to Philo only through the interfaces listed in
[docs/MODULE-INTERFACES.md](docs/MODULE-INTERFACES.md) may be under any
license. Philo itself, and every change to it, stays under the AGPL.
