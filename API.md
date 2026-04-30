# SpinWatch — API & Architecture Design

## Architecture decision

The daemon is a **pure sensor**. It knows nothing about SQLite, nothing about the schema,
nothing about the browser. It fires HTTP requests and forgets.

The web server **owns everything else**: the database, the schema, the browser API, and
real-time push. It has two distinct API surfaces under one Hono process.

```
[Linux drives + kernel]
        ↓
  [Daemon (Go)]  ──── POST /ingest/* ────►  [Web server (Bun + Hono)]
                 ◄─── GET  /ingest/config ──         │
                                                      │ owns SQLite
                                                      │ writes on ingest
                                                      │ pushes via SSE
                                                      ↓
                                               [Browser dashboard]
                                          (GET /api/*, SSE /api/stream)
```

**Real-time flow (no polling anywhere):**
1. Drive wakes up
2. Daemon detects state change, attributes it via fatrace buffer
3. Daemon `POST /ingest/wake` → web server (attributions array)
4. Web server writes to SQLite (`wake_events` + `wake_attributions`)
5. Web server immediately fans out to all SSE subscribers
6. Browser card updates in < 1s

---

## Wake attribution model

A single wake event can have multiple responsible processes. fatrace captures write events
from any process writing to the pool mount in the ±window around the wake. Each distinct
process gets its own attribution row. The API returns the **primary attribution**
(highest confidence, most writes) inlined on the wake event for display.

### Who wakes drives?

A critical design goal is attributing both containerised apps **and** bare system/kernel
processes. The `container_name` field is `null` for any process not running inside Docker.

| Type | `process_name` | `container_name` | Description |
|------|----------------|------------------|-------------|
| Docker app | `php-fpm` | `nextcloud` | Nextcloud file upload/sync; php-fpm is the process inside the container |
| Docker app | `syncthing` | `syncthing` | Syncthing continuous bidirectional sync |
| Docker app | `python3` | `home-assistant` | Home Assistant writing recorder database |
| Docker app | `vaultwarden` | `vaultwarden` | Vaultwarden writing password vault database |
| System | `smbd` | *(null)* | Samba serving a file to a Windows/Mac client over SMB |
| System | `rsync` | *(null)* | TrueNAS replication task transferring a snapshot |
| System | `nfsd` | *(null)* | NFS server write-back from a client mount |
| System | `smartd` | *(null)* | Scheduled SMART short or long self-test |
| Kernel | `jbd2` | *(null)* | ext4 journal flush (filesystem metadata commits) |
| Kernel | `kworker` | *(null)* | Kernel work queue — ZFS ARC reclaim, page writeback |
| TrueNAS | `zpool` | *(null)* | Weekly scrub task verifying all block checksums |

Containerised processes are identified by matching the fatrace PID against
`/proc/{pid}/cgroup` to resolve the Docker container ID, then resolving the name via
the Docker socket. Non-containerised processes have `container_id = NULL` and
`container_name = NULL`.

Note that the **process name and container name often differ** — `php-fpm` running inside
the `nextcloud` container is a good example. The container name is what users recognise;
the process name is what appears in fatrace output.

---

## Ingest API — daemon → web server

These endpoints are only reachable inside the Docker Compose network (not exposed on the
host port). The daemon authenticates with a shared secret in
`Authorization: Bearer <INGEST_SECRET>` (env var, optional but recommended).

---

### `POST /ingest/disks`
Upsert disk inventory. Called on daemon startup and whenever watched devices change.

**Request body:**
```json
{
  "disks": [
    {
      "device": "/dev/sdb",
      "label": "tank-1",
      "pool": "tank",
      "model": "ST16000NM000J",
      "serial": "WCJ0XXXX"
    }
  ]
}
```

**Response:** `204 No Content`

The server resolves a drive spec (`spec_id`) from the model string, opens or updates a
pool membership for the disk, and handles device-path reassignments (e.g. `/dev/sdb` →
`/dev/sdc` on reboot) transparently via the serial number.

---

### `POST /ingest/state`
Report a disk power state change. Called whenever the daemon detects a transition.

**Request body:**
```json
{
  "device": "/dev/sdb",
  "raw_state": "STANDBY_Z",
  "ts": 1714000000
}
```

