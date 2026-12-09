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
- **Eviction by count** — oldest event evicted when full. Capacity must retain ≥ `2 × poll_interval` seconds of history at typical access rates. Events are coalesced at capture time to one per process, dataset and op per wall-clock second, since core records activity as distinct seconds (#646); a streaming read or a million-file walk costs about one event per second.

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

The [Probe OpenAPI spec](../src/probe/openapi.yaml) documents routes, authentication, and response formats.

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
