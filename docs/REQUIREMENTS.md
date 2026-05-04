# SpinWatch Requirements

## Functional requirements

### Drive power state monitoring

- The app polls all known drives on a configurable interval (`POLL_INTERVAL`, default 30s).
- A STANDBY → ACTIVE transition is a **wake event**.
- On wake detection, the app retrospectively queries the event log to attribute what caused the spinup.
- Poll interval and attribution window must stay in sync: `ATTRIBUTION_WINDOW >= 2 × POLL_INTERVAL`.

### Sliding event window

The privileged sidecar continuously captures all file write events on all watched paths and holds
them in a fixed-capacity **sliding event window** — a circular structure that evicts the oldest
event whenever the buffer is full, keeping only the most recent N events in memory.

Key properties:

- **Always recording.** Events are captured in real time, not on demand. No events are missed
  between polls.
- **Retrospective lookup.** The write that caused a spinup always predates the detected wake
  (the drive must spin up before smartctl can report ACTIVE). By the time the poller sees the
  transition, the causative event is already in the window.
- **Eviction by count, bounded by time.** Capacity is set so the window retains at least
  `2 × POLL_INTERVAL` seconds of history, ensuring causative events are not evicted before
  wake detection. Example: 30s poll interval → window must retain ≥ 60s of events at typical
  write rates.
- **Filtered on read.** `POST /events/query` filters by path prefix and time range at query
  time; the buffer itself stores events for all paths.

### Watch path auto-discovery

Watch paths are **not user-configurable**. The sidecar derives them automatically:

1. `blkid` maps each block device to its ZFS pool name.
2. `zfs list -H -r -o mountpoint <pool>` returns every dataset mount point in that pool.
3. The sidecar watches all discovered mount points with fanotify.

This guarantees complete coverage — every path through which data on the monitored disks can be
accessed is watched. The discovery runs on startup and refreshes each poll cycle to pick up newly
created or mounted datasets.

ZFS only exposes pool data through dataset mount points (or zvols, which are out of scope). Since
ZFS manages its own block allocation, it does not matter whether a whole disk or a partition was
added to the pool — the watch paths are always determined by `zfs list` output, never by the block
device path directly.

### Wake attribution

On wake detection at time T:

1. Query the event window for events in `[T − window, T + window]`, filtered to mount points of
   the woken drive's pool.
2. Store results as `wake_attributions` rows (one per unique process/container).
3. Attribution is best-effort: if the sidecar is unreachable the wake event is recorded without
   attributions rather than dropped.

### Drive discovery

- Drives are discovered via `blkid` (ZFS pool membership) and optionally a static `DEVICES`
  allowlist.
- Discovery runs at startup and on each poll cycle to handle pool imports/exports.

---

## Architecture

Two containers only.

```
┌─────────────────────────────────────────────────┐
│  sidecar  (privileged)                          │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + /dev access   │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl / blkid / zfs list wrappers         │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/sidecar.sock                  │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  app  (unprivileged)                            │
│                                                 │
│  • Bun / Hono — serves frontend + REST + SSE    │
│  • Poll loop — detects transitions, queries     │
│    sidecar, writes SQLite, fans out SSE         │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

---

## Sidecar API

Single Unix socket. All responses `application/json`.

### `GET /drives`

Returns all discovered drives with current power state and identity. The sidecar runs
`blkid` + `smartctl` internally; the app makes one call per poll tick instead of N.

Response:
```json
[
  {
    "device": "/dev/sda",
    "pool": "tank",
    "model": "HGST HUS726060ALE614",
    "serial": "K1JABCDE",
    "state": "STANDBY"
  }
]
```

`state` values: `ACTIVE`, `IDLE`, `IDLE_A`, `IDLE_B`, `IDLE_C`, `STANDBY`, `STANDBY_Y`, `SLEEP`.
Drives with no pool membership are included if they appear in the `DEVICES` allowlist.

### `POST /events/query`

Query the sliding event window around a wake time. Path prefixes must be mount points of known
pools (returns 403 otherwise).

Request:
```json
{
  "woken_at": 1746000000,
  "window_seconds": 60,
  "paths": ["/mnt/tank"]
}
```

`window_seconds` defaults to `2 × POLL_INTERVAL`; capped at 300.

Response:
```json
[
  {
    "process": "smbd",
    "pid": 1234,
    "container_id": "abc123",
    "path": "/mnt/tank/media/foo.mkv",
    "at": "2026-05-03T12:00:00Z"
  }
]
```

`container_id` is omitted for non-container processes.

### `GET /health`

```json
{
  "ok": true,
  "watch_paths": ["/mnt/tank", "/mnt/tank/media"],
  "event_buffer_size": 1523,
  "event_buffer_capacity": 10000,
  "monitored_devices": ["/dev/sda", "/dev/sdb"]
}
```

---

## Environment variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/sidecar.sock` | sidecar |
| `DEVICES` | — | sidecar — optional comma-separated device allowlist |
| `EVENT_BUFFER_CAPACITY` | `10000` | sidecar — sliding window size |
| `DEBUG_PORT` | — | sidecar — if set, also serve `/health` on TCP |
| `POLL_INTERVAL` | `30s` | app — drive state poll cadence |
| `ATTRIBUTION_WINDOW` | `60s` | app — event query window (must be ≥ 2× POLL_INTERVAL) |
| `DB_PATH` | `/data/spinwatch.db` | app |
| `PORT` | `3000` | app |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | all components |