- `raw_state`: verbatim from smartctl — `"ACTIVE"`, `"IDLE_A"`, `"IDLE_B"`, `"IDLE_C"`,
  `"STANDBY_Y"`, `"STANDBY_Z"`, `"SLEEP"` (EPC drives); `"ACTIVE"` or `"STANDBY"` (legacy)
- Tier resolution (`spinning` / `low_power` / `sleep`) happens server-side using the drive spec

**Response:** `204 No Content`

**Side effect:** Web server writes a `disk_states` row, then fans out to all SSE subscribers.

---

### `POST /ingest/wake`
Report a wake event with attribution. Called after a sleep → spinning transition, once
fatrace attribution is resolved (a few seconds after the wake).

Each entry in `attributions` is one distinct process observed writing to the pool in the
`±attribution_window_seconds` around the wake.

**Containerised example** — Nextcloud file upload woke the drive:
```json
{
  "device": "/dev/sdb",
  "woken_at": 1714000000,
  "attributions": [
    {
      "process_name": "php-fpm",
      "pid": 4821,
      "container_id": "a3f9b1c2d4e5f6a7",
      "container_name": "nextcloud",
      "pool": "tank",
      "write_count": 12,
      "first_write_at": 1713999997,
      "last_write_at": 1713999999,
      "confidence": "high"
    }
  ]
}
```

**Non-containerised example** — Samba client access woke the drive:
```json
{
  "device": "/dev/sdb",
  "woken_at": 1714000000,
  "attributions": [
    {
      "process_name": "smbd",
      "pid": 7742,
      "pool": "tank",
      "write_count": 1,
      "first_write_at": 1713999999,
      "last_write_at": 1713999999,
      "confidence": "high"
    }
  ]
}
```

**Without attribution** (fatrace disabled or no writes found in window):
```json
{ "device": "/dev/sdb", "woken_at": 1714000000 }
```

**`confidence` values:**
- `high` — last write ≤2s before wake (very likely cause)
- `medium` — last write within attribution window (probable cause)
- `low` — at the edge of the window (possible cause)
- `unknown` — signal present but ambiguous

**Response:** `204 No Content`

---

### `POST /ingest/load-cycle`
Report a load cycle count snapshot, read from SMART at each wake. Used to track head
park/unpark wear against the drive's rated maximum.

**Request body:**
```json
{ "device": "/dev/sdb", "count": 12456, "ts": 1714000000 }
```

**Response:** `204 No Content`

---

### `POST /ingest/ping`
Daemon heartbeat. Written to the `daemon_status` table (separate from `config`).
The browser uses this to display the liveness indicator.

**Request body:** `{ "ts": 1714000000 }` (optional — server uses `now()` if omitted)

**Response:** `204 No Content`

---

### `GET /ingest/config`
Daemon fetches this on startup and polls it periodically to pick up UI config changes
without restarting.

**Response body:**
```json
{
  "poll_interval_seconds": 30,
  "ping_interval_seconds": 5,
  "fatrace_enabled": true,
  "retention_days": 90,
  "attribution_window_seconds": 5,
  "watched_devices": ["/dev/sdb", "/dev/sdc", "/dev/sdd", "/dev/sde"]
}
```

`ping_interval_seconds` and `poll_interval_seconds` are independent. The daemon pings
frequently (default 5s) to keep the liveness indicator current without inflating the
SMART poll frequency (default 30s).

---

## Browser API — web server → browser

Standard REST + SSE. All under `/api/`. Exposed on the host port (default 7070).

---

### Disks

#### `GET /api/disks`
All active disks (those with an open pool membership) with current state and summary stats.

**Response:**
```json
[
  {
    "id": 1,
    "device": "/dev/sdb",
    "label": "tank-1",
    "pool": "tank",
    "model": "ST16000NM000J",
    "serial": "WCJ0XXXX",
    "spec_id": "seagate-exos",
    "current_raw_state": "STANDBY_Z",
    "current_tier": "sleep",
    "last_state_change": 1714000000,
    "wake_count_today": 3,
    "wake_count_7d": 14,
    "load_cycle_count": 12456
  }
]
```

`current_tier` is `"spinning"` | `"low_power"` | `"sleep"`.

#### `GET /api/disks/:id`
Single disk — same shape as above.

