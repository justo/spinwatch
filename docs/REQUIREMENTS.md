# SpinWatch Requirements

## Architecture

Two containers, one shared Unix socket volume:

```
┌─────────────────────────────────────────────────┐
│  probe  (privileged)                            │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + /dev access   │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl / zfs / disk.query discovery        │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/probe.sock                    │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  core  (unprivileged)                           │
│                                                 │
│  • Bun / Hono — UI + REST + SSE                 │
│  • In-process poll loop — detects transitions,  │
│    queries probe, writes SQLite, fans out SSE   │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

### Delivery

SpinWatch is built to ship as a **TrueNAS community catalog app**. The Custom App install stays supported for development and local deploys, but it is the secondary path: a change that would prevent catalog submission is not viable, and an alternative has to be found. Catalog apps render through `truenas/apps`' template library, which validates mounts, capabilities, devices, PID mode and network mode. `/mnt` and `/` cannot be mounted at all — only paths beneath them — which is why watch paths are per-pool rather than one `/mnt` bind mount (#249).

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
1. middlewared's `disk.query` (with `extra.pools`) maps each disk to its ZFS pool name.
2. The host's mount table (`/proc/1/mountinfo`, the table `zfs mount` lists) gives every mounted dataset; those on a discovered pool are kept. Of two datasets mounted at one path only the one on top counts, and snapshot automounts are skipped.
3. The probe watches all discovered mount points with fanotify.

Pool membership is re-read on an interval (60 s, `UNVALIDATED(#284)`), so a disk that joins or leaves a pool while the app runs is picked up without a restart. `disk.query`'s pool extra walks every pool's topology, so its result is cached for the interval rather than read per poll tick. A failed refresh — middlewared restarts on every system update — keeps the last good layout and marks it `stale` on `/info`; it never empties discovery. (`blkid`, the previous source, raw-probes every block device and so could only run once at startup; #241 removed it, with no fallback.)

Dataset mounts are re-derived on demand instead: the probe watches the ZFS lines of the host's `/proc/1/mountinfo` and re-reads them when they change, so a dataset mounted or unmounted while the app runs moves its fanotify mark without a restart. Detection is usually immediate (the kernel reports the change) and guaranteed within 30 s; a mount of any other filesystem — a container overlay, an NFS client — is ignored entirely. The cost of a late mark is bounded: accesses to a dataset in the gap go unattributed, so a wake in that window is recorded without attributions, which is already the fallback everywhere else.

### Wake attribution

On wake detection at time T:
1. Query the probe's event window for events in `[T − window, T + window]`, filtered to the woken drive's pool mount points.
2. Store results as `wake_attributions` rows — one per unique process/container.
3. Best-effort: if the probe is unreachable, the wake is recorded without attributions rather than dropped.

### Drive discovery

- Drives are discovered via middlewared's `disk.query` (ZFS pool membership). Discovery therefore needs the TrueNAS API key (`PUT /platform/credential`).
- Non-rotational devices are excluded automatically.
- A pool can be switched off on the Settings page (#143). Core stores it in `disabled_pools` and names it on every poll as `GET /drives?exclude_pools=<a,b>`, so the probe sends its drives nothing; core also drops them from the answer, for a probe that predates the parameter. A switched-off pool is out of `monitoredPools()` (so every pool-scoped alert), `/api/disks`, `drive_vanished` and the continuous sampler. Its members get an `UNMONITORED` state row at the moment it is switched off, so the gap draws as NO DATA rather than the last real state stretched across it. SSD-only pools are listed but can never be switched on.
- The probe listens immediately and never waits on discovery. Until middlewared first answers, functional endpoints return `503 discovery pending` (and `/info` reports `discovery.pending`) rather than an empty result core would read as every drive vanishing.
- If there are still no pool members 90 s after startup, a failing `monitored_devices` check puts the probe in diagnostic mode. It is withdrawn when members appear, so a late key or a newly imported pool needs no restart.

---

## Probe API

The [Probe OpenAPI spec](../src/probe/openapi.yaml) documents routes, authentication, and response formats. The probe serves the API over a Unix socket at `/run/spinwatch/probe.sock`.

If `DEBUG_PORT` and `API_KEY` are both set, the full API is also served over TCP on that port — authenticated with that key (`Authorization: Bearer <key>` or `X-API-Key: <key>`). `/health` is always exempt from auth. With `DEBUG_PORT` set and no `API_KEY` the port is not opened, and the probe logs why (#480).

### `GET /drives`

All discovered drives with current power state and identity.

```json
[
  { "device": "/dev/sda", "pool": "tank", "model": "WDC WD40EFRX-68N32N0", "serial": "WD-ABC123", "state": "STANDBY", "transport": "ata",
    "ata_status": { "error": 0, "count": 0, "lba": 0, "device": 0, "status": 80 } }
]
```

An ATA drive is sent **one command per request**: CHECK POWER MODE, as an SG_IO
ATA PASS-THROUGH(16) with CK_COND (#407). The `smartctl --info` the probe used to
run per tick sends IDENTIFY DEVICE, which restarts some drives' idle timers so they
never reach standby. Identity (`model`, `serial`) comes from a cache. `smartctl --info` runs in the
background, and only on a request where the drive reads `ACTIVE or IDLE`: the first
one, the first after `disk.query` reports a different serial for the device (a
swap under the same `sdX`), and at most daily after that. A drive not yet seen at
0xff has no identity, and a read's result appears on the next request.

`state` is the CHECK POWER MODE count byte decoded by the ACS table with smartctl
7.5's names, so stored states match what smartctl reported: `ACTIVE or IDLE`
(0xff, which core stores as `ACTIVE`), `IDLE` (0x80), `IDLE_A`/`IDLE_B`/`IDLE_C`
(0x81–0x83), `STANDBY` (0x00), `STANDBY_Y` (0x01), `ACTIVE_NV_DOWN`/`ACTIVE_NV_UP`
(0x40/0x41). Any other byte is `UNKNOWN 0x<hex>`, which names no power level.
`UNREADABLE` means present but undetermined: the command failed, returned no
registers, or did not answer within 3s. `UNSUPPORTED` is described below. `ata_status` holds the
reply's raw registers, uninterpreted, and is absent when there was no reply.

`transport` is `ata`, `scsi`, `nvme` or `unknown`, read from sysfs without sending
the drive any command (#356): `ata` when `/sys/block/<dev>/device/vendor` is `ATA`
or `vpd_pg89` exists, `nvme` for NVMe, `scsi` for any other vendor, `unknown` when
sysfs has no entry or no vendor. A `scsi` drive (SAS, a RAID logical disk) reports
`UNSUPPORTED` and is sent nothing — no smartctl, no openSeaChest, no hdparm — until
real SAS support can be validated (#355); every other transport is read as before.
`POST /sleep` answers 409 for anything but `ata`. A `scsi` drive's `model` and `serial`
come from middleware's `disk.query`, since smartctl is never run against it; ATA
drives keep smartctl's identity only.

`epc` is the drive's real Extended Power Conditions configuration, read via
openSeaChest (#238) and present once a read has succeeded or the probe has given
up reading it:

```json
{ "epc": { "status": "ok", "read_at": 1700000000, "supported": true,
           "idle_a":    { "enabled": true,  "ms": 100 },
           "idle_c":    { "enabled": false, "ms": 0 },
           "standby_z": { "enabled": true,  "ms": 1800000 } } }
```

Each state is present only if the drive reports it — no drive reports all five —
and `enabled` is openSeaChest's `*` marker, so a reported-but-off timer
(`enabled: false`) is a different answer from an absent one. `supported` is
false for a drive that answers "EPC Settings not supported" (openSeaChest exits
4 there), which is a finding rather than a failed read, and is never asked again.
`read_at` is when the timers were read, in Unix seconds.

Each timer is omitted when the drive does not report it, and the whole object
is omitted while the timers are unknown — the drive has not read `0xff` on a
poll yet, or its output could not be read unambiguously. Unknown is always reported as absence; a timer is never guessed
at, since a guessed value would reach an operator as a fact. Note that a timer
read back here is **reported configuration, not a sleep verdict** — see
`docs/CONTEXT.md`, *Reading a timer back tells you very little*. The read runs
in the background off the request path. How stale a reading may get before it is
re-read is the **caller's** to set — `GET /drives?epc_max_age=<seconds>`, clamped
to 5 minutes–30 days, defaulting to 6 hours — because `disk.update` rewrites
these timers while the probe is running and how often that happens is a property
of the system, not of the probe. The web service holds the user's setting (the
`epc_recheck_hours` config key, on the Settings page) and sends it every poll, so
a change takes effect on the next tick with nothing to push and no restart.

The read never holds a drive awake (#416). It goes only to a drive that read `0xff`
(`ACTIVE or IDLE`) on that poll, never in EPC idle (`IDLE_A`–`IDLE_C`), standby, or
an unreadable or unknown state, since openSeaChest lifts a drive out of those. Two
reads of a drive are never closer than **twice its standby timer** (the longer of
`hdd_standby` and the drive's enabled Standby Z), whatever `epc_max_age` asks. A
failed read is retried no sooner than that, nor sooner than an hour; with no timer
known, after a full `epc_max_age`. Three failures in a row **give up until the probe
restarts**: `status` becomes `retired`, and the last timers keep being served with
their `read_at` until they are older than `epc_max_age`, then `epc` is just
`{ "status": "retired" }`. A failure that cannot clear (no SCSI generic handle,
unreadable output) is never retried and leaves `epc` absent.

### `GET /events/query`

Query the sliding event window around a wake time.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `paths` (repeat for each mount point prefix; omit to return no events)

```json
[
  { "process": "smbd", "pid": 1234, "container_id": "abc123", "path": "/mnt/tank/shared/foo.dat", "op": "read", "at": "2026-05-03T12:00:00Z" }
]
```

`op` is `read`, `write` or `list`. A `list` event is a directory listing: a process's first on a mount is reported at once, later ones in one event per 10s whose `dirs` counts them, so a scan costs a handful of events and still names who started it. `container_id` is omitted for non-container processes. Each event also carries best-effort enrichment fields captured at event time: `command_line`, `parent_pid`, `parent_process`, `user_id`, `cgroup_path`, `runtime`.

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

Query committed ZFS transaction groups that wrote to disk around a wake. Distinguishes a flush wake from an external-poll wake (the latter explained by `/journal/query`). Only committed txgs with `nwritten > 0` are recorded, and `ndirty` is 0 for one that carried only a sync task's metadata (a snapshot, a property set, a scrub's progress); samples are stamped with wall-clock time, not the txg's monotonic birth.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `pool` (optional; omit for all pools)

```json
[
  { "pool": "tank", "txg": 3680301, "ndirty": 131072, "nwritten": 262144, "at": "2026-05-03T12:00:00Z" }
]
```

### `GET /zfs/snapshots`

Query snapshot creations and destructions around a wake (#338), read by the zevent follower from `history_event` (`history_internal_name` `snapshot` / `destroy` with an `@` in `history_dsname`). A recursive snapshot or a retention prune posts one event per dataset, so the probe collapses a run on one pool into a batch: same operation, each event within 10s of the run. `dataset` is the deepest dataset holding every snapshot in it; `names` are the distinct snapshot names, capped at 8, while `count` counts them all. Batches overlapping the window are returned, newest first.

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300) · `pool` (optional; omit for all pools)

```json
[
  { "pool": "tank", "op": "create", "dataset": "tank/media", "names": ["auto-2026-05-03_12-00"], "count": 3,
    "start": "2026-05-03T12:00:00Z", "end": "2026-05-03T12:00:00Z" }
]
```

`op` values: `create`, `destroy`.

### `GET /zfs/atime`

`atime` and `relatime` for every mounted dataset on a monitored pool, with where each value comes from (#77). Read with the host's `zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime <pools…>` and cached for ten minutes. `*_source` is `local`, `default`, `inherited`, `received`, `temporary` or `none`; an inherited value names its dataset in `*_inherited_from`. `404` when the probe has no collector, `503` before the first successful read — never an empty list in either case.

```json
{ "datasets": [
  { "dataset": "tank/media", "atime": "on", "atime_source": "inherited", "atime_inherited_from": "tank",
    "relatime": "off", "relatime_source": "local" }
] }
```

### `GET /journal/query`

Query host-daemon activity from the systemd journal around a wake — `middlewared`, `cron`, `zettarepl`, `zed`, `smbd`, `zfs`/`zpool` — a wake source with no userspace file op. The probe's own PID is excluded. Queried on demand (not buffered); an unavailable journal degrades to an empty result. The probe reads the host journal by running the host's `journalctl` via `nsenter` into PID 1's mount namespace (the image itself has no systemd).

**Query params:** `woken_at` (unix timestamp, required) · `window_seconds` (default 30, capped at 300)

```json
[
  { "at": "2026-05-03T12:00:00Z", "unit": "cron.service", "comm": "cron", "pid": 8534, "message": "(root) CMD (PATH=\"/bin:/sbin:/usr/bin:/usr/sbin:/usr/local/bin:/usr/local/sbin:/root/bin\" midclt call cronjob.run 2 true > /dev/null 2> /dev/null)" }
]
```

### `POST /sleep`

Force a drive into standby (`hdparm -y`). Device must be managed by this probe.

**Query params:** `device` (e.g. `/dev/sda`, required)

Returns `204` on success, `404` if device not managed, `500` if hdparm fails.

### `GET /health`

Liveness only: a bare `200` with an **empty body**. Always unauthenticated — safe for liveness probes, and the only route exempt from the API key.

It answers `200` even when the probe cannot do its job. An orchestrator that restarted on a failing liveness check here would kill the one process able to explain the fault.

Because it is the one route reachable without credentials (over TCP when the debug port is open), what it discloses is exactly "the process is up". Everything the endpoint used to return moved behind auth: watch paths, mount table, monitored devices and the preflight verdict to `/info`, and the buffer counters to `/metrics`.

### `GET /info`

Authenticated. The bootstrap/capability handshake — what the core service needs to start attributing.

```json
{ "watch_paths": ["/mnt/tank"], "mount_table": {"/mnt/tank": "tank"}, "monitored_devices": ["/dev/sda"], "placement": [{ "kind": "system_dataset", "pool": "tank", "dataset": "tank/.system", "path": "/var/db/system" }], "power_poll": "check_power_mode", "log_level": "info", "log_level_boot": "info", "platform": { "state": "connected", "key_configured": true, "auth_mechanism": "plain", "capabilities": ["app.query", "disk.query"] }, "discovery": { "last_refresh": "2026-01-01T00:00:00Z", "stale": false, "pending": false }, "compat": { "ok": true, "warn": false } }
```

`placement` lists data on a monitored pool that is written continuously by construction, and so guarantees the pool will not stay asleep: `docker_root` (the Docker daemon's data-root), `system_dataset` and `app_data`. All three come out of the mount table, identified by the **mountpoint** the host has them mounted at — `/mnt/.ix-apps/docker`, `/var/db/system` and `/mnt/.ix-apps`, the paths TrueNAS middleware pins the live datasets to — never by dataset name. A pool can carry an `ix-apps` or `.system` left behind by a migration, a replication target or an imported foreign pool; those sit at the inherited default path and are deliberately not reported, since they are not keeping the pool awake. The whole set is cached for ten minutes, since what it describes changes about as often as the NAS is reconfigured. Consumers must treat an unrecognised `kind` as a finding they have no specific copy for, not as an error, and a missing `path` as a finding with no mountpoint to show — `kind`, `pool` and `dataset` are the fields a consumer may rely on. The array is always present — an **absent** `placement` key means a probe that predates the collector and cannot report, which is not the same as an empty array meaning it looked and found nothing.

`power_poll` names the one command each poll tick sends a drive: `check_power_mode` since #414. It is absent on a probe that still read power state with `smartctl --info`, whose IDENTIFY restarted some models' idle timers (#407), and core dates the first answer carrying it so the Sleep inspection can say which history predates the light poll (#409).

`log_level` is the level the probe is logging at now (`debug`, `info`, `warn` or `error`), and `log_level_boot` the one its `LOG_LEVEL` gave it at startup. Core compares `log_level` with the level stored in Settings — or, with none stored, with `log_level_boot` — and re-sends `POST /loglevel` when they differ. That is how a probe restart that came back on its `LOG_LEVEL` gets corrected, and how clearing the setting returns the probe to its own default.
`platform` is the TrueNAS middleware transport's verdict. `state` is `disabled` (no credential — the pre-setup state, not an error), `connecting`, `connected`, `unreachable` or `unauthenticated`; the last two are never collapsed, because one is a transient reconnect and the other sends the operator to setup. `capabilities` lists the methods this NAS was observed to support, and is what a caller branches on — never a release string. `auth_mechanism` is what the API-key login negotiated — `plain` across the current support window, since SCRAM arrives in 27. It is reported so the connection is diagnosable; the choice is a compatibility one, since `middlewared` sits on the same host as the probe. The connection URI and the last error stay on `/diagnostics`. The whole block is **absent** on a probe with no transport, which is not the same as one reporting `disabled`. The key is never here, or anywhere else a read can reach.

`discovery` is the pool-membership source's state. `pending` is true while functional endpoints answer `503 discovery pending` — membership has never been read; core treats that as "up, not recording" and raises no drive or probe alerts. `stale` is true when the last refresh failed and the last good layout is still being served, with the reason in `error`. `last_refresh` is absent until the first success. The whole block is absent on probes predating live discovery.

`compat` is the startup preflight verdict, and deliberately carries only booleans — host binary names, versions and command stderr live on `/diagnostics`, and the verdict is all a caller needs to decide whether to fetch that detail. `warn` marks a report that passes but is degraded, which is what tells a caller a passing verdict is still worth fetching in full. The whole block is absent on probes predating the preflight check — treat that as "no verdict", not as a failure.

Served in diagnostic mode. The core poll loop stamps `probe_last_contact` from this route, so a `503` here would report the probe as unreachable exactly when it is trying to explain itself.

### `GET /metrics`

Authenticated. Event-buffer counters as JSON.

```json
{ "event_buffer_size": 1523, "event_buffer_capacity": 10000, "dropped_events": 0, "queue_overflows": 0 }
```

`dropped_events` is the lifetime count of events evicted by buffer overflow — it rises only when capture outpaces draining. `queue_overflows` counts fanotify queue overflows: each lost an unknown number of events before they reached the buffer, so a wake window that spans one is incomplete. `/events/drain` carries the same counter as `overflows`.

### `GET /diagnostics`

Authenticated. The full startup preflight report, plus the platform transport's full state.

```json
{ "ok": false, "checks": [
  { "name": "zpool", "required": "present", "found": "", "status": "fail", "detail": "the host does not provide zpool — pool health and scrub/resilver/trim state come from `zpool status`. Install it on the host (the probe image deliberately does not bundle it)" },
  { "name": "journalctl", "required": "present", "found": "", "status": "warn", "detail": "the host does not provide journalctl — host-daemon wake attribution reads the journal. Install it on the host" }
], "platform": {
  "state": "unauthenticated", "uri": "wss://host.docker.internal/api/current", "username": "spinwatch",
  "key_configured": true, "tls_skip_verify": true, "auth_mechanism": "plain",
  "last_error": "platform credential rejected: Invalid API key", "reconnect_attempts": 4,
  "capabilities": { "disk.query": "available", "zfs.resource.query": "unavailable", "audit.query": "unknown" }
} }
```

`status` is `ok`, `warn` or `fail`. `ok: false` means at least one check failed and the probe is in **diagnostic mode**.

`platform` adds what `/info` withholds: the connection URI, the credential's username, and `last_error`. A capability is `available`, `unavailable`, or `unknown` — nothing was observed, which is not the same as observing absence. The API key is never returned here; a support bundle carrying this report carries no credential.

### `PUT /platform/credential`

Authenticated. Installs the TrueNAS API key so a key entered in setup applies without restarting the probe.

```json
{ "host": "host.docker.internal", "username": "spinwatch", "api_key": "…", "tls_skip_verify": true, "auth_mechanism": "auto" }
```

`204` on success. `400` names the missing or malformed JSON field and never echoes the request. `503` means this probe has no platform transport at all. On the TCP listener it needs the API key like every other route. The Unix socket is unaffected — 0600 file permissions are its control.

The key must be scoped to `READONLY_ADMIN`. Only `host`, `username` and `api_key` are required; `tls_skip_verify` defaults to true (TrueNAS ships a self-signed certificate) and `auth_mechanism` to `auto`. An entirely empty body clears the credential; a partly filled one is rejected. The route is **write-only** — there is no `GET`, and no read anywhere returns the key — and it is served in diagnostic mode, since an unconfigured platform is itself a reason the probe has nothing to report.

### Diagnostic mode

When a core dependency fails preflight the probe boots without running discovery or starting its sensors (or, for `monitored_devices`, stops serving once discovery finds no pool members), and every functional endpoint (`/drives`, `/pools`, `/events/*`, `/zfs/*`, `/journal/query`, `/sleep`) returns `503`:

```json
{ "error": "unmet dependencies", "detail": "the probe is running in diagnostic mode; see GET /diagnostics", "failed_checks": ["zfs"] }
```

`/health`, `/info`, `/metrics`, `/diagnostics`, `/loglevel`, `GET /diskstats/query` and `PUT /platform/credential` keep serving — they are exactly what an operator needs when the probe is broken. The alternative to a 503 is worse than useless: with the sensors stopped, every one of those endpoints would return a well-formed *empty* result that no caller can distinguish from a NAS whose drives are all asleep and behaving.

## Probe compatibility

### Supported TrueNAS releases

SpinWatch supports the **current TrueNAS stable train and the one before it** — today 25.10 (target) and 25.04, with 27 designed in ahead of its release.

Support is never established by reading a release string. Capability is detected — a method is called and "method not found" handled as absence, or the capability set read once at connect — and what is detected is surfaced on `/info` and `/diagnostics`. The version floors below are the exception: they cover host binaries whose absence is *silent* rather than loud.

`docs/PLATFORM-SUPPORT.md` is the policy in full.

### Minimum supported host versions

Since the probe runs the **host's** `zpool`, `hdparm`, `journalctl` and `openSeaChest_PowerControl` rather than bundling its own, the host's install is part of the probe's contract. Checked once at startup.

| Dependency | Source | Minimum | Unmet | Why |
|---|---|---|---|---|
| `zpool` | host | present | fail | Pool health and scrub/resilver/trim state come from `zpool status` |
| `journalctl` | host | present | warn | Loses host-daemon wake attribution only |
| `hdparm` | host | present | warn | Loses manual force-sleep only |
| `openSeaChest_PowerControl` | host | present | warn | Loses real EPC power-timer readings only (#238) — stock Debian package, not a TrueNAS fork, so it could disappear |
| `fanotify` | host kernel | supported | fail | No fanotify means no wake events at all |

There is no version floor. OpenZFS ≥ 2.3.0 was required while dataset discovery ran `zfs mount -j`, which below it returns nothing instead of failing; discovery reads the mount table directly since #234, so no tool left has a silent-when-old failure. The version a tool reports is still shown, as `found`.

**What is deliberately not checked.** Preflight covers what the *host* supplies and we do not control. The container's capabilities (`CAP_SYS_ADMIN`, `CAP_SYS_RAWIO`) and its `/dev` + `/mnt` bind mounts are ours — `infra/docker-compose.yml` sets them — so verifying them at runtime would only re-read our own deploy manifest, and an operator who edits it has opted out. Nor is this a blind spot: without `CAP_SYS_ADMIN`, `nsenter` cannot enter PID 1's mount namespace and every host tool above fails with a message naming `pid: host` — the fault is diagnosed through the thing that actually breaks. The bundled `smartctl` is likewise ours, pinned in the Dockerfile, so it is not version-checked either.

---

## Browser API

Base path `/api/`. Exposed on host port (default 7070).

| Method | Path | Description |
|---|---|---|
| GET | `/api/disks` | Active disks with current state + stats |
| GET | `/api/disks/:id` | Single disk |
| GET | `/api/timeline/states` | Power state history as tiles (`disks`, `from`, `to`, `tile`; #462) |
| GET | `/api/events` | Wake events, newest first (`woken_at DESC, id DESC`, so wakes in one second keep a stable order), primary attribution inlined. The body is a bare JSON array. Filters: `disk_id`, `pool` (exact match), `from`, `to`; `limit` 1–500, default 50. Pages by keyset: send `before` as the previous response's `X-Next-Cursor` header (`<woken_at>:<id>`); the header is absent on the last page. Any malformed `before` is 400: empty, not `digits:digits`, or a number past 2^53 (#630) |
| GET | `/api/events/:id` | Single wake event |
| GET | `/api/events/:id/attributions` | All attributions for a wake |
| GET | `/api/events/:id/smb` | SMB clients Samba held when the wake was detected — point-in-time enrichment, `sampled: false` when no sample was taken (#239) |
| GET | `/api/stats` | Tier counts, wake counts, top waker (7d) |
| GET | `/api/daemon` | Poll-loop liveness (reads `daemon_status`) |
| GET | `/api/compat` | Probe host-compatibility verdict + full check list (`ok: null` = no verdict yet) |
| GET | `/api/config` | Config key-value |
| PATCH | `/api/config` | Update config values |
| GET | `/api/config/devices` | Known disks with device path + pool |
| PATCH | `/api/config/devices/:id` | Update disk label |
| POST | `/api/control/sleep/:diskId` | Force a disk into standby via probe |
| GET | `/api/stream` | SSE — `state` and `wake` events |
| GET | `/api/platform` | TrueNAS credential shape + the probe's platform verdict. Never carries the API key (#242) |
| PUT | `/api/platform/credential` | Store the TrueNAS API key and install it on the probe. Write-only; `delivered: false` means stored but not yet taken by the probe, which the poll loop retries |
| DELETE | `/api/platform/credential` | Forget the stored credential, and clear it on the probe with an all-empty `PUT` |
| GET | `/api/logs` | Core and probe log lines merged newest-first, each tagged `source`. `source` (`core`, `probe`, `all`), `level` and `search` filter over the whole rotated history; `cursor` takes the previous page's `next_cursor`. `before` (exclusive Unix ms) is still accepted |
| GET | `/api/logs/download` | Raw log files. One `source` is its files verbatim; both are merged oldest-first with `"source"` added to each line |
| GET | `/api/probe/logs` | `/api/logs?source=probe`, kept for older callers; `/api/probe/logs/download` likewise |
| GET | `/api/log-levels` | Per service (`core`, `probe`): the level saved in Settings (`stored`, null when the container's `LOG_LEVEL` applies) the level it runs at now (`current`), the one its `LOG_LEVEL` gave it (`boot`), and `applied`: whether `current` is the stored level, or `boot` when none is stored. `current` and `boot` are null for a probe whose `/info` cannot be read |
| PUT | `/api/log-levels/:service` | `{ "level": "debug" }`. Stores it and applies it: core at once, the probe by `POST /loglevel`. `delivered: false` means stored but not yet taken by the probe, which the poll loop retries |
| DELETE | `/api/log-levels/:service` | Forget the stored level and return the service to its container's `LOG_LEVEL` (the probe's from its `/info` `log_level_boot`). Same `delivered` meaning as PUT |

---

## Environment Variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | probe |
| `EVENT_BUFFER_CAPACITY` | `10000` | probe |
| `DEBUG_PORT` | — | probe — serve full API on this TCP port; ignored without `API_KEY` |
| `API_KEY` | — | probe — the key the TCP port requires; `/health` exempt |
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | core — Unix socket path; if unset, poll loop is disabled |
| `PROBE_TCP_URL` | — | core — alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | core — `X-API-Key` value for `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | core — overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | core |
| `PORT` | `3000` | core |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | probe, core — boot default; a level saved in Settings overrides it (#400) |
| `LOG_DIR` | — | probe, core — where `probe.log` and `core.log` are written; core reads both for the Logs page |
