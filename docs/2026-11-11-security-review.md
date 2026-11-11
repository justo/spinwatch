# Security review before v1

2026-11-11. Requested on #483. Reviewed at `develop` `68bcac5`.

This is the first review of the whole app as an attacker would see it. Each piece
had been built with care (auth #243, the export lockout #441, the minimal probe
profile #453, the walled-off remedies module #430). Nobody had looked across them.

**Every finding is an issue on the v1.0 milestone, or is listed under
[Accepted](#accepted-with-reasons) with the reason.** This page is the map and the
evidence; the issues carry the fixes.

## Summary

| | Severity | Finding | Issue |
|---|---|---|---|
| F1 | **High** | An admin session can make core send the stored write key to a host of its choosing, which turns "SpinWatch admin" into "root on the NAS" | #489 |
| F2 | **High** | The probe's TCP debug port is on by default and needs no key | #480 |
| F2b | Medium | The probe returns any cron job or init script whose tag starts with a caller-chosen prefix | #498 |
| F3 | Medium | A database import restores API keys, so a backup can plant or revive an admin token | #490 |
| F4 | Medium | Writes are accepted from any origin; only two route groups ask for a confirm header | #491 |
| F5 | Medium | A session cannot be revoked and signing out does not end it; there is no password change | #492 |
| F6 | Medium | Every API token is a full admin | #496 |
| F7 | Low–Medium | A deleted TrueNAS key stays in the safety backups; data files are world-readable | #497 |
| F8 | Low | The image runs Bun in development mode; error pages and 500s leak internals | #491 |
| F9 | Low | No request body limit; the login limiter never forgets an address | #491 |
| F10 | Low | An imported file can define a table as a view and hang the server | #490 |
| F11 | Low | TLS verification is off by default and `ws://` is accepted, so key confidentiality rests on the path being local | #489 |
| F12 | Info | Actions pinned by tag; workflow input interpolated into a shell step | #482 |
| F13 | Info | `core` runs as root with default capabilities | #481 |
| F14 | Info | Image bases unpinned; the privileged probe is built on `alpine:edge` | #482 |
| F15 | Info | Unvalidated config writes and list limits | #491 |

Severity is impact on a real install, given what the attacker must already have:

- **High**: crosses a boundary the design promises, or needs nothing but a foothold on the host.
- **Medium**: needs an admin credential, another app on the NAS, or a file the operator imports.
- **Low**: defence in depth, or bounded denial of service.

## How it was done

- Read every route in `src/core/server/src/routes/`, the auth module, the
  database import/export, the credential stores and the remedy action sender.
- Read the probe's HTTP server, its middleware, the credential and remedy
  handlers, `internal/remedies`, `internal/hostcmd`, and how `internal/platform`
  dials TrueNAS.
- Ran `core` locally against the seeded demo database and sent it requests:
  response headers, unauthenticated access, cookie flags, cross-origin writes,
  logout, static path traversal, oversized bodies, malformed input.
- Wrote a proof of concept for F1 against the real routes with a stub probe.
- Read the compose file, both Dockerfiles and every workflow.

**Not covered.** The probe was not run, so nothing here was tested against a real
middlewared, a real socket or the rig. The dependency scanners (`govulncheck`,
`bun audit`) were not run locally; `security.yml` runs them daily. The UI was
searched for dangerous sinks, not audited line by line. No fuzzing. `tools/` and
the replacement-capture script were skipped because #292 removes them.

## Threat model

### What is worth protecting

1. **The `SYSTEM_CRON_WRITE` key** (#430). It can create and run a cron job as
   root, so it is the NAS.
2. **The `READONLY_ADMIN` key.** Every `_READ` role on TrueNAS: users, shares,
   keys, audit records.
3. **The probe's privilege.** `SYS_ADMIN`, `SYS_RAWIO`, `SYS_PTRACE`, the host
   PID namespace, `/dev`, every pool read-only, and `nsenter` into the host. A
   compromised probe is a compromised host.
4. **The recorded history.** Which process touched which path and when, SMB
   client addresses, drive serials, pool topology.
5. **The drives.** `hdparm -y` on demand.

### Boundaries

```
browser ──HTTP :7070──▶ core ──Unix socket (0600)──▶ probe ──wss──▶ TrueNAS API
                         │                            │
                     SQLite /data                 host: /dev, /mnt, nsenter
                 (both keys, history)             TCP :7072 (debug)
```

- **Browser → core.** Session cookie or bearer token. One admin, no roles.
- **core → probe.** The socket's file mode is the only control. Core is trusted
  with everything the probe's API offers.
- **probe → TrueNAS.** The read key on a standing connection, checked against a
  read-only method allowlist. The write key on a session opened for one action,
  against a nine-method allowlist.
- **probe → host.** Fixed argument lists, validated device and pool names, no
  shell, one package allowed to import `os/exec`.

### Who attacks, and what they reach today

| Adversary | Starts with | Reaches today |
|---|---|---|
| A device on the LAN | Network access to `:7070` | Login (5 tries / 15 min / address), and setup while the instance is unclaimed. With a sniffed cookie (plain HTTP), everything an admin has |
| A process on the NAS host, or a container with host networking | `127.0.0.1:7072` | **The whole probe API, no credential (F2).** File activity, SMB clients, drive standby, and other entries' cron commands (F2b) |
| Another web app on the NAS | Being served from the same hostname | Its server receives the SpinWatch session cookie, because cookies are not scoped to a port. Its pages can send writes that carry it (F4) |
| A holder of an admin session or token | That credential | Everything in the UI, **plus the write key itself (F1)**, which the design says they must not get |
| The author of a backup file | The operator importing it | A working admin token (F3), or a hung server (F10) |
| A compromised `core` | Code execution in the unprivileged container | Both keys (it stores them), the whole probe API, and any remedy plan it likes if a write key is stored. See [Accepted](#accepted-with-reasons) |
| A reader of the data volume | The SQLite file | Both keys, the admin hash, the signing secret |

## Findings

### F1 — the write key can be sent to another host (High) · #489

The managed path keeps the write key away from the admin on purpose: no route
returns it, the export omits it, and the plan it may run is fixed and
fingerprinted. `docs/AUTH.md` says the key is bound to the NAS's identity, "so
changing an address cannot send a stored write key … to a different system".

The identity is `system.host_id` **as answered by whichever host the platform
credential names**. It is not secret (`GET /api/config` serves it as
`remedy_host_id`), and `binding.test.ts` pins that the same id at a new address
is accepted. So an admin-level caller reads the id, stands up a server that
answers with it, repoints the platform credential there with
`auth_mechanism: "plain"`, and triggers an undo. Core lends the key; the probe
dials the new host and logs in with PLAIN, which sends the key.

Proof of concept, real routes and a stub probe:

```
operator apply -> ok sent to mynas
GET /api/config leaks remedy_host_id = aaa111
repoint -> 200
undo -> ok | write key sent to host: attacker.example | mechanism: plain | key: <stored write key>
```

The read key is not exposed this way: a `PUT` must carry a new key, so the stored
one never travels to a new host.

### F2 — the probe's debug port (High) · #480

Filed before this review; restated because it is the entry point for F2b.
`infra/docker-compose.yml` always sets `DEBUG_PORT` and leaves `API_KEY` empty,
and `authMiddleware` passes everything when the key is empty. The comment on
`guardCredentialRoute` calls that "tolerable for reads and for /sleep". It is
not: the reads are the NAS's file activity, and `/sleep` changes drive state.

### F2b — a caller-chosen tag prefix (Medium) · #498

`GET /platform/tagged?prefix=` returns matching init scripts and cron jobs with
their commands. `validPrefix` accepts any printable string, so one letter at a
time enumerates every described entry on the NAS. Core only ever sends
`SpinWatch:`; the probe does not insist on it.

### F3, F10 — the import (Medium, Low) · #490

The import refuses the tables that hold credentials, with one exception:
`api_keys`. A crafted file plants the hash of a token its author knows; an
honest old backup revives a token the operator revoked. Separately, the copy
never checks that a payload's "table" is a table, so a view over a
non-terminating query hangs the single-threaded server.

What holds: SQLite will not let a view or trigger in the attached file reference
the live schema, `load_extension` is off, and the copy is by explicit column list
inside one transaction after a safety backup.

### F4 — cross-origin writes (Medium) · #491

`SameSite=Lax` blocks a cross-**site** page. Another port on the same host is the
same site. Confirmed with a foreign `Origin` and a `text/plain` body: `POST
/api/keys` minted a key, `POST /api/control/sleep/:id` reached the probe call,
`POST /api/change-markers` wrote a row. The maintenance and remedy routes
refused, because they ask for `X-SpinWatch-Confirm`.

### F5 — sessions (Medium) · #492

A cookie copied before logout still authenticates after it, for up to 30 days.
The only revocations are renaming the account, changing `AUTH_SECRET`, or
`AUTH_RESET`, which deletes both TrueNAS keys. No route changes the password.

### F6 — tokens (Medium) · #496

A token minted for a script can replace the TrueNAS credential, apply a remedy,
reset the database and mint more tokens. Only the export asks for the password.

### F7 — deleted keys (Low–Medium) · #497

Safety backups are whole-database copies kept five deep in `/data/backups`, and
nothing sets `secure_delete`. "Delete key" removes the live row only.

### F8, F9, F15 — web hygiene (Low, Info) · #491

No `Content-Security-Policy`, frame, sniffing or referrer header on any response.
`NODE_ENV` is unset in the image, so Bun serves its development error page (the
absolute source path and the error text) for a throw outside Hono, and
`apiErrorHandler` returns `err.message` as is. A 20 MB body to the
unauthenticated login was read and hashed. `PATCH /api/config` validates nothing;
`?limit=-1` on the events list returns every row.

### F11 — the path to TrueNAS (Low) · #489

`tls_skip_verify` defaults to true because TrueNAS ships a self-signed
certificate, `ws://` is accepted, and before 27 the only mechanism is PLAIN. An
attacker on the path would read the key. With the default host the path never
leaves the machine, which is why this is Low; pinning the certificate when a key
is saved (part of #489's fix) removes the reliance.

## Checked, and it held

Worth recording so the next review does not repeat it.

- **Command execution.** Every host command is a fixed argv built in
  `internal/hostcmd`; device and pool names are validated against patterns that
  cannot start with `-` or contain `..`; nothing goes through a shell.
- **SQL.** Every statement with request input is parameterised. The interpolated
  ones interpolate constants or names read from `sqlite_master`.
- **Static files.** Eight traversal encodings against a real `public/` directory
  all returned the SPA shell, never the file outside it.
- **Secrets on the wire and in logs.** `platform.Secret` masks itself in `%v`,
  `slog` and JSON. No route returns either key. The export omits both key tables,
  the signing secret, the admin hash and the managed-remedy record. `/api/debug`
  dumps a fixed list of tables that includes none of them.
- **Auth.** Argon2id with a verify that runs whether or not the username matched;
  the HMAC check is constant-time; a bearer token cannot reach the app before an
  admin exists; the setup endpoint is 409 once claimed and cannot replace an
  account; the limiter counts in-flight attempts.
- **Shell text SpinWatch generates.** Every path in the do-it-yourself script and
  install commands goes through `shQuote`, and the script body is pinned by a
  golden file.
- **The remedy plan.** The probe validates it independently of core: every entry
  tagged, printable ASCII only, bounded counts and lengths, and it only ever
  deletes ids core recorded.
- **The probe socket.** Mode `0600`, on a tmpfs volume only the two containers
  mount.
- **Workflows.** Least-privilege `permissions` per job, no `pull_request_target`,
  release by manual dispatch only.
- **The UI.** No `dangerouslySetInnerHTML`, no `innerHTML`, no token in
  `localStorage`; external links carry `rel="noreferrer"`.

## Accepted, with reasons

- **A compromised `core` holds both keys and the probe's whole API.** Core must
  replay the read key on every reconnect and lend the write key per action, so it
  has to be able to read them. The probe's allowlists limit what a *bug* in core
  can do, not what an attacker in core can. The mitigations are to shrink core's
  attack surface (#481, #491) and never store a write key that is not needed.
- **A compromised `probe` is the host.** That is the price of fanotify, raw ATA
  and `nsenter`. #453 measured the minimal profile; nothing here reduces it
  further.
- **Cookies are not scoped to a port.** Any other web app on the NAS's hostname
  receives `sw_session`. `__Host-` cookies need HTTPS, which a LAN app on a
  self-signed NAS does not have by default. What can be done is to make a leaked
  cookie revocable (#492) and worth less (#489, #496).
- **Plain HTTP by default.** As for every app in the TrueNAS catalog. The
  operator's fix is a TLS proxy and `AUTH_COOKIE_SECURE=true`; `SECURITY.md`
  says so.
- **Whoever reaches a fresh install first claims it.** Documented in
  `docs/AUTH.md`, and the same as Grafana or Portainer. A DNS-rebinding page
  could do it through a victim's browser during that window; #491 asks for a
  decision on `Host` validation.
- **The login lockout is per source address.** If a deployment NATs every client
  to one address, five wrong passwords lock everyone out for 15 minutes. Not
  observed; Docker's port publishing normally preserves the client address.
- **The reader of the data volume has everything.** Encrypting keys at rest with
  a secret stored beside them would be theatre.

## Decisions recorded for #483

- **Security headers: ship them.** Tracked on #491, with screenshots required,
  since a wrong policy blanks the page only at runtime.
- **`SECURITY.md`** is in the repo root and points reporters at GitHub's private
  reporting. That feature has to be switched on in the repository's settings.

## Suggested order

1. #480 and #498: close the unauthenticated probe port and the prefix.
2. #489: the write key.
3. #491: origin check, headers, production mode, body limit. One change site.
4. #490: the import.
5. #492, #496: sessions and token scope. These two make every other leak smaller.
6. #497, #481, #482.
