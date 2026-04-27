# SpinWatch — API & Architecture Design

## Architecture decision

The daemon is a **pure sensor**. It knows nothing about SQLite, nothing about the schema, nothing about the browser. It fires HTTP requests and forgets.

The web server **owns everything else**: the database, the schema, the browser API, and real-time push. It has two distinct API surfaces under one Hono process.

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
2. Daemon detects state change, attributes it
3. Daemon `POST /ingest/wake` → web server
4. Web server writes to SQLite
5. Web server immediately fans out to all SSE subscribers
6. Browser card updates in < 1s

---

## Ingest API — daemon → web server

These endpoints are only reachable inside the Docker Compose network (not exposed on the host port). The daemon authenticates with a shared secret in `Authorization: Bearer <INGEST_SECRET>` (env var, optional but recommended).

---

### `POST /ingest/disks`
Upsert disk inventory. Called on daemon startup and whenever watched devices change.

**Request body:**
```json
{
  "disks": [
    {
      "device": "/dev/sdb",
      "label": "artemis-1",
      "pool": "artemis",
      "model": "ST4000VN008",
      "serial": "WCJ0XXXX"
    }
  ]
}
```

**Response:** `204 No Content`

---

### `POST /ingest/state`
Report a disk power state change. Called whenever the daemon detects a transition (active ↔ standby).

**Request body:**
```json
{
  "device": "/dev/sdb",
  "state": "standby",
  "ts": 1714000000
}
```

- `state`: `"active"` | `"standby"`
- `ts`: Unix timestamp (seconds)

**Response:** `204 No Content`

**Side effect:** Web server writes `disk_states` row, then fans out to all SSE subscribers.

---

### `POST /ingest/wake`
Report a wake attribution event. Called after a standby → active transition, once attribution is resolved. Sent separately from `/ingest/state` because attribution takes a few seconds to resolve from the fatrace buffer.

**Request body:**
```json
{
  "device": "/dev/sdb",
  "woken_at": 1714000000,
  "waker_pid": 4821,
  "waker_process": "plexmediaserver",
  "waker_path": "/mnt/tank/Media/Movies/Inception.mkv",
  "container_id": "a3f9b1c2d4e5",
  "container_name": "plex",
  "attribution_confidence": "high"
}
```

- `waker_*` fields are all optional — omit if attribution failed
- `attribution_confidence`: `"high"` | `"medium"` | `"low"` | `"unknown"`

**Response:** `204 No Content`

---

### `POST /ingest/load-cycle`
Report a load cycle count snapshot, read from SMART at each wake (non-waking SMART query). Used to track drive wear over time.

**Request body:**
```json
{
  "device": "/dev/sdb",
  "count": 12456,
  "ts": 1714000000
}
```

**Response:** `204 No Content`

---

### `GET /ingest/config`
Daemon polls this on each cycle to pick up config changes made in the UI without restarting.

**Response body:**
```json
{
  "poll_interval_seconds": 30,
  "fatrace_enabled": true,
  "retention_days": 90,
  "attribution_window_seconds": 5,
  "watched_devices": ["/dev/sdb", "/dev/sdc", "/dev/sde", "/dev/sdd", "/dev/sdf"]
}
```

---

## Browser API — web server → browser

Standard REST + SSE. All under `/api/`. These are exposed on the host port (default 7070).

---

### Disks

#### `GET /api/disks`
All watched disks with their current state and summary stats.

**Response:**
```json
[
  {
    "id": 1,
    "device": "/dev/sdb",
    "label": "artemis-1",
    "pool": "artemis",
    "model": "ST4000VN008",
    "serial": "WCJ0XXXX",
    "current_state": "standby",
    "last_state_change": 1714000000,
    "wake_count_today": 3,
    "wake_count_7d": 14,
    "load_cycle_count": 12456
  }
]
```

#### `GET /api/disks/:id`
Single disk detail — same shape as above.

