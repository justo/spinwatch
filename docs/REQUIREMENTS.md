# SpinWatch Requirements

## Architecture

Two containers, one shared Unix socket volume:

```
┌─────────────────────────────────────────────────┐
│  probe  (privileged)                            │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + /dev access   │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl / blkid / zfs list wrappers         │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/probe.sock                    │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  web  (unprivileged)                            │
│                                                 │
│  • Bun / Hono — frontend + REST + SSE           │
│  • In-process poll loop — detects transitions,  │
│    queries probe, writes SQLite, fans out SSE   │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

---

## Functional Requirements

### Drive power state monitoring

- The poll loop queries all known drives on a configurable interval (default 30s).
- A STANDBY → ACTIVE transition is a **wake event**. Attribution is pool-scoped (a file event maps path → dataset → pool, never to a specific drive), so wakes are grouped per pool: drives on the same pool that wake in the same poll tick share one **pool wake event**, whose members — the drives that actually woke, one or many — are recorded in `wake_event_disks`, rather than emitting one near-identical event per drive.
- On wake detection, the loop retrospectively queries the probe's event window to attribute the cause.
- Attribution window must cover at least `2 × poll_interval` seconds of history.

### Sliding event window

The probe continuously captures all file read and write events on watched paths in a fixed-capacity circular buffer:

- **Always recording** — not on demand; no events are missed between polls.
- **Retrospective lookup** — the access that caused a spinup predates the detected wake; it's already in the buffer by the time the poller sees the transition.
- **Eviction by count** — oldest event evicted when full. Capacity must retain ≥ `2 × poll_interval` seconds of history at typical access rates. Consecutive duplicate events (same process, path, and op within 1s) are coalesced at capture time so sequential streaming reads don't flood the buffer.

### Watch path auto-discovery

Watch paths are derived automatically — not user-configurable:
1. `blkid` maps each block device to its ZFS pool name.
2. `zfs list -H -r -o mountpoint <pool>` returns every dataset mount point.
3. The probe watches all discovered mount points with fanotify.

Discovery runs once at probe startup. Pool or dataset changes while the app is running are unsupported — restart the app to pick them up. (`blkid` raw-probes every block device on the system, so it must never run on a poll path: it inflates container block-I/O accounting and can wake or hold awake standby drives.)

### Wake attribution

On wake detection at time T:
1. Query the probe's event window for events in `[T − window, T + window]`, filtered to the woken drive's pool mount points.
2. Store results as `wake_attributions` rows — one per unique process/container.
3. Best-effort: if the probe is unreachable, the wake is recorded without attributions rather than dropped.

### Drive discovery

- Drives are discovered via `blkid` (ZFS pool membership) and optionally a static `DEVICES` allowlist.
- Non-rotational devices are excluded automatically.
- Discovery runs once at startup; the probe exits with an error if it finds no pools and no allowlist is set. Changing pools requires an app restart.

---

## Probe API

Served over Unix socket at `/run/spinwatch/probe.sock`. All responses `application/json`.

If `DEBUG_PORT` is set, the full API is also served over TCP on that port — authenticated with an API key (`Authorization: Bearer <key>` or `X-API-Key: <key>`). `/health` is always exempt from auth.

### `GET /drives`

All discovered drives with current power state and identity.

```json
[
  { "device": "/dev/sda", "pool": "tank", "model": "HGST HUS726060ALE614", "serial": "K1JABCDE", "state": "STANDBY" }
]
```

`state` values: `ACTIVE`, `IDLE`, `IDLE_A`, `IDLE_B`, `IDLE_C`, `STANDBY`, `STANDBY_Y`, `SLEEP`.

### `GET /events/query`

Query the sliding event window around a wake time.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `paths` (comma-separated mount point prefixes)

```json
[
  { "process": "smbd", "pid": 1234, "container_id": "abc123", "path": "/mnt/tank/media/foo.mkv", "op": "read", "at": "2026-05-03T12:00:00Z" }
]
```

`container_id` is omitted for non-container processes. Each event also carries best-effort enrichment fields captured at event time: `command_line`, `parent_pid`, `parent_process`, `user_id`, `cgroup_path`, `runtime`.

### `GET /zfs/activity`

Query ZFS maintenance activity (scrub / resilver / trim) around a wake. These tasks spin drives up with no userspace file event, so they explain wakes `/events/query` cannot.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `pool` (optional; omit for all pools)

```json
[
  { "pool": "tank", "kind": "scrub", "at": "2026-05-03T12:00:00Z" }
]
```

`kind` values: `scrub`, `resilver`, `trim`.

### `GET /zfs/txgs`

Query committed ZFS transaction groups that flushed dirty (pending-write) data around a wake. Distinguishes a write-flush wake from an external-poll wake (the latter explained by `/journal/query`). Only committed txgs with `ndirty > 0` are recorded; samples are stamped with wall-clock time, not the txg's monotonic birth.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `pool` (optional; omit for all pools)

```json
[
  { "pool": "tank", "txg": 3680301, "ndirty": 131072, "nwritten": 262144, "at": "2026-05-03T12:00:00Z" }
]
```

### `GET /journal/query`

Query host-daemon activity from the systemd journal around a wake — `smartd`, `middlewared`, `zettarepl`, `zed`, `smbd`, `zfs`/`zpool` — a wake source with no userspace file op. The probe's own PID is excluded. Queried on demand (not buffered); an unavailable journal degrades to an empty result. The probe reads the host journal by running the host's `journalctl` via `nsenter` into PID 1's mount namespace (the image itself has no systemd).

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300)

```json
[
  { "at": "2026-05-03T12:00:00Z", "unit": "smartd.service", "comm": "smartd", "pid": 811, "message": "Device: /dev/sda, opened" }
]
```

### `POST /sleep`

Force a drive into standby (`hdparm -y`). Device must be managed by this probe.

**Query params:** `device` (e.g. `/dev/sda`, required)

Returns `204` on success, `404` if device not managed, `500` if hdparm fails.

### `GET /health`

Always unauthenticated — safe for liveness probes.

```json
{ "ok": true, "watch_paths": ["/mnt/tank"], "mount_table": {"/mnt/tank": "tank"}, "event_buffer_size": 1523, "event_buffer_capacity": 10000, "monitored_devices": ["/dev/sda"] }
```

---

## Browser API

Base path `/api/`. Exposed on host port (default 7070).

| Method | Path | Description |
|---|---|---|
| GET | `/api/disks` | Active disks with current state + stats |
| GET | `/api/disks/:id` | Single disk |
| GET | `/api/disks/:id/states` | Power state history |
| GET | `/api/events` | Wake events, most recent first, primary attribution inlined |
| GET | `/api/events/:id` | Single wake event |
| GET | `/api/events/:id/attributions` | All attributions for a wake |
| GET | `/api/stats` | Tier counts, wake counts, top waker (7d) |
| GET | `/api/daemon` | Poll-loop liveness (reads `daemon_status`) |
| GET | `/api/config` | Config key-value |
| PATCH | `/api/config` | Update config values |
| GET | `/api/config/devices` | Known disks with device path + pool |
| PATCH | `/api/config/devices/:id` | Update disk label |
| POST | `/api/control/sleep/:diskId` | Force a disk into standby via probe |
| GET | `/api/stream` | SSE — `state` and `wake` events |

---

## Environment Variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | probe |
| `EVENT_BUFFER_CAPACITY` | `10000` | probe |
| `DEVICES` | — | probe — optional comma-separated device allowlist |
| `DEBUG_PORT` | — | probe — serve full API on this TCP port |
| `API_KEY` | — | probe — require this key on TCP port; `/health` exempt |
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | web — Unix socket path; if unset, poll loop is disabled |
| `PROBE_TCP_URL` | — | web — alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | web — `X-API-Key` value for `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | web — overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | probe |
