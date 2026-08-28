## Commands

```bash
bun test
bun run src/index.ts   # needs DB_PATH; PROBE_SOCKET must be set or poll loop is disabled
```

## Key files

| File | Purpose |
|---|---|
| `src/poller/probe-client.ts` | HTTP client for the probe (Unix socket or TCP) |
| `src/poller/state-machine.ts` | normalizePowerMode, isSleep, per-device last-state tracker |
| `src/poller/attribution/` | Staged pipeline: `pipeline.ts` (driver) → `stages/` (normalize·enrich·group·score·selectPrimary) · `enrichers/` (registry + one file per enricher) · `causes/` (non-file causes: `zfs.ts`·`txg.ts`·`journal.ts`) · `dataset.ts` (path→dataset) |
| `src/poller/attribution/knowledge/` | Knowledge base (#78) — what a recognised program *is*, not merely who it is. One file per program under `programs/<group>/`, added to that group's barrel; `programs/index.ts` composes the groups and `registry.ts` consumes the result. Groups are by **origin** — who ships the software (`truenas`·`platform`·`sharing`·`apps`·`clients`) — not by repo (client-side software has none) and not by `category` (a UI grouping that can be re-cut without moving files). Origin is how work batches, how #174 reports coverage per group, and how source evidence maps: for anything TrueNAS ships, a group is ~1:1 with a repo under github.com/truenas. Entries cite evidence via `source` (an array of plain GitHub permalinks — a string, not a `{repo,path,ref,line}` object, since the parts only ever recombine into the URL) and `verifiedIn` (release tags the shape was read at; a signature carrying `source` must name one). The ref in a citation **must** be a pinned tag or sha, never a branch — `sourceCitesPinnedRef` enforces it in the registry test — TrueNAS tags every component repo in lockstep (`TS-25.10.5`, `TS-26.0.0-BETA.2`), so one string checks out the matching source across middleware/samba/smartmontools/zfs. Matching is **never** gated on version: the probe does not know the release, and an unknown one would become a miss. Multi-version programs declare one signature per shape instead — see `programs/truenas/middlewared.ts`, which spans the 25.x `asyncio_loop` rename and the 26.x `set_name`+`set_cmdline` rewrite. Signatures are declared as **data**, never callbacks: that is what lets `match.ts` bucket them by an anchor token at load time, so recognition costs a map lookup whether the registry holds 5 programs or 500. Pattern-only signatures fall to an `unanchored` tier that *is* scanned linearly — a registry test caps how many may exist, so the KB cannot silently degrade. Two fingerprints: `signatureFingerprint` (ids + signatures) triggers a re-match when it moves; `contentFingerprint` (labels + advice prose) deliberately does not, since rewording changes nothing about what matches. `signatureFingerprint` hashes only the keys in `SIGNATURE_MATCH_KEYS` — an **allowlist**, so citations and version notes stored on a signature cannot trigger a pointless full backfill, and a newly added *matching* field is inert until registered there. `knowledge.test.ts` proves every listed key genuinely moves the fingerprint and that metadata does not. `backfill.ts` re-matches stored identities at boot when the signature fingerprint moved |
| `src/db/identities.ts` | `attribution_identities` — one row per distinct set of captured /proc facts, referenced by both `wake_attributions` and `io_sessions`. The hash covers only *captured* fields, so enricher/KB changes update a row in place rather than forking a new identity. `cgroup_path` is captured **and hashed** (#176) — the KB anchors signatures on it, so two processes under different systemd units must be distinct identities or they share one `known_cause` and whichever is seen first after a restart decides what it says. That costs a one-time re-key of existing rows, taken deliberately. Anything hashed here must also be mirrored in the inlined hash inside migration 21's `backfillIdentities`, or every migrated row hashes to something the live path never produces and its history is orphaned; `identities.test.ts` pins the two together. Normalising here is what keeps a KB re-match bounded by identity count (hundreds) instead of history size (millions) |
| `src/poller/loop.ts` | Poll loop — fetch /info (stamps `probe_last_contact`), then /drives, registerDisk, detect transitions, insertWake, SSE. Contact is stamped from **/info, not /drives**: a probe in diagnostic mode answers /info and 503s /drives, so stamping from /drives would fire `probe_unreachable` (wrong) and suppress `probe_incompatible` (right). /info rather than /health since #88 — /health is now a bare 200 with no compat verdict. `waitForProbe` still polls /health: readiness is just "answering", and that route is unauthenticated so it cannot fail on credentials. Also stamps the probe's `/info` **placement facts** into the `pool_placement` config key for the `pool_appdata` rule (#130) — and *deletes* that key when the field is absent, since a probe too old to report placement must not leave an advisory standing on facts nothing can re-confirm |
| `src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod (both run migrations) |
| `src/db/schema.sql` | Frozen v1 baseline (migration 001) — disks keyed by serial, pool_memberships time-bounded |
| `src/db/migrations.ts` | Ordered, idempotent boot migrations. Add schema changes here as new entries — never edit schema.sql |
| `src/db/maintenance.ts` | Whole-database export/import/reset — the only code that destroys user data wholesale. Export is `VACUUM INTO` (a consistent image even while the poll loop writes; a plain file copy would race the WAL). Import migrates the *payload* up to this build's schema on its own handle first, then ATTACHes it and copies table-by-table with **explicit column lists** inside one `defer_foreign_keys` transaction — never a file swap, because the poll loop, the SSE stream and every route hold the live `Database` handle and would be left on a deleted inode. Reset drops and re-runs migrations rather than DELETE-ing per table, so the result matches a fresh install exactly. `PRESERVED_TABLES` (`auth_state`, `schema_migrations`) survives both: keeping `auth_state` out of an import is a security property, not a convenience — a crafted backup could otherwise plant a session-signing secret its author knows. Every destructive call takes a `backups/` safety copy first |
| `src/db/queries/` | Read-model query layer for the browser API (`disks·events·stats·timeline·config·daemon·debug·apiKeys·authState·knowledge·kbState`). Routes call these — no SQL inline in route files. `apiKeys.ts` also mints/hashes/verifies DB-backed API tokens; `authState.ts` holds the persisted session-signing secret; `knowledge.ts` is the post-upgrade digest read model. `kbState.ts` holds KB bookkeeping (fingerprints, digest dismissal) — deliberately **not** in `config`, same reasoning as `auth_state`: `config` is served wholesale by GET and takes arbitrary keys on PATCH, and writing the current fingerprint back would freeze every label at its present verdict forever |
| `src/routes/api/` | Browser-facing REST + SSE, split per domain. `index.ts` composes the modules as `apiRoutes(db, stream, probe, auth?)`; one file per domain (`disks·timeline·events·stats·config·keys·system·control·logs·debug·stream·maintenance`). `maintenance.ts` deliberately does **not** require auth to be configured — running open is the operator's choice, and gating one corner of `/api` while the rest answers freely protects nothing. It does demand `X-SpinWatch-Confirm: <operation>` (a custom header cannot ride a cross-origin request, so it is the CSRF control for cookie auth), is POST-only including export (a `SameSite=Lax` cookie still rides top-level GET navigations), and serialises the three operations behind a mutex. See `docs/AUTH.md` |
| `src/routes/middleware/` | Cross-cutting Hono middleware: `range.ts` (from/to window, default 24h) and `errors.ts` (JSON error handler) |
| `src/probe-logs.ts` | Probe log-file parsing/pagination shared by `/probe/logs` and its download |

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | If unset, poll loop is disabled |
| `PROBE_TCP_URL` | — | Alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | `X-API-Key` sent with `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | Overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | |
| `PORT` | `3000` | |
| `AUTH_USERNAME` | — | Login user. Auth is enforced only when this + a password/token are set |
| `AUTH_PASSWORD` | — | Plaintext password, argon2-hashed at startup |
| `AUTH_PASSWORD_HASH` | — | Pre-hashed argon2 password (alternative to `AUTH_PASSWORD`) |
| `AUTH_SECRET` | DB-persisted | HMAC secret for session cookies. Unset → generated once and stored in `auth_state` (survives restarts/redeploys); random-per-boot only when there's no DB |
| `AUTH_SESSION_TTL_DAYS` | `30` | Session cookie lifetime in days (clamped 1–365) |
| `API_TOKEN` | — | Static bearer token (`Authorization: Bearer` / `X-API-Key`) for scripts |
| `AUTH_COOKIE_SECURE` | `false` | Set `true` to mark the session cookie Secure (HTTPS) |

Auth lives in `src/auth/index.ts` (config, hashing, HMAC session tokens, middleware)
and `src/routes/auth.ts` (`/api/auth/status`·`/login`·`/logout`). The middleware
guards `/api/*`; auth routes and static SPA assets stay public. Besides the static
`API_TOKEN`, DB-backed keys minted from the Settings page also authenticate:
`index.ts` wires `auth.verifyApiKey` to `db/queries/apiKeys`, and `routes/api/keys.ts`
(behind the guard) manages them. See `docs/AUTH.md`.