#### `GET /api/disks/:id/states`
Paginated state history for one disk.

**Query params:** `from` (unix ts), `to` (unix ts), `limit` (default 200, max 1000)

**Response:**
```json
[
  { "id": 42, "disk_id": 1, "state": "standby", "recorded_at": 1714000000 }
]
```

---

### Wake events

#### `GET /api/events`
All wake events across all disks, most recent first.

**Query params:** `disk_id`, `from`, `to`, `limit` (default 50, max 500)

**Response:**
```json
[
  {
    "id": 7,
    "disk_id": 1,
    "device": "/dev/sdb",
    "label": "artemis-1",
    "pool": "artemis",
    "woken_at": 1714000000,
    "waker_pid": 4821,
    "waker_process": "plexmediaserver",
    "waker_path": "/mnt/tank/Media/Movies/Inception.mkv",
    "container_id": "a3f9b1c2d4e5",
    "container_name": "plex",
    "attribution_confidence": "high"
  }
]
```

#### `GET /api/events/:id`
Single wake event with full attribution detail. Same shape as above.

---

### Stats

#### `GET /api/stats`
Aggregate stats across all drives. Used for the dashboard summary header.

**Response:**
```json
{
  "drives_parked": 4,
  "drives_active": 1,
  "wakes_today": 7,
  "wakes_7d": 31,
  "wakes_30d": 104,
  "top_waker_7d": {
    "container_name": "plex",
    "wake_count": 18
  }
}
```

---

### Config

#### `GET /api/config`
Current config as key-value object.

**Response:**
```json
{
  "poll_interval_seconds": "30",
  "fatrace_enabled": "true",
  "retention_days": "90",
  "attribution_window_seconds": "5"
}
```

#### `PATCH /api/config`
Update one or more config values. Web server writes to SQLite; daemon picks up on next poll of `/ingest/config`.

**Request body:**
```json
{
  "poll_interval_seconds": "60",
  "fatrace_enabled": "false"
}
```

**Response:** `200 { "ok": true }`

---

### Config: watched devices

Watched devices are managed separately from key-value config because they're a list, not scalar values.

#### `GET /api/config/devices`
```json
[
  { "id": 1, "device": "/dev/sdb", "label": "artemis-1", "pool": "artemis", "watched": true }
]
```

#### `PATCH /api/config/devices/:id`
Toggle watched, update label.

**Request body:** `{ "watched": false, "label": "artemis-1" }`

**Response:** `200 { "ok": true }`

---

### Real-time stream

#### `GET /api/stream`
Server-Sent Events stream. The browser opens this once on page load and keeps it open. No polling.

**Event types:**

`state` — emitted immediately when web server receives a `/ingest/state` POST:
```
event: state
data: {"disk_id":1,"device":"/dev/sdb","label":"artemis-1","state":"standby","recorded_at":1714000000}
```

`wake` — emitted immediately when web server receives a `/ingest/wake` POST:
```
event: wake
data: {"disk_id":1,"woken_at":1714000000,"waker_process":"plexmediaserver","container_name":"plex","attribution_confidence":"high"}
```

`ping` — heartbeat every 30s to keep the connection alive through proxies:
```
event: ping
data: {"ts":1714000030}
```

---

## Summary: what each service knows about

| Concern | Daemon (Go) | Web server (Bun/Hono) |
|---|---|---|
| Drive power state polling | ✅ | ❌ |
| fatrace / wake attribution | ✅ | ❌ |
| SMART queries | ✅ | ❌ |
| SQLite schema | ❌ | ✅ |
| Browser API | ❌ | ✅ |
| Real-time push (SSE) | ❌ | ✅ |
| Config storage | ❌ (reads via HTTP) | ✅ (writes to DB) |

The daemon's only external dependency is the web server's `/ingest` base URL (one env var: `INGEST_URL`). The web server's only runtime dependency is a writable SQLite file path.
