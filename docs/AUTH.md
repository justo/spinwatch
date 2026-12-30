<a href="../README.md"><img src="images/spinwatch-logo.svg" alt="SpinWatch" width="160"></a>

# Authentication

SpinWatch's `core` service is the only browser-facing surface: it serves the SPA,
the REST API, and the SSE stream on one port (`7070` on the host). That port
exposes config edits, `POST /api/control/sleep/:id` (spins a drive down), and the
**TrueNAS API key** SpinWatch uses to read the platform. It is never open.

> **Auth is mandatory.** Earlier builds ran open when no credentials were
> configured. That was defensible while SpinWatch held no secrets of its own; it
> is not, now that it stores a TrueNAS credential. See
> [#31](https://github.com/justo/spinwatch/issues/31) and
> [#243](https://github.com/justo/spinwatch/issues/243).

## First run

A fresh install has no admin account and no TrueNAS key, so every route except
`/health`, the SPA bundle and `/api/setup/*` redirects to **setup**, which runs
in two steps:

1. **Create the admin account** — username and password. Nothing else is
   reachable until this exists.
2. **Connect to TrueNAS** — paste an API key. Without it SpinWatch cannot
   discover drives, so this is required rather than optional. The page offers
   two keys: a Readonly Admin one (recommended: Add User grants that role
   directly, so it is a user and a key), or a key for any Full Admin account,
   which SpinWatch then also uses to apply fixes. An admin key is accepted with
   an advisory. There is no address to type: the probe reaches this NAS at
   `host.docker.internal`, and the page asks for an address only when that
   does not answer.

**Whoever reaches the app first claims it.** There is no invite, no token in the
logs, no time limit. This is the same model as Grafana or Portainer on first
boot: the instance is unclaimed until someone claims it, and the assumption is
that you are opening the page on a LAN you control shortly after deploying. If
that assumption does not hold for your network, do not expose the port until you
have completed setup.

Once an admin exists, `/api/setup/account` stops accepting requests. Step 2
remains reachable to an **authenticated** admin, because a key can expire or be
revoked long after setup.

### Seeding from the environment

`AUTH_USERNAME` plus `AUTH_PASSWORD` (or `AUTH_PASSWORD_HASH`) set at first boot
create the admin account directly, and setup skips step 1. This keeps automated
and IaC deploys working without a browser.

They are **seeds, not configuration**: they are read only when no account exists,
and changing them later does nothing. The database is the source of truth.

## Model

Two independent ways to authenticate:

1. **Browser session** — the login page (`POST /api/auth/login`) checks the
   username/password and sets an `sw_session` cookie. The cookie is an
   HMAC-signed token (`base64url(payload).base64url(signature)`) naming a row in
   the `sessions` table, so each sign-in can be ended on its own (see
   [Ending sessions](#ending-sessions-492)). `EventSource` (the SSE stream) can't send custom
   headers, so cookie auth is what makes the live stream work. See
   [Session lifetime](#session-lifetime) for how long a login lasts.
2. **API token** — sent as `Authorization: Bearer <token>` or
   `X-API-Key: <token>`. Meant for scripts and programmatic clients; it skips the
   login flow entirely, and wins over a cookie when both are present. Two flavours
   are accepted:
   - the static `API_TOKEN` env var, and
   - **DB-backed keys** created in **Settings → Account → API Access**. Each is a
     random `sw_…` token stored only as a SHA-256 hash — the plaintext is shown
     once at creation and never again. Keys are listed (name, prefix, created /
     last-used) and can be revoked from the same page; revocation is immediate.

Neither can be used before setup completes: a token is not a way past the
first-run flow.

### What a token may do (#496)

A token is **read-only** by default: `GET` and the SSE stream. A key created with
**Allow writes** checked, or `API_TOKEN` with `API_TOKEN_ACCESS=write`, may also
send writes (spin a drive down, clear an alert, add a change marker, change
settings). Keys made before this existed are read-only.

Whatever its access, **no token** reaches these. They need a signed-in browser:

- token management (`/api/keys`, read or write)
- database export, import and reset (`/api/maintenance/*`)
- the TrueNAS connection key (`PUT`/`DELETE /api/platform/credential`)
- the remedy write key, apply and undo (any write under `/api/remedies/`)
- turning enhanced eBPF tracing on or off (`PUT`/`DELETE /api/enhanced-tracing`)
- alert notifications: the topic URL, minimum severity and Send test (any write under
  `/api/notifications`)

A refused request is **403** with the reason. The rule is one function,
`tokenRefusal` in `src/core/server/src/auth/index.ts`, applied by the auth
middleware.

Passwords are hashed with argon2 (`Bun.password`). API tokens are compared by
hash/constant-time equality, never logged.

`/health` and the static SPA bundle are always public — `/health` so an
orchestrator can check liveness without credentials, and the bundle because the
SPA has to load in order to render its own login and setup pages. Everything
under `/api/*` except `/api/auth/*` and `/api/setup/*` requires authentication.

Repeated failed logins are rate-limited per client socket address; the same limiter covers the
setup endpoints.

## The TrueNAS API key

Stored in the database, never returned by any API read, never written to logs,
and masked in `/diagnostics` and in support bundles. `core` holds it and pushes
it to the `probe` over the probe's Unix-socket API, so a new key takes effect
immediately — no restart.

It should be scoped to `READONLY_ADMIN`, which is every TrueNAS role ending in
`_READ` and structurally cannot write. SpinWatch validates the key when you save
it and tells you which role is missing if it is under-scoped, rather than failing
later with an empty dashboard.

**Only this NAS** (#489). On every connection the probe compares the resolved
addresses with the NAS's own addresses from `/proc/1/net`, excluding loopback.
It dials a matching IP directly. When verifying a TLS certificate by name, it
requires every resolved address to belong to this NAS and checks the connected
peer again before login. A different destination returns `not_this_nas`.

The address check alone cannot identify the service listening on a port.
Use the NAS’s IP and the TrueNAS web UI port directly, bypassing any reverse
proxy. Another app publishing a port on the same NAS could receive the login.
SCRAM keeps the key off the wire. PLAIN, used on 25.x, sends the key to the
service.

If the key is revoked, expires, or loses its roles, the app returns to setup
step 2 with the reason shown. A *transient* failure — `middlewared` restarting
during a system update — does not: that shows a banner and reconnects.

A key created with an expiry is warned about **a week ahead**, as a banner on
every page and a row in Settings → TrueNAS, so it can be replaced
before it dies rather than after. SpinWatch reads the expiry from the NAS with
`api_key.query`, looking up its own key by the `<id>-` prefix. That read needs
`API_KEY_READ`, which `READONLY_ADMIN` includes; a key without it still works,
and simply has no expiry to warn about. A key created without an expiry — the
default — shows nothing.

## The notification topic URL

Anyone who has the ntfy topic URL can read and post to the topic, so SpinWatch
treats it as a credential. It is stored in the database, left out of downloaded
backups, and never returned by the API or written to logs. Internal safety
backups do contain it. An import keeps this installation's URL and a reset
forgets it.

SpinWatch sends each alert's title and detail to that address, which can be on
the LAN, and does not follow redirects. Protected topics accept a login in
the URL, as in `https://user:password@ntfy.example/topic`. Percent-encode
special characters in the login, such as `%25` for `%` and `%2F` for `/`.
Use `%40` for an `@` in a path or query so the destination is unambiguous.

## Writing to the NAS

A managed remedy needs a Full Admin key. When the connection key is Full Admin,
SpinWatch uses it; otherwise the fix's card asks for a separate one, which is
stored apart and used only to apply or remove a fix. A 25.10 key holding only
System Cron Write also works; 27 can no longer grant that role on its own.
Forgetting the connection deletes the separate key.

Before a write, SpinWatch authenticates with the connection key and asks
`system.host_id` for the NAS's identity, and decides from that same answer
whether the connection key is Full Admin. Write keys and recorded entry IDs are
bound to the identity, so another NAS's entry IDs are never sent to this one,
for example after a database import. The address rule above is what keeps a key
on this NAS; the identity is a guard against mistakes. The identity read
requires READONLY_ADMIN; an unavailable identity blocks managed changes without
blocking monitoring.

Records for different NAS identities stay separate. Keys stored before identity
binding must be entered again; old records without an identity remain unbound
and cannot be used for automatic undo.

## Credentials on disk (#497)

SpinWatch keeps its database in a private application volume. The live database,
SQLite sidecars, uploaded database files, and new snapshots use owner-only
permissions (`0600`);
the internal backups directory is owner-only (`0700`). Log permissions are unchanged.

Internal safety backups remain complete recovery points, including credentials,
sessions, and managed-fix records. Downloaded exports omit those tables. Treat a
copy of the data volume or an internal backup as sensitive.

Deleting or replacing a key removes its live stored credential; it does not erase
historical copies in backups or unused SQLite pages. Revoke the key in TrueNAS
when it should stop working. SpinWatch does not promise forensic erasure.

## Recovering a lost password

There is no email reset and no second factor, so there is one escape hatch.

Set **`AUTH_RESET=1`** on the `core` container and restart it. On boot SpinWatch
deletes **both the admin account and the stored TrueNAS API key**, then returns
to first-run setup. Everything else — wake history, drive records, attributions,
API keys created in Settings — is untouched.

Both credentials go together deliberately: whoever can set an env var on the
container can already read the database off the volume, so leaving the platform
key in place after an admin reset would protect nothing while letting a
half-reset install come back up holding a credential its new owner never
consented to.

```yaml
# docker-compose.yml — set, redeploy, complete setup, then remove it.
environment:
  AUTH_RESET: "1"
```

**Unset it afterwards.** It is read on every boot, so a container left with
`AUTH_RESET=1` wipes its credentials every time it restarts. SpinWatch logs a
loud warning on each boot where it fires.

## Session lifetime

A login is meant to stick — this is a homelab dashboard, not a bank.

- **30 days by default.** Set `AUTH_SESSION_TTL_DAYS` to change it (accepts
  fractions, clamped to 1–365 days; an unparseable value logs a warning and
  falls back to 30).
- **Fixed expiry.** The clock starts at login and isn't extended by activity, so
  a session ends 30 days after you signed in and you log in again.
- **Survives restarts and redeploys.** The cookie is signed with a secret that,
  when `AUTH_SECRET` is unset, is generated once and stored in the database
  (`auth_state` table) on the data volume. Replacing the container, rebuilding
  the image, or `task infra:deploy` all keep existing sessions valid. Setting
  `AUTH_SECRET` overrides the stored secret and takes precedence; only a
  deployment with neither (no DB at all) falls back to a random per-boot secret
  that logs everyone out on restart.

### Ending sessions (#492)

Each sign-in creates a row in the `sessions` table, and the cookie carries that
row's random id; only a SHA-256 hash of the id is stored. A cookie whose row is
gone is refused, which covers a copy of the cookie taken by another app on the
same hostname. Rows are deleted by:

- **Signing out**, which deletes this browser's row only. Other devices stay
  signed in. A forged or expired cookie deletes nothing.
- **Changing the password** (Settings → Account: current password, then the new
  one twice). It deletes every row and hands this browser a fresh cookie, so it is
  the way to sign out every other device. It needs a browser session (an API token
  cannot change it), and the new password follows setup's rules. A change is
  refused if its session ends or the password changes while it is in progress.
  Five wrong current passwords lock **that session** out of it for 15 minutes;
  the lockout is keyed by the verified session id, regardless of cookie encoding.
  Separate sessions have separate lockouts so that someone holding a copied
  cookie cannot lock the owner out of the change that evicts them from another
  session. API keys survive it: anyone who held a
  session could have minted one, so after a suspected leak check **Settings →
  Account → API Access** for keys you don't recognise and revoke them.
- `AUTH_RESET` and a database **reset**.
- **Expiry.** An expired row is refused, and the next sign-in prunes it.

Cookies issued before the table existed carry no session id and are refused, so
the upgrade that adds it signs everyone out once. Sessions are never exported and
an import keeps the live ones, like `admin_account`.

Changing `AUTH_SECRET`, wiping the database or changing the username still
invalidates sessions too. API tokens are not sessions: revoke those in Settings.

## Browser protections

Applied to every request by `src/routes/middleware/hardening.ts` (#491).

- **Writes from another origin are refused (403).** The session cookie is
  `SameSite=Lax`, which stops a cross-*site* page but not another app on the same
  NAS: a different port on the same host is the same site, and its pages could
  otherwise send writes that carry the cookie. A `POST`, `PUT`, `PATCH` or
  `DELETE` under `/api` is refused when the browser's `Sec-Fetch-Site` is anything
  but `same-origin`, or, without that header, when `Origin` differs in scheme,
  host or port from the requested origin. Behind a reverse proxy, the fallback
  uses the first entry of `X-Forwarded-Host` and `X-Forwarded-Proto`. The request's
  own host is also accepted, but only with the forwarded scheme. With no forwarded
  scheme, a plain-HTTP request accepts either scheme, since a TLS proxy that keeps
  `Host` looks the same. Forward the scheme to have it checked. A client that sends no `Origin`
  at all — `curl`, a script with a token — is not affected.
- **A request body must be JSON (415 otherwise),** so no write can ride a
  request a browser sends without a CORS preflight. Bodiless writes need no
  `Content-Type`. The database import is the exception: it is multipart.
- **Bodies are capped at 64 KB (413),** except the import, which keeps its own
  256 MB cap. Login refuses a password longer than setup accepts before hashing it.
- **Response headers.** A `Content-Security-Policy` allowing scripts from the app
  only (inline styles are allowed because the tooltip library injects its
  stylesheet) and no other origin for anything, `frame-ancestors 'none'` and
  `X-Frame-Options: DENY` against clickjacking, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on `/api`.
- **Errors say nothing about their cause.** An unexpected 500 answers
  `internal error` and logs the detail; the server never serves Bun's development
  error page.

**Not done:** the `Host` header is not validated, so a DNS-rebinding page could
reach the unauthenticated endpoints (login, and setup on an unclaimed instance)
through a visitor's browser. Undecided; tracked on #504.

## Database maintenance (export / import / reset)

**Settings → Data → Database** exposes three whole-database operations, backed by
`POST /api/maintenance/{export,import,reset}`. They require authentication like
the rest of `/api`, and carry three further controls the rest of the API does
not, because an export holds everything else the server knows.

An export **leaves out** every table an import refuses to read: both TrueNAS keys
(`platform_credential`, and #430's root-equivalent `remedy_write_credential`), the
session-signing secret (`auth_state`), the admin's password hash (`admin_account`),
the API-key hashes (`api_keys`), the browser sessions (`sessions`) and the
managed-remedy record. An import keeps the live copies of all of these
anyway, so a backup loses nothing by not carrying them, and a leaked backup cannot
hand out a key or a signing secret. The copy is vacuumed after the rows are deleted,
so they do not survive in free pages.

- **POST only, including export.** The session cookie is `SameSite=Lax`, which
  still rides top-level GET navigations, so a GET export could be triggered by a
  link on a hostile page. Nothing here is reachable by navigation.
- **A confirmation header.** Every request must send
  `X-SpinWatch-Confirm: <operation>` matching the endpoint, or it gets **428**. A
  custom header cannot be attached cross-origin without a CORS preflight this
  server never answers, which is what closes the CSRF path that ambient cookie
  auth would otherwise leave open on a state-changing POST.
- **The admin password, again, for an export.** The body is `{"password": "…"}`;
  a wrong or missing one is **403**, and five in a window lock exports out
  with **429** and `Retry-After`. All sessions and API tokens share the admin
  account's export limit, so minting another key does not reset it. Pending
  password checks count toward the limit too, on both export and login. Login
  keeps its separate limit per client address. A session cookie or an API token
  alone can no longer walk off with the whole history of the NAS.
- **One at a time.** Concurrent calls get **409** — two interleaved imports would
  merge two payloads into one database.
- **A safety copy first.** Import and reset snapshot the current database to
  `<data-dir>/backups/spinwatch-<timestamp>-pre-{import,reset}.db` before
  touching anything, keeping the five most recent. An upload that fails
  validation is rejected *before* a backup is taken, so a run of bad files
  can't rotate the real recovery points out of that ring.

### What survives, and why

An **import** never takes the credential tables from the payload: `auth_state`
(the HMAC secret that signs session cookies), `admin_account`, `api_keys`, `sessions`,
`platform_credential`, `remedy_write_credential` and `remedy_managed`. Two
reasons, one of them a security property:

1. A crafted "backup" could otherwise plant a signing secret its author already
   knows, an admin password they chose, an API token whose hash they inserted, or
   a middleware host they control. An honest old backup would also revive an API
   key revoked since it was taken (#490).
2. The operator performing the restore stays logged in as themselves, so they
   can actually verify the result.

Everything else is replaced. API keys are **not** restored: restoring onto a fresh
install means minting them again in Settings.

A payload must hold plain tables only. A view, a trigger or a virtual table is
refused before anything is touched (#490): the copy reads tables by name, so a
view under a table's name would run its own query on the server's only thread.

A **reset** is the other way round: it keeps only `auth_state`, so the admin
account and the TrueNAS key go with the data and the app returns to first-run
setup. Use `AUTH_RESET` if you only want to recover a lost password; reset is for
starting over.

An **exported snapshot omits** the signing secret, admin password hash, TrueNAS
read and write keys, and managed remedy records. Internal safety backups remain
complete and stay on the data volume.

Imports are validated before the live database is touched: SQLite magic bytes,
`PRAGMA integrity_check`, and a schema check. A backup from an **older**
SpinWatch is migrated forward automatically; one from a **newer** build is
refused, since its schema may carry columns this build would silently drop.

```bash
# Scripted export against a running server. A token cannot export (#496), so
# sign in for a session cookie first; the export asks for the password again.
curl -c jar -H 'Content-Type: application/json' \
     -d '{"username":"admin","password":"…"}' http://localhost:7070/api/auth/login
curl -b jar -X POST -H 'X-SpinWatch-Confirm: export' -H 'Content-Type: application/json' \
     -d '{"password":"…"}' -o backup.db http://localhost:7070/api/maintenance/export
```

## Configuration (TrueNAS / Docker)

Set these as environment variables on the `core` container — the same place
TrueNAS app installs expose env config:

| Variable | Purpose |
|---|---|
| `AUTH_USERNAME` | **First-boot seed only.** Creates the admin account when none exists |
| `AUTH_PASSWORD` | First-boot seed. Plaintext password, hashed at creation |
| `AUTH_PASSWORD_HASH` | First-boot seed. Pre-hashed argon2 password (alternative to the above) |
| `AUTH_RESET` | `1` deletes the admin account **and** the TrueNAS key on boot, returning to setup. Unset it afterwards |
| `AUTH_SECRET` | Cookie-signing secret. Optional — when unset, one is generated on first boot and persisted in the DB, so sessions already survive restarts and redeploys. Set it to pin the value (e.g. to share it across instances or to force a global logout by changing it) |
| `AUTH_SESSION_TTL_DAYS` | How long a login lasts, in days (default `30`, max `365`) |
| `API_TOKEN` | Static bearer token for scripts/automation. Read-only unless `API_TOKEN_ACCESS=write` |
| `API_TOKEN_ACCESS` | `write` lets `API_TOKEN` send writes. It never reaches the session-only routes ([What a token may do](#what-a-token-may-do-496)) |
| `AUTH_COOKIE_SECURE` | `true`/`false` to force the cookie's `Secure` flag; unset follows whether core serves HTTPS itself (`docs/HTTPS.md`) |

Locally, copy `.env.example` → `.env.local` and fill these in. A good
`AUTH_SECRET` / `API_TOKEN`:

```bash
openssl rand -hex 32
```

## Programmatic / agent access

For scripts (or an AI agent driving the dev instance), use the bearer token
rather than the login form:

```bash
curl -H "Authorization: Bearer $SPINWATCH_API_TOKEN" \
     http://localhost:7070/api/disks
```

The helper `scripts/dev/api.sh` wraps this — it reads `SPINWATCH_BASE_URL`
(default `http://localhost:7070`) and `SPINWATCH_API_TOKEN` from the environment
or `.env.local`, and curls a path:

```bash
scripts/dev/api.sh /api/disks
scripts/dev/api.sh -X POST /api/control/sleep/3   # needs a token with write access
```

Notes:

- The token authorizes **API** calls. Rendering authenticated *pages* in a
  headless browser needs a session cookie — log in via `POST /api/auth/login`
  and reuse the `set-cookie`.
- There is no open mode to fall back on, so **dev needs credentials too**.
  `task dev` seeds an admin from `AUTH_USERNAME`/`AUTH_PASSWORD`, and
  `task server:seed` writes one into the demo database, so the dev server and
  the `screenshot-app` loop come up already claimed.
