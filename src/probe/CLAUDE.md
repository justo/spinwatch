## Commands

```bash
go test ./...
go build ./cmd
```

## Key files

| File | Purpose |
|---|---|
| `internal/hostcmd/hostcmd.go` | **Only** package allowed to run external binaries (smartctl, hdparm, blkid, zfs, zpool, journalctl). `os/exec` is banned everywhere else — `internal/hostcmd/boundary_test.go` fails CI if any other package imports it. fanotify syscalls are the one documented exception, in `events/capture/fanotify_linux.go`. All binaries except smartctl are the **host's**, run via `nsenter` into PID 1's mount namespace — zfs/zpool must match the host's zfs.ko, so the image doesn't bundle them (#147). smartctl is bundled (needs ≥ 7.5 for `power_mode.name`, newer than TrueNAS ships). Since nsenter is always present, a missing host binary arrives as an ExitError, not `exec.ErrNotFound` — wrappers classify it into `ErrHostBinaryNotFound` / `ErrHostNamespace` (match with `errors.Is`); never discard these silently |
| `internal/drives/smartctl.go` | smartctl wrapper — State(), Inventory() |
| `internal/drives/pool.go` | blkid + zfs mount — DiscoverPools(), DiscoverDatasets() (mountpoint→dataset), PoolNames(), ResolveAllowlistPools(). DiscoverPools runs at startup only (blkid raw-probes every block device); pool changes require an app restart. DiscoverDatasets is cheap by comparison and re-runs whenever the mount table changes (#24), so dataset mounts do not. DiscoverPools returns an error distinct from an empty map — "blkid could not run" and "no ZFS members exist" have opposite remediations, so main.go must never collapse them. ResolveAllowlistPools aliases stable `/dev/disk/by-id/…` DEVICES entries onto the kernel names blkid keys by, or those drives report an empty pool |
| `internal/events/buffer.go` | Sliding event window (fixed-capacity circular buffer) + Event shape |
| `internal/events/capture/fanotify_linux.go` | fanotify listener (CAP_SYS_ADMIN); runner.go holds the mount table. `mountinfo_linux.go` watches `/proc/self/mountinfo` so a dataset mounted after startup gets marked — it polls with POLLPRI but decides on a digest of the table's **zfs lines only** (other filesystems cannot move a watch path, and hashing them would put container-overlay churn on the discovery path), because the kernel's POLLPRI edge proved lossy in testing. Interval and watched fs type are Runner fields so the mount tests can use tmpfs on a short interval |
| `internal/events/attribution/attribution.go` | Attribute(pid) → full process identity |
| `internal/events/attribution/proc.go` | best-effort /proc readers (cmdline, ppid, uid, cgroup, runtime) |
| `internal/events/attribution/cache.go` | short-TTL per-PID attribution cache |
| `internal/zfs/` | ZFS maintenance sensor — samples `zpool status` for scrub/resilver/trim |
| `internal/txg/` | ZFS txg sync sensor — samples `/proc/spl/kstat/zfs/<pool>/txgs` for dirty-data flushes |
| `internal/journal/` | On-demand journald correlation — host-daemon wake sources (smartd, middlewared, zed, …) |
| `internal/placement/` | Placement facts (#130) — which monitored pools host data that is written continuously *by construction*: the Docker data-root, `<pool>/.system`, the apps dataset. The last two are matched on **mountpoint** (`/var/db/system`, `/mnt/.ix-apps` — the paths middleware pins the live datasets to, cited in `canonicalMounts`), never on dataset name: names repeat across pools after a migration, a replication or a foreign import, and a leftover is not keeping its pool awake. `zfs mount -j` reports each entry's real mount path out of `/proc/self/mounts`, which is what makes the system dataset visible despite being `mountpoint=legacy` and an unmounted leftover invisible. Purely derived from things the probe already has (the runner's live mount table, plus the Docker socket it already dials for container names), so it adds no host command and no privilege. Served on `/info`; cached for ten minutes, because the web service polls `/info` every tick and this describes configuration, not activity. The Docker half degrades to nothing when the socket is absent or the daemon is down — the mount-table findings stand alone, which is why a Docker failure is a debug line, not an error |
| `internal/preflight/` | Startup host-compatibility checks (#33) — host binaries present and reachable, versions at their floors (`zfs`/`zpool` ≥ 2.3.0), fanotify actually permitted by the host kernel, DEVICES entries real. Scope is **only what the host supplies**: container caps and bind mounts are ours (`infra/docker-compose.yml`) and the bundled smartctl is pinned in our Dockerfile, so none of those are checked — a missing `CAP_SYS_ADMIN` already surfaces as `ErrHostNamespace` on every host tool. Everything is injected via `Deps`, so it unit-tests with no host binaries and no privileges. Any `fail` puts the probe in diagnostic mode; version banners that won't parse are `warn`, never `fail` |
| `test/hostsim/` | Integration harness — a fake `nsenter` + host binaries on PATH, so preflight and hostcmd run through **real** `os/exec` and the real server runs over a **real** Unix socket. Everything under `internal/` stops at the exec boundary; this is the only place the halves are proven to fit. Runs in normal CI (no build tag) — unlike `test/live/`, which needs a NAS |
| `internal/server/server.go` | HTTP API over Unix socket. `SetPreflight` attaches the report: a failing one gates every functional route behind 503 while `/health`, `/info`, `/metrics`, `/diagnostics` and `/loglevel` keep serving. Since #88 `/health` is liveness only — a bare 200, empty body, and the only auth-exempt route. `/info` carries watch paths, mount table, monitored devices, `placement` (#130) and `compat.{ok,warn}`; `/metrics` carries the buffer counters; check detail stays on `/diagnostics`. `/info` must stay ungated in diagnostic mode: core stamps `probe_last_contact` from it |

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | Unix socket path |
| `EVENT_BUFFER_CAPACITY` | `10000` | Circular buffer size |
| `DEVICES` | — | Optional comma-separated allowlist. Entries are validated at startup (`hostcmd.ValidateDevice`) and a malformed one is fatal — otherwise it fails silently once per drive per poll tick forever. `/dev/disk/by-id/…` is accepted and preferred |
| `DEBUG_PORT` | — | Also serve full API on TCP if set |
| `API_KEY` | — | Required on TCP port (Bearer / X-API-Key); /health exempt |
| `LOG_LEVEL` | `info` | Initial level only; change at runtime via `POST /loglevel?level=…`. Set `debug` for per-event detail |
| `LOG_THROTTLE_WINDOW` | `5s` | Window for collapsing bursts of identical log lines into one + `(suppressed N)`. `0`/invalid disables |
