# Authentication

SpinWatch's `core` service is the only browser-facing surface: it serves the SPA,
the REST API, and the SSE stream on one port (`7070` on the host). That port
exposes config edits and `POST /api/control/sleep/:id` (spins a drive down), so
it must not be reached by anyone untrusted. This is issue
[#31](https://github.com/justo/spinwatch/issues/31).

## Model

Two independent ways to authenticate:

1. **Browser session** — the login page (`POST /api/auth/login`) checks the
   username/password and sets an `sw_session` cookie. The cookie is a *stateless*
   HMAC-signed token (`base64url(payload).base64url(signature)`), so there is no
   server-side session store. `EventSource` (the SSE stream) can't send custom
   headers, so cookie auth is what makes the live stream work. See
   [Session lifetime](#session-lifetime) for how long a login lasts.
2. **API token** — sent as `Authorization: Bearer <token>` or
   `X-API-Key: <token>`. Meant for scripts and programmatic clients; it skips the
   login flow entirely, and wins over a cookie when both are present. Two flavours
   are accepted:
   - the static `API_TOKEN` env var, and
   - **DB-backed keys** created from the **Settings → API Access** page. Each is a
     random `sw_…` token stored only as a SHA-256 hash — the plaintext is shown
     once at creation and never again. Keys are listed (name, prefix, created /
     last-used) and can be revoked from the same page; revocation is immediate.
     Managing keys requires an authenticated session, and the keys are only
     consulted while auth is enabled (see below).

Passwords are hashed with argon2 (`Bun.password`). A plaintext `AUTH_PASSWORD` is
hashed once at startup; `AUTH_PASSWORD_HASH` lets you supply a pre-computed hash.
API tokens are compared by hash/constant-time equality, never logged.

### Enforced only when configured

Auth is **enabled only when credentials are set** — either a login pair
(`AUTH_USERNAME` plus `AUTH_PASSWORD`/`AUTH_PASSWORD_HASH`) or an `API_TOKEN` on
its own (token-only locks the port for scripted access; the browser login page
then has no usable credentials). With nothing configured
the server runs **open** and logs a loud warning on boot. This keeps local dev and
the design-sync screenshot loop friction-free; production deploys set the env vars.

`/health` and the static SPA bundle are always public (the SPA has to load in
order to render its own login page). Everything under `/api/*` except
`/api/auth/*` requires authentication.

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

Changing `AUTH_SECRET`, wiping the database, or changing the username
invalidates outstanding sessions — that (plus the logout button) is the way to
kick a session out early, since there is no server-side session store to revoke.

## Danger zone (database export / import / reset)

**Settings → Danger Zone** exposes three whole-database operations, backed by
`POST /api/maintenance/{export,import,reset}`. They are the only endpoints that
hand out or destroy the entire database, so they carry controls the rest of the
API does not.

They do **not** require auth to be configured. Running open is a deliberate,
supported choice (above), and it is the operator's to make — refusing to export
your own database on a machine you chose to leave open would second-guess a
decision already taken, and would protect nothing while the rest of `/api`
answers freely on the same port.

The controls that remain defend against accidents and cross-origin attacks,
not against the operator:

- **POST only, including export.** The session cookie is `SameSite=Lax`, which
  still rides top-level GET navigations, so a GET export could be triggered by a
  link on a hostile page. Nothing here is reachable by navigation.
- **A confirmation header.** Every request must send
  `X-SpinWatch-Confirm: <operation>` matching the endpoint, or it gets **428**. A
  custom header cannot be attached cross-origin without a CORS preflight this
  server never answers, which is what closes the CSRF path that ambient cookie
  auth would otherwise leave open on a state-changing POST.
- **One at a time.** Concurrent calls get **409** — two interleaved imports would
  merge two payloads into one database.
- **A safety copy first.** Import and reset snapshot the current database to
  `<data-dir>/backups/spinwatch-<timestamp>-pre-{import,reset}.db` before
  touching anything, keeping the five most recent. An upload that fails
  validation is rejected *before* a backup is taken, so a run of bad files
  can't rotate the real recovery points out of that ring.

### What survives, and why

`auth_state` — the HMAC secret that signs session cookies — is **never read from
an imported file and never cleared by a reset**. Two reasons, one of them a
security property:

1. A crafted "backup" could otherwise plant a signing secret its author already
   knows, letting them forge session cookies for your server indefinitely.
2. The operator performing the restore stays logged in, so they can actually
   verify the result.

Everything else is replaced, including `api_keys` — a restored backup brings back
the keys that existed when it was taken, and a reset revokes all of them.

An **exported snapshot contains everything**, API-key hashes and the signing
secret included. Treat the file as a credential.

Imports are validated before the live database is touched: SQLite magic bytes,
`PRAGMA integrity_check`, and a schema check. A backup from an **older**
SpinWatch is migrated forward automatically; one from a **newer** build is
refused, since its schema may carry columns this build would silently drop.

```bash
# Scripted export against a secured server.
curl -X POST -H "Authorization: Bearer $SPINWATCH_API_TOKEN" \
     -H 'X-SpinWatch-Confirm: export' \
     -o backup.db http://localhost:7070/api/maintenance/export
```

## Configuration (TrueNAS / Docker)

Set these as environment variables on the `core` container — the same place
TrueNAS app installs expose env config:

| Variable | Purpose |
|---|---|
| `AUTH_USERNAME` | Login username (required to enable auth) |
| `AUTH_PASSWORD` | Plaintext password, hashed at startup |
| `AUTH_PASSWORD_HASH` | Pre-hashed argon2 password (alternative to the above) |
| `AUTH_SECRET` | Cookie-signing secret. Optional — when unset, one is generated on first boot and persisted in the DB, so sessions already survive restarts and redeploys. Set it to pin the value (e.g. to share it across instances or to force a global logout by changing it). |
| `AUTH_SESSION_TTL_DAYS` | How long a login lasts, in days (default `30`, max `365`) |
| `API_TOKEN` | Static bearer token for scripts/automation |
| `AUTH_COOKIE_SECURE` | `true` to mark the cookie `Secure` (serve over HTTPS) |

Locally, copy `.env.example` → `.env.local` and fill these in. A good
`AUTH_SECRET` / `API_TOKEN`:

```bash
openssl rand -hex 32
```

## Programmatic / agent access

For scripts (or an AI agent driving the dev instance) against a secured server,
use the bearer token rather than the login form:

```bash
curl -H "Authorization: Bearer $SPINWATCH_API_TOKEN" \
     http://localhost:7070/api/disks
```

The helper `scripts/dev/api.sh` wraps this — it reads `SPINWATCH_BASE_URL`
(default `http://localhost:7070`) and `SPINWATCH_API_TOKEN` from the environment
or `.env.local`, and curls a path:

```bash
scripts/dev/api.sh /api/disks
scripts/dev/api.sh -X POST /api/control/sleep/3
```

Notes:

- The token authorizes **API** calls. Rendering authenticated *pages* in a
  headless browser needs a session cookie — log in via `POST /api/auth/login`
  and reuse the `set-cookie`, or just run the dev server open (no credentials).
- In day-to-day dev the server is typically open, so no token is needed; the
  token matters when testing the secured configuration.
