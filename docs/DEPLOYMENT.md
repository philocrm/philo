# Deploying Philo

One container, one directory of state, one business. This page covers running
it, putting HTTPS in front of it, backing it up, and upgrading it.

The image runs the standalone host: the headless API server, the MCP endpoint
and the PWA together on one origin
([ADR-0006](adr/0006-headless-server-sdk-clients.md)). Each can be run apart —
see [Running the pieces apart](#running-the-pieces-apart) — but nothing about a
small deployment needs that.

For SMTP setup — the thing that makes notification and acknowledgment email
work — see [EMAIL.md](EMAIL.md).

## What you need

- A host that can run a container (any Linux box, a small VPS is plenty).
- A domain name pointed at it, and TLS. Philo does not terminate TLS itself;
  put a reverse proxy in front. **Web push does not work over plain http** —
  browsers refuse to subscribe outside a secure context — and tokens should
  not cross a network in the clear.

SQLite means no database server to run, and single-tenancy means no queue,
cache or worker. If you are reaching for more than one container, something has
gone wrong.

## Run it

```bash
docker run -d --name philo --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v philo-data:/data \
  -e PHILO_PUBLIC_BASE_URL=https://philo.example.com \
  -e PHILO_TRUSTED_PROXY=true \
  ghcr.io/philocrm/philo:latest
```

Then point your reverse proxy at `127.0.0.1:3000` and open
`https://philo.example.com`. Signing in the first time takes you to the setup
dialog, which creates the operator account.

Or with Compose:

```yaml
services:
  philo:
    image: ghcr.io/philocrm/philo:latest
    restart: unless-stopped
    ports:
      - '127.0.0.1:3000:3000'
    volumes:
      - philo-data:/data
    environment:
      PHILO_PUBLIC_BASE_URL: https://philo.example.com
      PHILO_TRUSTED_PROXY: 'true'

volumes:
  philo-data:
```

### Which image tag

| Tag | What it is |
|---|---|
| `edge` | Built from every push to `main`. Runs ahead of the releases. |
| `0.3.0`, `0.3`, `0` | Published for each tagged release, from most to least specific. |
| `latest` | The newest tagged release. |

Pin `0.3` or `0.3.0` in production; `latest` moves under you, and `edge` moves
faster than that.

## Configuration

Only these are environment variables — what the process must know before it
can serve. Everything else (SMTP, sender identity, business name, funnel
stages, email templates) lives in the database and is edited in the app.

| Variable | Default | What it does |
|---|---|---|
| `PHILO_PORT` | `3000` | Port to listen on. Must be 1–65535, or the process refuses to start. |
| `PHILO_DATA_DIR` | `/data` in the container, `./data` otherwise | Every byte of persistent state, apart from the database when it is Postgres. |
| `PHILO_DB` | `sqlite` | `sqlite` keeps the database in a file in the data dir. `postgres` uses the Postgres database `PHILO_DATABASE_URL` names instead. See [Postgres](#postgres). |
| `PHILO_DATABASE_URL` | unset | Required with `PHILO_DB=postgres`, refused without it: a `postgres://` or `postgresql://` URL, such as `postgres://philo:secret@db.example.com/philo`. |
| `PHILO_PUBLIC_BASE_URL` | `http://localhost:<port>` | The externally reachable origin. Its host is also the name Philo greets an SMTP server with (EHLO). |
| `PHILO_TRUSTED_PROXY` | `false` | Whether to believe `X-Forwarded-For`. Strictly `true`/`1` or `false`/`0` — a typo is a startup error, not a silent "no". |
| `PHILO_APP_URL` | `PHILO_PUBLIC_BASE_URL` | Where the PWA is served. The sign-in redirect goes here, and so do the links in emails and notifications. Set it only when the PWA is hosted apart. |
| `PHILO_MCP_URL` | `<public base url>/mcp` | Where the MCP endpoint is reachable. Set it only when the MCP app runs apart. |
| `PHILO_OIDC_ISSUER` | unset | An external OIDC provider to use instead of the built-in IdP. See [External identity provider](#external-identity-provider). |
| `PHILO_OIDC_CLIENT_ID` | — | Required with `PHILO_OIDC_ISSUER`: the PWA's client id at that provider. Its tokens are recorded as the person rather than as an agent. |
| `PHILO_OIDC_AUDIENCE` | unset | Comma-separated `aud` values the provider's access tokens may carry; a token naming any one of them is accepted. Set it whenever the provider issues one. |
| `PHILO_OIDC_AGENT_CLIENT_IDS` | empty | Comma-separated client ids at that provider admitted as agents. Every other client is refused. `*` alone admits any client as an agent, for self-registering MCP clients; it needs `PHILO_OIDC_AUDIENCE` and both role scopes, and `*` mixed with ids is a startup error. See [Any agent client](#any-agent-client). |
| `PHILO_OIDC_SCOPE` | `openid email profile`, plus both role scopes when set | The scope the PWA asks that provider for. Must include `openid`, and with the role scopes set at least one of them (normally both). Add `offline_access` if the provider issues refresh tokens only when asked. |
| `PHILO_OIDC_USER_SCOPE` | unset | With `PHILO_OIDC_ADMIN_SCOPE`: the scope that admits a person as a user. Setting both gives every person their own account, with the role their token's scopes name. See [Several people](#several-people-roles-from-scopes). |
| `PHILO_OIDC_ADMIN_SCOPE` | unset | With `PHILO_OIDC_USER_SCOPE`: the scope that makes a person an admin. One without the other stops Philo at startup. |
| `PHILO_OIDC_AGENT_SCOPE` | `<user scope> offline_access` with the role scopes, else unset | What the MCP endpoint's protected-resource metadata tells agents to ask the provider for. |
| `PHILO_OIDC_RESOURCE` | empty | Comma-separated [RFC 8707](https://www.rfc-editor.org/rfc/rfc8707) resource indicators (absolute URLs) the PWA sends with its sign-in and token requests, for a provider that picks the token's audience from them. |
| `PHILO_WEB_CONNECT_ORIGINS` | empty | Comma-separated extra origins added to the PWA's `connect-src`, for a provider whose token or revocation endpoint is on another origin. Each must be a bare `https://` origin (`http://` only for `localhost` and `127.0.0.1`): a path, wildcard or CSP keyword is a startup error. See [Content-Security-Policy](#content-security-policy). |
| `PHILO_WEB_HOST_SCRIPT_URL` | unset | An operator script the PWA loads after sign-in, for shared top-bar chrome. An absolute `https://` URL (`http://` only for `localhost` and `127.0.0.1`), or a path on the PWA's own origin such as `/host/chrome.js`. The path names one file: it may not end in `/` or hold `%`. **It runs with the page's full authority.** See [Host script](#host-script). |
| `PHILO_WEB_HOST_CONFIG` | `{}` | A JSON object handed to the host script as `ctx.config`. Public, since anyone can read it, so no secrets. Anything but a JSON object is a startup error. |
| `PHILO_WEB_HOST_TOKEN_RESOURCES` | empty | Comma-separated resource indicators (absolute URLs) the host script may ask the external IdP for a token for. Empty means it gets none. Philo's own audience is a startup error, and so is a non-empty list without `PHILO_OIDC_AUDIENCE`: with no audience Philo's API checks none, so any token the host got could act there. |
| `PHILO_WEB_ASSET_ORIGINS` | empty | Comma-separated sources the host script's own code, styles, fonts and images load from. Each is an `https://` origin, optionally with a path prefix ending in `/` (`http://` only for `localhost` and `127.0.0.1`). A query, wildcard or CSP keyword is a startup error. See [Host script](#host-script). |
| `PHILO_ATTACHMENT_LEAD_LIMIT_MB` | `20` | Megabytes of files one lead may hold, whatever uploaded them. Each file is also capped at 10 MB. A whole number from 1 up; anything else is a startup error. |
| `PHILO_ATTACHMENT_TOTAL_LIMIT_MB` | `30` | Megabytes of files the whole instance may hold. Files live in the same SQLite database as everything else, so keep this well under the free space on the data dir's disk: a full disk stops intake too. Uploads past either limit are refused with `413 attachment_quota_exceeded`. |

| `PHILO_STORAGE` | `fs` | Where attachment files go. `fs` keeps them in `files/` in the data dir. `s3` keeps them in an S3 bucket instead. See [S3 file storage](#s3-file-storage). |
| `PHILO_S3_BUCKET` | unset | Required with `PHILO_STORAGE=s3`, refused without it. |
| `PHILO_S3_REGION` | `us-east-1` | The bucket's region, used to sign requests. |
| `PHILO_S3_ENDPOINT` | AWS for the region | An S3-compatible service's origin, such as `https://files.example.com`. Unset, Philo talks to AWS. |
| `PHILO_S3_PATH_STYLE` | `true` with an endpoint, else `false` | `true` addresses the bucket in the path (`endpoint/bucket/key`), which most S3-compatible services want. `false` puts it in the host name, as AWS prefers. |
| `PHILO_S3_PREFIX` | empty | Text put in front of every object's name, such as `philo/`, to share a bucket. |
| `PHILO_UPDATE_CHECK` | on | `off` stops the daily check for a newer release (one request to GitHub's public releases API, shown on Settings → Server status). |
| `PHILO_AI` | `on` | `off` locks Philo's own AI off ([ADR-0033](adr/0033-ai-layer.md#the-deployment-lock)): no admin can turn it on, Settings → AI is gone, and nothing is sent to a model, even if AI was on before. `on` leaves it to an admin, and AI still starts off. Any other value is a startup error. Agents that connect over MCP or with an API key bring their own model and are not covered: revoke their access instead. |
| `PHILO_BACKUP_TARGET` | `disk` | Where backups go (ADR-0039): `disk`, a directory, or `s3`, the file store's bucket under `backups/` beside the files (needs `PHILO_STORAGE=s3`; uses the same encryption key). |
| `PHILO_BACKUP_DIR` | `<data dir>/backups` | The directory for `PHILO_BACKUP_TARGET=disk`. Put it on another disk or a mounted network share, so losing the data disk doesn't lose the backups too. |
| `PHILO_S3_ENCRYPTION_KEY` | unset | A 256-bit key, base64 (`openssl rand -base64 32`), that every object is written and read with (S3 SSE-C). The service keeps only its hash, so the files cannot be read back without it: keep it with your backups, because losing it loses every file. Changing it makes existing files unreadable. Needs `PHILO_STORAGE=s3` and an `https://` endpoint (AWS refuses SSE-C over plain http). Unset, the bucket's own encryption applies. |
| `PHILO_S3_ACCESS_KEY_ID` / `PHILO_S3_SECRET_ACCESS_KEY` | unset | Required with `PHILO_STORAGE=s3`. The key needs `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and `s3:ListBucket` on the bucket, nothing more. |
| `PHILO_SMTP_LISTEN` | unset | Runs Philo's own receiver for replies on `host:port`, such as `0.0.0.0:2525` ([ADR-0020](adr/0020-inbound-smtp-receiver.md)). Unset, Philo sends but does not receive. See [Receiving replies](#receiving-replies). |
| `PHILO_SMTP_TLS_CERT` / `PHILO_SMTP_TLS_KEY` | unset | PEM files for the receiver's STARTTLS, set together. Unset, a built-in self-signed pair is offered; senders rarely check an MX's certificate. |
| `PHILO_SMTP_MAX_CLIENTS` | `10` | Connections the receiver takes at once. One connecting address may hold at most half of them. |
| `PHILO_SMTP_SENDER_HOURLY` | `30` | Messages one connecting address (an IPv6 /64) may deliver per hour before being asked to retry later. |

### Postgres

SQLite in the data dir is the default and needs nothing else. To keep the
database in Postgres instead (ADR-0027), set `PHILO_DB=postgres` and
`PHILO_DATABASE_URL`, and give Philo an empty database of its own on
Postgres 16 or later. The role in the URL must be able to create tables
there: Philo migrates the database at every start, as it does a SQLite file.
Run one Philo process per database for now.

If Postgres is on another host, end the URL with `?sslmode=verify-full`;
without an `sslmode` the connection is not encrypted. See also
[Post-quantum encryption](#post-quantum-encryption).

Connect as an ordinary role, not `postgres` or another superuser, and not one
with `BYPASSRLS`. Every table carries the business it belongs to, and
row-level security shows Philo's connections only that business's rows
(ADR-0027), but Postgres exempts those two kinds of role from it. Philo logs a
warning at start when it is connected as one. For example:

```sql
CREATE ROLE philo LOGIN PASSWORD 'change-me';
CREATE DATABASE philo OWNER philo;
```

The data dir is still needed. It holds the generated keys and, unless
`PHILO_STORAGE=s3`, attachment files, so a Postgres install backs up two
things: the database, with your usual Postgres tooling, and the data dir.

To move an existing install to Postgres, see [Moving an install](#moving-an-install).

Search matches the same words on both, but Postgres does not ignore accents:
a search for "jose" finds "Jose" and not "José".

### S3 file storage

Attachment files live in `files/` in the data dir by default. To keep them in
an S3 bucket instead (ADR-0027), set `PHILO_STORAGE=s3`, `PHILO_S3_BUCKET`
and the two `PHILO_S3_*_KEY*` settings. Any S3-compatible service works if it
supports conditional writes (`If-None-Match: *`), which Philo uses so a file
is never overwritten: AWS S3 does, and so do most others. Set
`PHILO_S3_ENDPOINT` for a service other than AWS.

The bucket is yours to configure. Philo does not set encryption, versioning
or lifecycle rules on it. Keep the bucket private: Philo reads every file
itself and never hands out a bucket URL. Philo removes files no database row
names after an hour, so anything else under its prefix that looks like one of
its own names (32 hex characters) is not safe there.

**With versioning on, a deleted file is not gone.** Deleting a lead deletes
its files' current versions; older versions stay until a lifecycle rule
expires them. If you delete leads because people asked you to erase them, add
a rule that expires noncurrent versions on a schedule you can state, or leave
versioning off.

To move an existing install's files into a bucket, see [Moving an install](#moving-an-install).

### Receiving replies

With `PHILO_SMTP_LISTEN` set, Philo receives the leads' replies itself on a
**reply subdomain** whose mail comes to this host, while the business's own
mail stays where it is:

1. Pick a subdomain, such as `reply.example.com`, and add an MX record for
   it pointing at this host (an `A`/`AAAA` record for the host name the MX
   names, too).
2. Publish port 25 to the container's listener: `-e PHILO_SMTP_LISTEN=0.0.0.0:2525 -p 25:2525`.
   The container runs as a non-root user, so it listens above 1024. An HTTP
   reverse proxy does not carry SMTP; the port is published directly. Open
   port 25 in the host's firewall; some cloud providers block it until asked.
3. In Server settings → Email, set the **Reply domain** to that subdomain.

From then on every email to a lead carries `Reply-To: <token>@<reply domain>`,
a per-lead address, and a reply lands on the lead's thread. The From address
does not change, so the reply domain needs no SPF or DKIM. Mail sent to
`inbox@<reply domain>` goes to the review queue unless it is a reply to a
message Philo sent. Every other address is refused during the SMTP
conversation, so nothing is stored for it. Mail that fails DMARC is filed
with a warning, not refused.

### `PHILO_PUBLIC_BASE_URL` earns its keep

Every absolute link Philo builds comes from it: the lead links in notification
email, the OAuth issuer and endpoints it advertises to connector clients, the
intake URLs printed at boot. It also decides two things that are easy to get
wrong by omission:

- **It is the IdP's issuer.** A client checks the issuer it was told against
  the one in the tokens; a base URL that is not what browsers reach makes
  sign-in fail at the first redirect.
- **`https` is what lets push work at all**, because a browser will not
  subscribe from an insecure context. On an http base URL the notifications toggle
  simply never succeeds, with nothing on screen saying why.

No trailing slash is needed — one is stripped.

### `PHILO_TRUSTED_PROXY` and rate limits

Philo rate-limits sign-in, first-boot setup, client registration and form
intake per caller. Behind a
reverse proxy every request arrives from the proxy's address, so without this
setting the whole deployment shares one budget and a single flood spends
everyone's.

Set it to `true` **only when nothing but the proxy can reach the port** — which
is what `-p 127.0.0.1:3000:3000` above buys you. Philo then takes the caller
from `X-Forwarded-For`, reading right to left and stopping at the rightmost
public address, and only when the socket's peer is itself private. An attacker
who pads the header writes entries to the left of what the proxy appended, so
the walk never reaches them; a caller who bypasses the proxy has a public peer
address and is throttled on their own. Every failure direction is
over-restrictive rather than permissive.

### External identity provider

Point Philo at an OIDC provider you already run and the built-in IdP switches
off entirely — no password ever reaches Philo, and its `/oauth` endpoints and
discovery documents answer 404.

1. At the provider, register a **public** client for the PWA (authorization
   code with PKCE, no secret) with redirect URI `<PHILO_APP_URL>/auth/callback`,
   and allow the `openid email profile` scopes, or whatever `PHILO_OIDC_SCOPE`
   names instead. If the provider's discovery
   names an `end_session_endpoint`, also register `<PHILO_APP_URL>/` as the
   client's post-logout redirect URI: "Sign out" then ends the provider's
   session as well (OIDC RP-Initiated Logout), so the next "Sign in" asks
   again rather than signing straight back in. It also signs the person out
   of any other app sharing that provider session.
2. Set `PHILO_OIDC_ISSUER` to the provider's issuer exactly as its tokens state
   it, `PHILO_OIDC_CLIENT_ID` to that client's id, and `PHILO_OIDC_AUDIENCE` to
   the audience its access tokens carry. The provider must issue JWT access
   tokens that include `sub` and `azp` (or `client_id`). The email that binds
   the account must be verified: Philo reads `email` and `email_verified`
   from the access token when it has them, and otherwise asks the
   `userinfo_endpoint` named in the provider's discovery document. That call
   is made only for a subject not yet bound, while there is still an account
   to create or bind, so it happens once per account.

   If the provider gives the API and the MCP endpoint separate resource
   identifiers (RFC 8707, as the MCP authorization spec asks), list both,
   for example
   `PHILO_OIDC_AUDIENCE=https://crm.example.com/api,https://crm.example.com/mcp`.
   An agent's token names the MCP endpoint, and the MCP app forwards it to the
   API, so the API must accept either.

   - Without a refresh token the PWA has to send the person back through the
     provider each time the access token expires. Many providers issue one
     only for the `offline_access` scope: add it to `PHILO_OIDC_SCOPE`, and
     allow it on the client.
   - A provider that serves several APIs may pick the access token's audience
     from an RFC 8707 `resource` parameter rather than from the scope. Set
     `PHILO_OIDC_RESOURCE` to the identifier it knows this API by, and make
     sure the `aud` that yields is one of the `PHILO_OIDC_AUDIENCE` values —
     with separate API and MCP identifiers as above, the PWA asks for the API
     one. The PWA sends the same values on sign-in, on the code exchange and on
     every refresh.
   - `PHILO_OIDC_SCOPE`, `PHILO_OIDC_RESOURCE` and the three role and agent
     scope settings apply only to an external provider. Set without
     `PHILO_OIDC_ISSUER`, they stop Philo at startup.
   - When the provider's redirect carries an `iss` parameter
     ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)), the PWA refuses one
     that does not match the issuer it asked. A provider whose discovery
     document sets `authorization_response_iss_parameter_supported` must send it.
3. Without the role scopes (below), the instance has one account: the first
   operator token on an empty instance, with a verified email, creates it and
   binds it to that token's subject. From then on the subject is the operator
   — changing the email at the provider changes nothing, and another person,
   with the same address or any other, gets nothing. An existing account from
   the built-in IdP is bound the same way, once, by its verified email.

Providers that rotate refresh tokens and revoke the whole grant when one is
used twice are fine: the PWA's tabs share one refresh token and take turns
refreshing it under a Web Lock, so two open tabs never spend the same token.
That holds where the browser offers Web Locks, which needs a secure context
(HTTPS or localhost).
Signing out in one tab revokes the token they share, and the other tabs find
it gone at their next refresh and sign out too.

API keys keep working. MCP connectors that want OAuth must be registered at the
provider and listed in `PHILO_OIDC_AGENT_CLIENT_IDS`; everything else the
provider issues is refused, because a valid signature only proves the token
came from *some* application registered there. With the role scopes set, `*`
drops the list for connectors that register themselves; see
[Any agent client](#any-agent-client).

#### Several people: roles from scopes

To let several people in, each with their own account, define two scopes at
the provider — one that admits a person as a **user**, one that makes them an
**admin** ([ADR-0012](adr/0012-several-users-with-roles.md)) — and set
`PHILO_OIDC_USER_SCOPE` and `PHILO_OIDC_ADMIN_SCOPE` to them, for example
`PHILO_OIDC_USER_SCOPE=crm:user` and `PHILO_OIDC_ADMIN_SCOPE=crm:admin`.

- **At the provider,** grant the user scope to everyone who works leads and
  the admin scope to whoever configures the instance — typically by group or
  role membership, with the provider leaving a scope out of the token for
  someone who does not hold it. Allow both on the PWA's client, which asks
  for both by default (`PHILO_OIDC_SCOPE` is then
  `openid email profile <user scope> <admin scope>`), and the user scope (plus
  `offline_access`) on every agent client. A provider that refuses the whole
  request for a scope the person lacks, rather than leaving it out, needs
  `PHILO_OIDC_SCOPE` set with that in mind. A `PHILO_OIDC_SCOPE` that leaves
  out the admin scope demotes every admin to user at their next PWA sign-in,
  so no admin survives one; Philo warns about it at startup.
- **Each request** takes its role from the token's `scope` or `scp` claim:
  the admin scope makes an admin (alone too), the user scope a user. A token
  holding neither is refused with `403 insufficient_scope` and a
  `WWW-Authenticate` challenge naming the user scope, and it never binds or
  creates an account. A user's token on an admin route gets
  `403 admin_required`, naming the admin scope. An agent's token acts with
  its own scopes, never more, even for an admin. That includes API keys: a
  key acts with the stored role, so a token whose scopes name less than that
  role cannot mint one (`403 admin_required`, naming the admin scope).
- **Accounts:** every `iss`+`sub` gets one, created by its first admitted
  token with a verified email and the profile's name. An account from before
  (the built-in IdP's, or the single external one) is bound by its verified
  email, once. An address already bound to another subject is refused.
- **The stored role** is a cache, for API keys, push and the new-lead email:
  any admitted token confirms it, the admin scope sets
  admin, and only a token issued to `PHILO_OIDC_CLIENT_ID` sets it back to
  user — an admin's agent that asked for the user scope demotes nobody.
- **Revoking access** at the provider takes effect at the person's next
  token: refused, with nothing about their account changed. Their API keys
  and push devices last until 30 days after the PWA (or any admitted token)
  last confirmed their role; then the keys stop, their devices are dropped,
  and they no longer count as an admin for email. Their account and timeline
  stay, and a later token with a scope brings them back. To cut someone off
  at once, deactivate them in Philo, which no scope overrides
  (`403 account_disabled`).
- **Switching the scopes on** for an instance that already uses an external
  provider: its account stays an admin, and its role counts as confirmed by
  its last sign-in, so its API keys keep working for up to 30 days from
  then. Sign in once after setting the scopes; the account's role is then
  whatever that token says.

#### Any agent client

An MCP client that registers itself at the provider
([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591) dynamic registration) gets
its client id at that moment, so it cannot be listed ahead of time.
`PHILO_OIDC_AGENT_CLIENT_IDS=*` admits a token from any client at the provider
as an agent: it acts for the person its subject names (`oauth:<client id>` on
the timeline) with the role its own scopes name, as a listed agent does.
`PHILO_OIDC_CLIENT_ID` is still the person, and still the only client whose
token demotes.

The list was what kept the provider's other applications out. Without it, any
client registered there is admitted, including one somebody registered
themselves with a loopback redirect, so two other checks have to do its job,
and Philo refuses to start with `*` unless both are set:

- **`PHILO_OIDC_AUDIENCE`.** The token must have been minted for this
  instance, not for another application at the same provider whose tokens
  happen to carry the person's subject. Make the provider put the audience
  only in tokens issued for Philo's resource (often through the
  [RFC 8707](https://www.rfc-editor.org/rfc/rfc8707) `resource` parameter the
  MCP client sends).
- **`PHILO_OIDC_USER_SCOPE` and `PHILO_OIDC_ADMIN_SCOPE`.** The token must
  hold one of them, so the provider's policy, not the client, decides who
  comes in and as what. A token with neither is refused with
  `403 insufficient_scope` before any account is touched. Grant the scopes by
  person (group or role membership), not to every client that asks.

A token that names no client (`azp` or `client_id`) is still refused, and
`*` mixed with listed ids is a startup error. The MCP endpoint's
protected-resource metadata tells such clients to ask for
`PHILO_OIDC_AGENT_SCOPE` (by default the user scope plus `offline_access`).

### Running the pieces apart

The image is the convenient shape, not the only one. Each piece has its own
entrypoint:

- **API server:** `node packages/server/dist/index.js` — the API, intake and
  IdP, nothing else.
- **MCP:** `node apps/mcp/dist/index.js` with `PHILO_API_URL` (the server) and
  `PHILO_MCP_URL` (its own public URL); `PHILO_MCP_PORT` defaults to 3001.
- **PWA:** the static files in `apps/web/dist`, from any static host. Build it
  with `VITE_PHILO_API_URL` set to the server's URL when it is hosted elsewhere.

Tell the server where the others live with `PHILO_APP_URL` and `PHILO_MCP_URL`.
The API answers any origin — it takes bearer tokens only, so there is no
cookie for another site to ride on.

### Content-Security-Policy

The PWA keeps its refresh token in `localStorage`, and
[ADR-0006](adr/0006-headless-server-sdk-clients.md) relies on a
Content-Security-Policy and the absence of third-party script to limit what an
injected script could reach. The image serves the PWA (the shell, every
client route, `/sw.js`, the manifest and `/assets/*`) with this policy, plus
`X-Content-Type-Options: nosniff` and
`Referrer-Policy: strict-origin-when-cross-origin`:

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-src 'self'; object-src 'none';
base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

(Served on one line; it is wrapped here to fit.) With `PHILO_OIDC_ISSUER` set,
the issuer's origin is added to `connect-src`, because the PWA fetches the
provider's discovery document and token endpoint, and to `frame-src`, because
the PWA asks the provider for an extra token by loading its authorize URL in a
hidden frame ([ADR-0013](adr/0013-operator-host-script.md)). If the provider's discovery
document puts its token or revocation endpoint on another origin, list that
origin in `PHILO_WEB_CONNECT_ORIGINS` (for example
`PHILO_WEB_CONNECT_ORIGINS=https://oauth2.example-apis.com`); without it the
browser blocks the code exchange and sign-in fails with only a console
message. Those origins go in `connect-src` only, never in `frame-src`.

`/auth/callback` is served with the same policy except
`frame-ancestors 'self'`: the provider sends the hidden frame back there, and
the page posts the answer to the PWA that framed it. Every other path keeps
`frame-ancestors 'none'`. The service worker never answers `/auth/callback`
from its offline cache, so the frame always gets the callback's own headers.

The server's own responses never get this policy: the API, intake (which public
websites post to from other origins), `/oauth`, `/.well-known`, `/mcp` and
attachment downloads, which have a stricter sandbox policy of their own. A
reverse proxy in front of the image needs to add nothing. It should not
replace these headers either.

When the PWA is [hosted apart](#running-the-pieces-apart), its static host
sets the headers. Copy the policy above and add:

- the server's origin (`VITE_PHILO_API_URL`) to `connect-src` and `frame-src`.
  The email template preview is a page the server serves,
  `/api/email-preview`, with a policy of its own. A preview rendered directly
  in the PWA would inherit the PWA's policy and lose the template's inline
  styles and images.
- the external IdP's origin to `connect-src` and `frame-src`, if you use one.

Serve the policy on `index.html` and on every path that falls back to it, with
one exception: on `/auth/callback`, serve it with `frame-ancestors 'self'`
instead of `'none'`. Otherwise the extra-token frame is blocked, and the
operator's host script gets `null` from `getToken`. A
static host that cannot set headers can't apply `frame-ancestors`, so the
PWA could then be framed by other sites.

### Host script

Set `PHILO_WEB_HOST_SCRIPT_URL` and the PWA loads that script once a person
is signed in, and hands it an empty element at the right end of the top bar
plus a small context: who is signed in and with what role, Philo's router,
sign-out and theme, its own account-menu entries, and tokens for the
resources in `PHILO_WEB_HOST_TOKEN_RESOURCES`. The contract is in
[DESIGN.md](DESIGN.md#host-chrome) and
[ADR-0013](adr/0013-operator-host-script.md). With the variable unset,
nothing loads and nothing below applies.

**What you are trusting.** The script runs in the page with the same
authority as Philo's own code. It can read the refresh token in
`localStorage`, call the API as whoever is signed in, read and change
anything on screen, and, in an admin's session, create webhooks or API keys
that keep sending data out after the script is fixed. Philo does not sandbox
it, and the Content-Security-Policy below is no backstop: it limits what code
can load, not what can leave (a navigation, `window.open` and WebRTC are
not restricted by it). Set the variable only for a script you trust as much
as Philo itself, and trust everyone who can change that script just as much.

**Serve it from the PWA's own origin** when you can, so it changes only when
your deployment does. A script on another origin trusts that origin's whole
supply chain on every page load. Two ways to put a file beside the image's
PWA without rebuilding it:

- From the reverse proxy in front of Philo: answer `/host/` from a directory
  of your own and pass everything else through.
- With the image alone: mount a directory at `/app/apps/web/dist/host`
  (`-v /srv/philo-host:/app/apps/web/dist/host:ro`). The image serves it
  under `/host/`, with the PWA's own headers, so
  `PHILO_WEB_HOST_SCRIPT_URL=/host/chrome.js` needs no change to the policy.

Neither is cached by the service worker. The image answers `/host/` with
`Cache-Control: no-cache`, so the browser revalidates the script and a
changed file lands on the next load. A reverse proxy answering `/host/`
itself should send the same header; without one, browsers cache the file
for a guessed time, often days. For a script on another origin, that
origin's headers decide, so give it a `?v=<release>` query or `no-cache`.

**The policy it produces.** A same-origin path needs nothing more: `'self'`
covers it. An absolute URL is added to `script-src` as that exact URL,
without its query, never its whole origin. Whatever the script loads from
elsewhere is listed in `PHILO_WEB_ASSET_ORIGINS`, and each entry is added
as given to `script-src`, `style-src` and `font-src`, and by its origin
alone to `img-src`. For example,
`PHILO_WEB_ASSET_ORIGINS=https://chrome.example.com/v1/` lets the script
load `https://chrome.example.com/v1/menu.js` and
`https://chrome.example.com/v1/tokens.css`, but not
`https://chrome.example.com/uploads/x.js`. The script's own API calls need
their origins in `PHILO_WEB_CONNECT_ORIGINS`.

A path prefix is defense in depth, not a boundary. Once a request has been
redirected, the browser checks only its origin, and it matches a path after
decoding it, so `/v1/..%2Fuploads/x.js` matches `/v1/` on a server that
decodes `%2F` before routing. List only origins that serve no content their
users upload, and only prefixes under which nothing redirects. Mirror assets
from any other origin, an IdP that hosts avatars for example, through a path
on Philo's own origin instead. The script must work without
inline script or inline `<style>`; a component can style itself through
constructable stylesheets or the CSSOM. When the PWA is
[hosted apart](#running-the-pieces-apart), add the same sources to the
policy your static host serves.

**Tokens for the script.** `getToken` answers only for a resource listed in
`PHILO_WEB_HOST_TOKEN_RESOURCES`, compared as an exact string, and only with
an external IdP that has `PHILO_OIDC_AUDIENCE` set. The `scope` the script
asks for is passed to the IdP unchecked. If your IdP grants audiences by
scope rather than by `resource`, make sure no scope the PWA's client may ask
for grants Philo's audience, or the script can get a token that acts at
Philo's API.

**What happens when it fails.** Philo's own account menu stays until the
script takes it over. If the script fails to load, throws, or has not
mounted within 5 seconds, Philo logs it once to the console and keeps its
own menu. If the script takes the menu over and then draws nothing, Philo's
comes back. Offline, the script is simply missing.

**`/sign-out` always signs out.** Whatever the top bar shows, opening
`/sign-out`, from the address bar or a bookmark, signs the person out and
returns to the sign-in screen. Tell your people about it if your script
replaces the account menu. When a host script was loaded, sign-out reloads
the page, so nothing the script kept in memory carries over to the next
person.

## Reverse proxy

### Caddy

```caddyfile
philo.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

Caddy obtains and renews the certificate itself, and sets `X-Forwarded-For`
without extra configuration.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name philo.example.com;

    ssl_certificate     /etc/letsencrypt/live/philo.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/philo.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`$proxy_add_x_forwarded_for` appends rather than replaces, which is what the
right-to-left walk above expects.

Philo needs nothing else from the proxy: no websocket upgrade, no buffering
tweaks, no path rewriting. Mounting it under a subpath is not supported — give
it a host of its own.

### Post-quantum encryption

Traffic recorded today could be decrypted by a future quantum computer. The
protection is a hybrid key exchange, X25519MLKEM768, which current browsers
already offer ([ADR-0045](adr/0045-post-quantum-cryptography.md)). Philo uses
it on every connection it opens or accepts, whenever the other side can. Your
proxy decides for the connections people make to Philo:

| In front of Philo | On by default from |
|---|---|
| Caddy | 2.10 |
| nginx, Apache | Any version built with OpenSSL 3.5 or later (`nginx -V` shows it). Debian 13 and Ubuntu 26.04 have it; Debian 12 and Ubuntu 24.04 do not. |
| HAProxy | Not on by default: add `X25519MLKEM768` to `ssl-default-bind-curves` (3.3 or later). |
| Traefik | Any release built with Go 1.24 or later. |

It needs TLS 1.3. A line that lists curves, such as nginx's `ssl_ecdh_curve`
or Traefik's `curvePreferences`, replaces the default and turns it off unless
the line names X25519MLKEM768, so remove that line if you have one.

To check, with OpenSSL 3.5 or later:

```sh
openssl s_client -connect philo.example.com:443 -tls1_3 -groups X25519MLKEM768 </dev/null 2>/dev/null | grep Negotiated
# Negotiated TLS1.3 group: X25519MLKEM768
```

Postgres on another host needs version 18 or later, built with OpenSSL 3.5 or
later, and this in `postgresql.conf`, because its default leaves the hybrid
out:

```
ssl_groups = 'X25519MLKEM768:X25519:prime256v1'
```

Running from source, use a nodejs.org build of Node 24.7 or later. A
distribution's Node linked to an older OpenSSL does not have it.

## First run

The boot log is the setup checklist, reprinted every start. Abridged:

```
philo <version> (standalone: API, MCP and app) listening on port 3000
  public base url: https://philo.example.com
  app url:         https://philo.example.com
  identity:        built-in IdP at https://philo.example.com/oauth
  data dir:        /data
  database:        /data/philo.db
  intake form:     https://philo.example.com/api/intake/<form_key>
  honeypot field:  _hp (render it hidden; a filled one is filed as spam)
  mcp endpoint:    https://philo.example.com/mcp (an API key from Settings, or OAuth for a connector)
  ...
```

The lines left out are the ones that only appear when something is unset — no
SMTP configured, an http base URL, no trusted proxy — so read the whole thing
with `docker logs philo`. Then:

1. **Create the admin account.** The first screen at your base URL is a setup
   form; it is reachable without credentials and closes for good at the first
   success. Do this promptly after the instance is publicly reachable — until
   you do, whoever gets there first becomes the admin. If someone beats you to
   it, the fix is to delete the data directory and start again, which costs
   nothing on an instance with no data in it.
2. **Point your website's form at the intake URL** from the log. It accepts
   `application/json` and `application/x-www-form-urlencoded`, so a plain HTML
   form with no JavaScript works. `name` (or `first_name` + `last_name`),
   `email` and `phone` map to columns; every other field is kept as-is. At
   least one of email or phone is required. Add the honeypot field named in the
   log as a hidden input — a submission that fills it is quarantined as spam
   rather than rejected. To record where each lead came from, see
   [Lead attribution](#lead-attribution) below.
3. **Configure SMTP** in Server settings (the account menu, top right) — see [EMAIL.md](EMAIL.md). Until you do, no
   notifications and no acknowledgments are sent, and nothing outside the boot
   log says so.
4. **Turn on push**, per device, in Server settings → Notifications. On iOS the site must be added to
   the Home Screen first; the app offers a walkthrough. Push is best-effort by
   design ([ADR-0004](adr/0004-push-best-effort-email-guaranteed.md)) — email
   is the channel that must always work.
5. **Rename the funnel stages** to your own, under Funnel. The seeded
   New → Contacted → Qualified → Closed is a placeholder.

### Lead attribution

Each lead keeps where it came from in `attribution`
([ADR-0018](adr/0018-lead-attribution.md)): the campaign's UTM tags, the
name of the site that sent the visitor, the page they landed on, and an ad
platform's click id. Philo cannot see your website, so your pages hand these
over with the form:

- **The easy way:** Funnel settings → Website form → *Where leads come from*
  has a short script, already pointed at that funnel's Philo. Paste it on
  every page of your site, before `</body>`. It remembers the first page of
  the visit that carried UTM tags or a click id, or that someone reached from
  another site, in the browser tab's session storage, and adds hidden inputs
  to any form that posts to your Philo. It sets no cookies and sends nothing
  by itself.
- **By hand:** post any of `utm_source`, `utm_medium`, `utm_campaign`,
  `utm_term`, `utm_content`, `fbclid`, `gclid`, `gbraid`, `wbraid`, `ttclid`
  and `li_fat_id` under those names, the referring site as `_referrer` (a
  host name; send only the host, since a full address can carry someone's
  search or email in it) and the landing page as `_landing_page` (a path).

A value that is too long or malformed is left out of `attribution`, and the
lead is filed anyway; every posted key also stays in the lead's `fields`.
With a Meta connection under Ad tracking, a captured `fbclid` becomes the
`fbc` click id Meta matches on, so you do not need Meta's pixel on the site
for website leads to be reported.

Whether the script may run before a visitor agrees to tracking depends on
the law where you operate, the same as for any ad tag. That call, and any
notice it needs, is yours; Philo does not build a consent banner.

### People

An admin adds people under `/api/v1/users` (in the PWA, account menu → People):
an invite returns a one-time link, valid 7 days, for the admin to pass on.
The person opens it, sets their name and password, and signs in. An admin can
change a role, deactivate an account (every key, token and push subscription
it holds is revoked at once; its history stays) and reactivate it, and issue a
24-hour password-reset link. With an external IdP, invites, reset links and
passwords live at the IdP, and so do roles when the role scopes are set;
deactivation still works and refuses the account whatever its tokens say.
Everyone changes their own name, email and password under account menu → Your
account (email and password only with the built-in IdP).

An admin who is the only one and has lost their password prints a reset link
where the data directory is:

```sh
docker exec philo philo reset-link you@example.com
```

Outside the container, `node packages/server/dist/cli.js reset-link you@example.com`
with the same `PHILO_DATA_DIR` and `PHILO_PUBLIC_BASE_URL` as the server.

Two-step sign-in (Settings → Two-step sign-in) adds a code from an authenticator
app after the password, with ten one-time recovery codes. An admin can require
it for everyone once their own is on, and can turn off someone's under Settings
→ People. The only admin, with neither phone nor recovery codes, runs:

```sh
docker exec philo philo reset-two-step you@example.com
```

and the change goes in the audit log (Settings → Audit log).

Passkeys (same page) work as the second step, or alone from "Sign in with a
passkey". They are tied to the host in `PHILO_PUBLIC_BASE_URL`, so serve the
app from that same site (the default), over HTTPS. Changing that host later
makes existing passkeys stop working; people add them again. A password
manager that can make a post-quantum passkey (ML-DSA) does so by itself. An
older passkey keeps working, and is replaced by adding a new one and removing
it.

There is no forms UI in the MVP, so the boot log is the only place a form key is
shown. It is an identifier and not a credential — the form that posts to it
lives in a visitor's browser, so it is public by construction. If one leaks to a
spammer, rotating it means changing the row in `intake_forms` and updating the
form.

## What is in the data directory

With `PHILO_DB=postgres`, `philo.db` and its `-wal`/`-shm` files are not here: the database is in Postgres. The rest is.

| File | What it is |
|---|---|
| `philo.db` (plus `-wal`, `-shm`) | Everything: leads, timeline, stages, users, API keys, OAuth grants, settings, email templates. |
| `oidc-signing-key.json` | Only on instances first booted before ADR-0029: the built-in IdP's id_token signing key as it was then. Philo copies it into the database at the next start and never reads the file again; keep it while you might go back to an older release, then delete it. |
| `session-key` | Only on instances first booted before ADR-0006, when the app used a session cookie. Unused now; safe to delete. |
| `vapid-keys.json` | Likewise for the web push keypair: copied into the database once, then unused. |

**Treat the directory, and the database wherever it is, as a secret.** The
database holds the built-in IdP's signing key and the web push keys
(ADR-0029), and your SMTP password in a form that can be read back: SMTP AUTH
replays the credential on every connection, so there is no hashed form that
could work.

## Backup

**Built-in backups (recommended).** An admin turns them on under Settings →
Backups: a time of day and how many to keep (default 7). Each backup is the
whole instance in one file, from either database and file store: every row,
every file and the sign-in keys. It is taken from a snapshot while Philo keeps
running, read back and checked before older ones are removed, and kept where
`PHILO_BACKUP_TARGET` and `PHILO_BACKUP_DIR` say. If a scheduled backup
fails, every admin is told. The same runs from the command line:

```bash
docker exec philo philo backup            # take one now
docker exec philo philo verify /data/backups/philo-20260131-030000Z.philo.gz
```

The default directory is inside the data volume. Copy it somewhere else as
well (rclone, restic, your NAS's sync), or point `PHILO_BACKUP_DIR` at
another disk, or keep backups in your bucket with `PHILO_BACKUP_TARGET=s3`.

To restore, start a fresh Philo of the **same version** on an empty volume or
database, then import the file before anyone signs in:

```bash
docker run --rm -v philo-new:/data -v "$PWD":/backup \
  ghcr.io/philocrm/philo:<version> philo import /backup/philo-20260131-030000Z.philo.gz
```

`philo import` refuses a damaged or cut-short file and an instance already in
use, so it can't overwrite live data by mistake. Rehearse it once.

**Or copy the data directory yourself.** Backup is copying the data directory: the database, which also holds the keys
(ADR-0029), and `files/`, where attachment bytes live (ADR-0027). The only wrinkle is that
SQLite runs in WAL mode, so a plain `cp` of a live database can capture a torn
state.

**Stop, copy, start** — simplest and always correct:

```bash
docker stop philo
docker run --rm -v philo-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/philo-$(date +%F).tar.gz -C /data .
docker start philo
```

**Or take a consistent copy while it runs**, using SQLite's own backup, which
handles the WAL for you. A throwaway container on the same volume opens its own
connection, so the running instance is undisturbed:

```bash
docker run --rm -v philo-data:/data -v "$PWD":/backup alpine sh -c \
  'apk add --no-cache sqlite >/dev/null && \
   sqlite3 /data/philo.db ".backup /backup/philo-$(date +%F).db" && \
   cp -a /data/files /backup/'
```

Copy `files/` **after** the database, as above: a file added in between is then only
an extra file the hourly cleanup removes, while the other order can miss a
file the database still names.

With `PHILO_STORAGE=s3`, the files are in the bucket, not `files/`: back them
up with the bucket's own tools, such as versioning or replication, after the
database for the same reason.

Whatever you choose, keep the copies off the host and **test a restore**. An
untested backup is a hypothesis.

**Deleting a lead does not reach your backups.** Philo erases a deleted lead
from the live database, down to the bytes in the file, but every backup taken
before the deletion still holds it. If you delete a lead because the person
asked you to erase what you hold about them, that request covers those copies
too: expire them on a schedule you can state, or remove the lead from them.

## Restore

Set the archive once and **check it before anything destructive runs** — the
step below empties the volume, and the moment you are most likely to run it is
a rehearsal against a volume that still holds your only copy of the data:

```bash
BACKUP=philo-2026-01-31.tar.gz
docker run --rm -v "$PWD":/backup alpine tar tzf "/backup/$BACKUP" | head
```

That should list the database and `files/` — entries carry a `./`
prefix, since the archive was made with `-C /data .`. Then stop the container,
replace the volume's contents, and start it again:

```bash
docker stop philo
docker run --rm -v philo-data:/data -v "$PWD":/backup alpine sh -c "
  test -f '/backup/$BACKUP' &&
  rm -rf /data/* &&
  tar xzf '/backup/$BACKUP' -C /data"
docker start philo
```

The `test -f` is load-bearing, not decoration: `rm -rf /data/*` is the second
command in that chain, and without the guard a `BACKUP` you forgot to set in
this shell empties the volume and *then* discovers there is nothing to extract.

### Restoring the online backup

The `sqlite3 .backup` form produces a standalone `.db` rather than a tarball, so
it goes back a little differently — and **the old `-wal` and `-shm` files have to
go with it.** SQLite would otherwise replay a write-ahead log belonging to a
different database over the one you just restored, which is corruption rather
than an error message:

```bash
BACKUP=philo-2026-01-31.db
docker stop philo
docker run --rm -v philo-data:/data -v "$PWD":/backup alpine sh -c "
  test -f '/backup/$BACKUP' &&
  rm -f /data/philo.db /data/philo.db-wal /data/philo.db-shm &&
  cp '/backup/$BACKUP' /data/philo.db &&
  chown -R 1000:1000 /data"
docker start philo
```

The `chown` matters: the container runs as the unprivileged `node` user, and a
file written by a root helper container is not writable by it.

Restoring onto a **newer** Philo is fine — migrations run at startup and bring
the schema forward. Restoring onto an **older** one is not: the database
records migrations it has already applied, and an older binary has no idea what
they were.

## Moving an install

`philo export` and `philo import` move a whole instance between SQLite and
Postgres, between files on disk and S3, or to another host (ADR-0027). An
export holds every row and every attached file in one gzipped file. Treat it
like a backup: it holds everything, including password hashes and the SMTP
password.

1. Stop Philo. On SQLite, an export holds the database's write lock until it
   ends.
2. Export with the old settings. This writes the export into the old data
   volume, which the container's user can write to:

   ```bash
   docker run --rm -v philo-data:/data ghcr.io/philocrm/philo:latest \
     philo export /data/philo.export.gz
   ```

3. Import with the new settings (`PHILO_DB`, `PHILO_DATABASE_URL`,
   `PHILO_STORAGE`, `PHILO_S3_*`) into a fresh instance: a new database, which
   Philo creates the tables in, with no account, lead or message yet. Philo
   refuses to import into one that has any. The old volume is mounted
   read-only beside the new one:

   ```bash
   docker run --rm --env-file philo.env -v philo-data-new:/data -v philo-data:/old:ro \
     ghcr.io/philocrm/philo:latest philo import /old/philo.export.gz
   ```

4. Start Philo with the new settings, and delete `philo.export.gz`. The
   export carried the sign-in and push keys (ADR-0029), so everyone stays
   signed in and push subscriptions keep working.

Export and import with the same version of Philo; an import refuses an export
whose tables differ. A failed import leaves the database as it was, so fix the
cause and run it again.

## Upgrading

```bash
docker pull ghcr.io/philocrm/philo:latest
docker stop philo && docker rm philo
# re-run the same `docker run` command
```

Migrations apply automatically at startup, before the server listens — a failed
migration fails the boot rather than surfacing later as a broken write. Back up
first (`docker exec philo philo backup`): rolling back means restoring the
backup with the older version, because there is no down migration.

Philo tabs and installed apps that were open during the upgrade keep running the
old app. Within five minutes, or as soon as someone comes back to one, it shows
"Philo has been updated" with a Reload button. It never reloads by itself, and
an upgrade that didn't change the web app shows nothing. If you put a cache in
front of Philo, let it honor `Cache-Control: no-cache` on `/build.json`, the
file open apps check.

Two guards help (ADR-0039):

- **On SQLite, a copy from before the upgrade.** When a boot is about to apply
  migrations, Philo first writes a consistent copy of the database to
  `<data dir>/pre-upgrade/` and keeps the last three. To undo an upgrade, stop
  Philo, put the copy back as `philo.db` (removing `philo.db-wal` and
  `philo.db-shm`), and start the older version. On Postgres, take a `pg_dump`
  before upgrading.
- **No downgrades.** An older version refuses to start on a database a newer
  one already migrated, and says so, rather than running against tables it
  doesn't know.

## Monitoring

Settings → Server status shows admins the version, whether a newer release is
out, the database and file store, migrations applied, the last backup, and
when each background job last ran. The release check is one request a day to
GitHub's public releases API; `PHILO_UPDATE_CHECK=off` turns it off.

`GET /version` answers `{"name":"philo","version":"..."}` without a credential,
which is what the image's own `HEALTHCHECK` polls. `docker ps` shows the result.
Anything more — uptime checks, log shipping — is ordinary container practice and
Philo has no opinion about it.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Sign-in fails right after the redirect | `PHILO_PUBLIC_BASE_URL` (the issuer) or `PHILO_APP_URL` (the redirect) is not the URL the browser actually uses. The sign-in dialog refuses a redirect it was not configured for. |
| Push alerts say only "New lead", with no name | The device could not fetch the details: it had no connection to Philo, Philo restarted since, or the PWA is hosted apart from the API (ADR-0046). |
| The push toggle never turns on | Base URL is not `https`, or, on iOS, the site has not been added to the Home Screen. EU iOS has no PWA push at all. |
| No email arrives, no error shown | SMTP is not configured, or a template is disabled. The boot log says which; template edits are in Funnel settings → Email templates. |
| A legitimate submitter is rate-limited | Behind a proxy without `PHILO_TRUSTED_PROXY=true`, everyone shares one budget. |
| Form posts fail from the browser with a CORS error | The form's origin is not in that intake form's `allowed_origins`. |
| The app returns to the sign-in screen | The refresh token expired or was revoked. Each lasts 30 days and is replaced on every use, so this means a device unused for a month, or signed out elsewhere. |
