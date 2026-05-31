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
| `src/poller/attribution.ts` | Group probe events → WakeAttribution[] with confidence rating |
| `src/poller/loop.ts` | Poll loop — fetch /drives, registerDisk, detect transitions, insertWake, SSE |
| `src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod (both run migrations) |
| `src/db/schema.sql` | Frozen v1 baseline (migration 001) — disks keyed by serial, pool_memberships time-bounded |
| `src/db/migrations.ts` | Ordered, idempotent boot migrations. Add schema changes here as new entries — never edit schema.sql |
| `src/routes/api.ts` | Browser-facing REST + SSE |

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | If unset, poll loop is disabled |
| `PROBE_TCP_URL` | — | Alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | `X-API-Key` sent with `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | Overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | |
| `PORT` | `3000` | |
