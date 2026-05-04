# Session 2026-05-04 — Sidecar merge

## What was done

The two privileged Go sidecar apps (`fatrace-sidecar` and `smartctl-sidecar`) were merged into a
single Go module at `sidecar/`. Both old directories were deleted. All tests were deleted
intentionally — they will be rewritten in a future session.

## Why

4 containers → 2 containers. The new architecture is documented in `docs/REQUIREMENTS.md`.
Short version:

```
sidecar  (privileged)   CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt
app      (unprivileged)  Bun/Hono — poll loop + SQLite + REST/SSE
```

## New sidecar structure

```
sidecar/
  cmd/main.go
  internal/
    drives/
      smartctl.go          State(), Inventory(), Standby(), Parse() — wraps smartctl binary
      pool.go              DiscoverPools() via blkid; DiscoverWatchPaths() via blkid + zfs list
    events/
      buffer.go            Buffer (sliding event window) + Event type
      capture/
        runner.go          Runner struct + NameResolver interface
        fanotify_linux.go  Runner.Run() — Linux fanotify implementation (CAP_SYS_ADMIN)
        run_other.go       Runner.Run() — non-Linux stub (keeps macOS builds green)
      attribution/
        attribution.go     ContainerID(pid) — reads /proc/{pid}/cgroup
        resolver.go        Resolver — container ID → name via Docker socket
    server/
      server.go            HTTP API over Unix socket
  Dockerfile
  go.mod / go.sum
```

## New HTTP API (single socket: /run/spinwatch/sidecar.sock)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/drives` | All drives with device, pool, model, serial, state |
| POST | `/events/query` | Query the sliding event window around a wake time |
| GET | `/health` | ok, watch_paths, buffer_size, buffer_capacity, monitored_devices |

The old per-sidecar routes (`/state`, `/inventory`, `/pools`, `/query`) are gone.

## Key design decisions

- **Watch paths are auto-discovered** via `blkid` + `zfs list` at startup. The old `WATCH_PATHS`
  env var is gone. The compose file mounts `/mnt:/mnt:ro` so the container sees all ZFS datasets.
- **`GET /drives` queries all devices concurrently** (goroutine per device, results indexed by
  position so no mutex needed).
- **`POST /events/query` path validation** is skipped when no watch paths are discovered (best-
  effort fallback rather than hard failure).
- **`EVENT_BUFFER_CAPACITY`** env var controls the sliding window size (default 10000 events).

## Docker compose changes

`fatrace-sidecar` + `smartctl-sidecar` services replaced by a single `sidecar` service.
Permissions are the union of both old containers:

```yaml
sidecar:
  cap_add: [SYS_ADMIN, SYS_RAWIO]
  pid: host
  privileged: true
  device_cgroup_rules: ['b *:* rwm']
  volumes:
    - /mnt:/mnt:ro          # ZFS dataset mount points (auto-discovered)
    - /dev:/dev             # block device access for smartctl
    - /var/run/docker.sock  # container name resolution
    - spinwatch-sockets:/run/spinwatch
```

## Daemon status (NOT updated this session)

The daemon (`daemon/`) still references the old two-socket model (`FATRACE_SOCKET`,
`SMARTCTL_SOCKET`). The compose file now passes `SIDECAR_SOCKET` instead, but the daemon code
hasn't been updated to use it yet. **The daemon will not work against the new sidecar until it is
refactored** — that is the next major task.

The daemon refactor will need to:
1. Replace `SmartctlClient` + `FatraceClient` in `daemon/internal/sidecar/sidecar.go` with a
   single `SidecarClient` that calls `GET /drives` and `POST /events/query`.
2. Remove the poll-per-device loop and replace it with a single `GET /drives` call per tick.
3. Remove `FATRACE_SOCKET` + `SMARTCTL_SOCKET` env vars; add `SIDECAR_SOCKET`.

## Next steps (agreed in session)

1. **Naming review** — review exported function/type names and file names across the new `sidecar/`
   package. Some names carry over from the old code and may not fit the new package structure
   (e.g. `Parse` in `events/buffer.go`, `normalizePowerMode` dead code in `drives/smartctl.go`).
2. **Write new tests** for `drives/`, `events/`, and `server/`.
3. **Refactor the daemon** to use the single `SidecarClient` against the new API.
4. **Merge daemon + web** into a single `app` container (second half of the 4→2 consolidation).