#### `GET /api/disks/:id/states`
Paginated power state history.

**Query params:** `from` (unix ts), `to` (unix ts), `limit` (default 200, max 1000)

**Response:**
```json
[
  { "id": 42, "disk_id": 1, "raw_state": "STANDBY_Z", "tier": "sleep", "recorded_at": 1714000000 }
]
```

---

### Wake events

#### `GET /api/events`
Wake events across all disks, most recent first. Returns one row per wake with the
**primary attribution** inlined (highest confidence, most writes). `container_name` is
`null` for non-containerised wakers.

**Query params:** `disk_id`, `from`, `to`, `limit` (default 50, max 500)

**Response:**
```json
[
  {
    "id": 7,
    "disk_id": 1,
    "device": "/dev/sdb",
    "label": "tank-1",
    "pool": "tank",
    "woken_at": 1714000000,
    "waker_process": "php-fpm",
    "waker_pid": 4821,
    "container_id": "a3f9b1c2d4e5f6a7",
    "container_name": "nextcloud",
    "attribution_confidence": "high"
  },
  {
    "id": 6,
    "disk_id": 1,
    "device": "/dev/sdb",
    "label": "tank-1",
    "pool": "tank",
    "woken_at": 1713900000,
    "waker_process": "smbd",
    "waker_pid": 7742,
    "container_id": null,
    "container_name": null,
    "attribution_confidence": "medium"
  }
]
```

#### `GET /api/events/:id`
Single wake event — same shape as above.

---

### Stats

#### `GET /api/stats`
Aggregate stats across all drives.

**Response:**
```json
{
  "drives_spinning": 1,
  "drives_low_power": 0,
  "drives_sleeping": 3,
  "wakes_today": 7,
  "wakes_7d": 31,
  "wakes_30d": 104,
  "top_waker_7d": {
    "container_name": "nextcloud",
    "wake_count": 18
  }
}
```

`top_waker_7d` is the Docker container responsible for the most distinct wake events in
the past 7 days. `null` if no containerised attributions exist in that window.

---

### Config

#### `GET /api/config`
Current config as a key-value object.

**Response:**
```json
{
  "poll_interval_seconds": "30",
  "ping_interval_seconds": "5",
  "fatrace_enabled": "true",
  "retention_days": "90",
  "attribution_window_seconds": "5"
}
```

#### `PATCH /api/config`
Update one or more config values. Daemon picks up changes on next poll of `/ingest/config`.

**Request body:** `{ "poll_interval_seconds": "60" }`

**Response:** `200 { "ok": true }`

---

### Config: devices

#### `GET /api/config/devices`
All known physical disks with their current device path and pool.

```json
[{ "id": 1, "device": "/dev/sdb", "label": "tank-1", "pool": "tank" }]
```

#### `PATCH /api/config/devices/:id`
Update disk label.

**Request body:** `{ "label": "tank-1" }`

**Response:** `200 { "ok": true }`

---

### Real-time stream

#### `GET /api/stream`
Server-Sent Events. The browser opens this once on page load and keeps it open.

`state` — emitted on every `/ingest/state` POST:
```
event: state
data: {"disk_id":1,"device":"/dev/sdb","raw_state":"STANDBY_Z","tier":"sleep","recorded_at":1714000000}
```

`wake` — emitted on every `/ingest/wake` POST:
```
event: wake
data: {"device":"/dev/sdb","woken_at":1714000000,"attributions":[{"process_name":"php-fpm","container_name":"nextcloud","confidence":"high","write_count":12}]}
```

`ping` — keepalive every 30s:
```
event: ping
data: {"ts":1714000030}
```

---

## Summary: what each service owns

| Concern | Daemon (Go) | Web server (Bun/Hono) |
|---|---|---|
| Drive power state polling | ✅ | ❌ |
| fatrace / wake attribution | ✅ | ❌ |
| SMART queries | ✅ | ❌ |
| SQLite schema | ❌ | ✅ |
| Browser API | ❌ | ✅ |
| Real-time push (SSE) | ❌ | ✅ |
| Config storage | ❌ (reads via HTTP) | ✅ (writes to DB) |

The daemon's only external dependency is `INGEST_URL`. The web server's only runtime
dependency is a writable SQLite path (`DB_PATH`).
