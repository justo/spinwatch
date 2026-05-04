# TrueNAS NAS Project — Full Context for Claude Code

This document summarises the entire project history across multiple conversations so you can resume without re-reading chat logs. Read this before touching any code or config.

---

## The machine

- **Host:** `freenas.menking.dev`
- **OS:** TrueNAS Scale 25.10.3
- **CPU:** Older Intel Celeron
- **SSH:** available
- **TrueNAS note:** Read-only root filesystem, minimal default toolset — do not assume standard Debian tools are present. Flag uncertainty upfront.

### Full disk layout (confirmed via smctl 7.5 + /sys/block rotational detection, 2026-04-27)

| Device | Model | Pool | Type | Size |
|---|---|---|---|---|
| `sda` | HGST HDN726040ALE614 | `artemis` | HDD | ~3.64 TiB |
| `sdb` | HGST HDN724040ALE640 | `artemis` | HDD | ~3.64 TiB |
| `sdc` | — | `orpheus` | SSD | ~119 GiB |
| `sdd` | ST18000NT001-3NF101 | `tank` | HDD | ~16.37 TiB |
| `sde` | ST18000NT001-3NF101 | `tank` | HDD | ~16.37 TiB |
| `sdf` | HGST HDN724040ALE640 | `artemis` | HDD | ~3.64 TiB |
| `nvme0n1` | — | `freenas-boot` | NVMe | ~232.89 GiB |

Note: earlier versions of this doc had `sda` as the SSD and `sdc` as an HDD — incorrect. `sdc` is the SSD (skipped by rotational=0). Auto-detection via `/sys/block/*/queue/rotational` is authoritative.

### Pool summary

| Pool | Purpose | Notes |
|---|---|---|
| `freenas-boot` | OS boot | NVMe, always on |
| `orpheus` | Apps (target) | Single SSD — **no redundancy**, must be backed up |
| `artemis` | Bulk storage | 3× HDDs, spin-down target |
| `tank` | Bulk storage + current apps | 2× Seagate Exos enterprise HDDs, spin-down target |

---

## Project goal

Get all 5× spinning HDDs to park/enter standby when idle. Motivations: noise reduction, drive longevity, minor power savings (~$30/year).

Baseline: ~95W average (measured over 5 days = 11.36 kWh). Target: ~75W.

---

## Phase status

### Phase 1 — Move apps from `tank` to `orpheus` ✅ COMPLETE

App data (~36 GiB active) replicated from `tank/apps` to `orpheus/apps` via `zfs send/recv`. Apps reconfigured to use orpheus paths. Scheduled replication `orpheus/apps` → `artemis/apps-backup` set up (daily, 3:15am). orpheus is a single disk with no redundancy — the backup replication is mandatory.

Key dataset notes:
- `tank/apps/nextcloud`, `tank/apps/syncthing`, `tank/apps/home-assistant` — migrated
- `tank/sync2` — was an outside-apps host-path mount into the syncthing container — also migrated
- Legacy dead datasets (`tank/ix-applications`, `tank/ix-applications-cobia-clone`, etc.) confirmed unused remnants of pre-24.10 k3s, safe to destroy

### Phase 2 — Move system dataset to `freenas-boot` ✅ COMPLETE

System dataset moved from tank to `freenas-boot` (NVMe) via System → Advanced Settings → Storage. This eliminates the 5–10 second write interval that was keeping HDDs awake.

### Phase 3 — Identify wake sources ✅ COMPLETE

Idle I/O monitoring confirmed:
- Both `tank` and `artemis` pool diskstats were completely flat at idle
- Nextcloud sync caused expected reads — not a spurious wake
- **Two auto-migrated SMART cron jobs found and disabled** — these were migrated by TrueNAS from the old SMART scheduling UI into System → Advanced Settings → Cron Jobs when upgrading to 25.10. They used `midclt call disk.smart_test` and ran unconditionally (did not check if drives were in standby). One SHORT weekly, one LONG bimonthly. Both disabled.
- `drivetemp` kernel module is loaded — not confirmed as a wake source, inconclusive

TrueNAS 25.10 note: the SMART scheduling UI was removed; tasks were auto-migrated to cron. New SMART tasks should use `smartctl -n standby` to skip tests on sleeping drives.

### Phase 4 — Enable spin-down ⏳ IN PROGRESS

**tank drives (`sdd`, `sde`) — Seagate Exos ST18000NT001:**
- APM is **not supported** (`hdparm -B` returns "not supported")
- TrueNAS APM UI setting has no effect on these drives
- Drives cycle through EPC states (IDLE_A → IDLE_B) naturally at idle
- **DO reach STANDBY** — confirmed via SpinWatch CSV capture. The IDLE_A↔IDLE_B oscillation in earlier captures was just the drive idling before the STANDBY_Z timer fired; the EPC standby timer does eventually trigger.
- `hdparm -y` (STANDBY IMMEDIATE) also works to force immediate standby.

**artemis drives (`sda`, `sdb`, `sdf`) — HGST Deskstar NAS (APM):**
- APM is supported, set to level 1 in TrueNAS UI
- **DO reach STANDBY** — confirmed via SpinWatch CSV capture (`hdparm -y` + natural timer)
- Simultaneous 3-drive wake observed in capture data at ~16:20 UTC — cause unknown, likely a ZFS pool-level access. Phase 2 fatrace attribution will identify it.
- All three wake within seconds of each other (pool-level, not per-drive)

### Phase 5 — Re-enable SMART without waking drives 🔲 NOT STARTED

Use `smartctl -n standby -t short /dev/sdX` in cron — skips the test if drive is already in standby. Schedule during known-active windows (e.g. during a nightly backup job when drives are already spinning).

### Phase 6 — Verification 🔲 NOT STARTED

Track Load_Cycle_Count over time. Target: < 30 spin-ups/day. Reinstall kill-a-watt meter for post-spindown power measurement.

### Phase 7 — SpinWatch monitoring app 🔲 IN DESIGN (separate project)

See below.

---

## Key learnings

- TrueNAS 25.10 has a **read-only root filesystem** and minimal default toolset. Always flag tool availability uncertainty rather than assuming.
- **Seagate Exos enterprise drives do not support APM.** Spin-down requires EPC state management, not APM. Standard TrueNAS HDDStandby UI setting is ineffective.
- **Auto-migrated cron jobs from older TrueNAS versions** can silently prevent spin-down. Check System → Advanced Settings → Cron Jobs after any TrueNAS upgrade.
- `fatrace` requires `--privileged` in Docker or specific kernel capabilities (fanotify).
- TrueNAS Scale 25.10 removed the SMART scheduling UI; it lives in cron now.

---

## HDD Power State Detection — Research Findings

This section documents how drive power state is detected at the OS/ATA level. This took significant research — do not redo it.

### The primary command

```bash
smartctl -j -n standby -i /dev/sdX
```

- `-n standby`: check power mode; **exit with code 2 if drive is in standby or sleep** without issuing any waking command. Safe.
- `-j`: JSON output
- `-i`: identify device info (also makes `power_mode` field appear when smctl >= 7.5 ships)

### How exit codes work

The exit code is a **bitmask** (not a simple integer):
- Bit 1 (`0x02`) = `FAILPOWER` = drive is in a low-power mode (standby or sleep). **This is the primary detection signal.** `exitCode & 2 != 0` → drive is spun down.
- Other bits = real errors (device open failed, SMART error, etc.) — treat as errors.

### The `power_mode` JSON field

Added in **smartmontools 7.5** (committed 2025-03-27, after the 7.4 release). TrueNAS Scale currently ships **7.4**, so this field is absent on current systems. When 7.5 arrives, the JSON will include:

```json
{ "power_mode": { "ata_value": 129, "name": "IDLE_A" } }
```

The field is written to stdout **before** the early exit on standby, so `exit code 2` + JSON with `power_mode.name = "STANDBY"` will both be present simultaneously when the drive is spun down.

### ATA CHECK POWER MODE return bytes (opcode 0xE5)

The drive returns a single byte in the Sector Count register. Smartmontools maps this to the `power_mode.name` string:

| Byte | Name (smctl 7.5) | ACS version | Tier |
|---|---|---|---|
| `0xFF` | `"ACTIVE or IDLE"` | ACS-2+ | spinning |
| `0x82` | `"IDLE_B"` | ACS-4 EPC | spinning |
| `0x81` | `"IDLE_A"` | ACS-4 EPC | spinning |
| `0x80` | `"IDLE"` | ACS-2+ | spinning |
| `0x83` | `"IDLE_C"` | ACS-4 EPC | low_power |
| `0x01` | `"STANDBY_Y"` | ACS-4 EPC | sleep |
| `0x00` | `"STANDBY"` | ACS-2+ | sleep |
| cmd fail | `"SLEEP"` | all | sleep |

`0x81`–`0x83` (EPC sub-states) are **new in ACS-4**. Older ACS-2 drives (like the HGST Deskstars) only return `0xFF`, `0x80`, or `0x00`.

### Drive-specific behaviour

**HGST Deskstar NAS (sdb/sdc/sde) — APM, ACS-2:**
- `hdparm -C` works and returns "active/idle" or "standby"
- Only ever returns three power states: `0xFF` (active), `0x80` (idle), `0x00` (standby)
- `low_power` tier is **not detectable** on these drives
- APM level 1 currently set via TrueNAS UI (confirmed via `hdparm -I` in live capture)

**Seagate Exos ST18000NT001 (sdd/sdf) — EPC only, ACS-4:**
- `hdparm -C` returns `"unknown"` — this is NOT an error. hdparm's switch statement predates ACS-4 and doesn't handle the EPC sub-state bytes (`0x81`–`0x83`). The ioctl succeeds but hdparm doesn't know what to print.
- APM is not supported (`hdparm -B` returns "not supported")
- Will return full EPC sub-states once smctl 7.5 ships on TrueNAS
- Currently only reports "ACTIVE" (exit 0) or "STANDBY" (exit 2) at the smctl level

### What the TrueNAS UI APM display actually shows

TrueNAS UI (Storage → Disks → APM level) shows the **stored database value** of what was set, not a live read from the drive. It calls `hdparm -B <level>` to write the setting and never reads it back. The `hdparm -I` command (in the capture script) is how to confirm the setting actually landed on the drive.

### `hdparm -C` vs `smartctl -n standby`

| | `hdparm -C` | `smartctl -j -n standby -d sat -i` |
|---|---|---|
| HGST drives | "active/idle" / "standby" — useful | exit code — useful |
| Seagate Exos | "unknown" — **useless** | exit code — useful |
| EPC sub-states | Never — switch table too old | Yes, with smctl >= 7.5 |
| Use for SpinWatch? | No — inconsistent across drive types | **Yes — primary method** |

### Running smartctl inside Docker (critical)

Without extra flags, SATA drives appear as plain SCSI inside a Docker container (no `/sys` visibility for type auto-detection). smartctl detects `type: "scsi"` and never issues the ATA CHECK POWER MODE command — `power_mode` is absent and exit code is unreliable.

**Fix: `-d sat` flag + `SYS_RAWIO` capability.**

`-d sat` forces SCSI-ATA Translation passthrough. `SYS_RAWIO` allows the container to send raw ATA commands through the SAT layer. Without it, CHECK POWER MODE returns -1 ("SLEEP") even for active drives.

**Production smartctl command inside daemon container:**
```bash
smartctl -j -n standby -d sat -i /dev/sdX
```

**Docker run flags required:**
```
--cap-add SYS_RAWIO   (or privileged: true)
--device /dev/sdX
```

Confirmed on TrueNAS Scale 25.10 with smctl 7.5 in Docker (full 5-drive validation, 2026-04-27):
- HGST HDN726040ALE614 (`/dev/sda`): `power_mode.name = "ACTIVE or IDLE"`, `ata_value = 255` (0xFF) ✓
- HGST HDN724040ALE640 (`/dev/sdb`): `power_mode.name = "ACTIVE or IDLE"`, `ata_value = 255` (0xFF) ✓
- ST18000NT001-3NF101 (`/dev/sdd`): `power_mode.name = "IDLE_A"`, `ata_value = 129` (0x81) ✓ — live EPC sub-state
- ST18000NT001-3NF101 (`/dev/sde`): `power_mode.name = "IDLE_A"`, `ata_value = 129` (0x81) ✓ — live EPC sub-state
- HGST HDN724040ALE640 (`/dev/sdf`): `power_mode.name = "ACTIVE or IDLE"`, `ata_value = 255` (0xFF) ✓

The Seagate Exos drives sit at IDLE_A at idle — heads on ramp, full RPM, electronics dimmed. This is the first confirmed live EPC sub-state reading. The daemon will track IDLE_A → IDLE_B → IDLE_C → STANDBY_Y progression.

The production `docker-compose.yml` uses `privileged: true` (superset of SYS_RAWIO). The dev compose uses `cap_add: [SYS_RAWIO]`.

### Live capture results (2026-04-27, smctl 7.5 in Docker)

Captured via `spinwatch-capture` Docker image (`CSV_DIR=/tmp/spinwatch-captures`). All drives confirmed to reach STANDBY.

**artemis (HGST, APM) — sda/sdb/sdf:**
- Held `ACTIVE or IDLE` (0xFF) for ~6 minutes
- Entered `STANDBY` cleanly at 16:17:17 UTC (forced via `hdparm -y`)
- Remained in STANDBY for ~3 minutes (6 consecutive 30s polls)
- All three woke simultaneously at ~16:20:22–16:20:26 UTC — pool-level access, cause TBD (Phase 2)

**tank (Seagate Exos, EPC) — sdd/sde:**
- Oscillated between `IDLE_A` (0x81) and `IDLE_B` (0x82) with ~2–3 minute dwell times
- Never reached STANDBY during the short capture window, but DO reach STANDBY — the oscillation is normal EPC behaviour before the STANDBY_Z timer fires
- `hdparm -y` sends STANDBY IMMEDIATE (0xE0) which also works on EPC drives

**Working directory note:** Do not run capture jobs from `/mnt/tank/Justin/` — CSV writes every 30s will touch tank and prevent standby. Use `/tmp/` (tmpfs) for capture output.

### EPC timer configuration (gplog 0x08)

```bash
smartctl -l gplog,0x08 /dev/sdX
```

Shows per-state timer enable flags and timer values (in 100ms units). Does **not** show current power state — only configuration. Useful for tuning EPC timers on Exos drives via `openSeaChest_PowerControl` but not for monitoring.

Note: `-l epc` is NOT a valid smartctl log name. The correct command is `gplog,0x08`.

### The `truenas-spindown-timer` script

The popular community script (`github.com/ngandrass/truenas-spindown-timer`) treats power state as binary (spinning or not). Its smartctl detection path has a bug (`grep -q` produces no output, so the `-z` check always succeeds) — it only works via the hdparm path. It has no concept of EPC sub-states.

### Detection capability

The SpinWatch daemon container ships smctl 7.5 (Alpine edge build). Full EPC sub-state granularity is available now — no wait for TrueNAS to upgrade.

| Capability | Status |
|---|---|
| spinning vs sleep (binary) | ✓ exit code bit 1, all smctl versions |
| power_mode.name (full sub-states) | ✓ smctl 7.5 in daemon container, confirmed on TrueNAS 25.10 |
| IDLE_A / IDLE_B / IDLE_C / STANDBY_Y | ✓ on ACS-4/EPC drives (Seagate Exos) |
| low_power tier (IDLE_C) | ✓ detectable with smctl 7.5 |

TrueNAS system smctl (7.4) has no `power_mode` field — irrelevant since the daemon runs its own container binary.

---

## The SpinWatch sub-project

A separate Docker app (separate repo: `~/repositories/spinwatch`) to monitor HDD park/wake state, attribute wakes to the responsible process or Docker container, and present a real-time dashboard.

### Architecture (finalised)

Two containers, no shared database:

```
[Linux drives + kernel]
        ↓
  [Daemon (Go)]  ──── POST /ingest/* ────►  [Web server (Bun + Hono)]
                 ◄─── GET  /ingest/config ──         │
                                                      │ owns SQLite
                                                      │ fans out via SSE
                                                      ↓
                                               [Browser dashboard]
```

**Daemon (Go):** Pure sensor. Polls disk states via `smartctl -n standby`, runs `fatrace -f W` to buffer write events, correlates fatrace buffer to attribute wakes, POSTs everything to web server's `/ingest` endpoints. No SQLite. No schema knowledge. One env var: `INGEST_URL`.

**Web server (Bun + Hono):** Owns SQLite. Two API surfaces: `/ingest/*` for daemon writes, `/api/*` for browser reads. SSE stream pushes real-time state changes to browser the moment an ingest POST arrives — no polling anywhere in the chain.

### Stack

- **Daemon:** Go 1.23, standard library + `log/slog`. No SQLite, no ORM.
- **Web server:** Bun runtime, Hono framework, `Bun.sqlite` (built-in, no extra deps), TypeScript
- **DB:** SQLite with WAL mode, named Docker volume `spinwatch-db` (web server has write access, daemon has none)
- **Frontend:** Vite + React (chosen). Built into web container at Docker build time — no separate frontend container in production.

### Ingest endpoints (daemon → web server)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/ingest/disks` | Register/update disk inventory on startup |
| `POST` | `/ingest/state` | Report power state change; tier resolved server-side |
| `POST` | `/ingest/wake` | Report wake with attributions array (one per waking process) |
| `POST` | `/ingest/load-cycle` | Report SMART load cycle count snapshot |
| `POST` | `/ingest/ping` | Daemon heartbeat → writes to `daemon_status` table |
| `GET` | `/ingest/config` | Daemon polls for current config (poll_interval_seconds, ping_interval_seconds, etc.) |

### Browser API (web server → browser)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/disks` | Active disks (open pool membership) with state + stats |
| `GET` | `/api/disks/:id` | Single disk detail |
| `GET` | `/api/disks/:id/states` | Paginated state history |
| `GET` | `/api/events` | Wake events with primary attribution inlined; filterable |
| `GET` | `/api/events/:id` | Single wake event |
| `GET` | `/api/stats` | Tier counts, wake counts, top_waker_7d (from wake_attributions) |
| `GET` | `/api/daemon` | Liveness: reads daemon_status, compares against ping_interval_seconds × 3 |
| `GET` | `/api/config` | Current config key-value pairs |
| `PATCH` | `/api/config` | Update config values |
| `GET` | `/api/config/devices` | All known disks with current device path and pool |
| `PATCH` | `/api/config/devices/:id` | Update disk label (no `watched` flag — all disks with open memberships are active) |
| `GET` | `/api/stream` | SSE stream — `state`, `wake`, `ping` events |

Full API spec: `~/repositories/spinwatch/API.md`

### Build phases

| Phase | Focus | Status |
|---|---|---|
| 0 | Scaffold (repo, schema, Compose) | ✅ Complete |
| 1 | Daemon MVP — state polling → ingest/state | ✅ Complete |
| 2 | Daemon — fatrace + wake attribution → ingest/wake | ⏳ Partial (infra built, wiring TODO) |
| 3 | Web server — ingest endpoints + browser API | ✅ Complete |
| 4 | Frontend dashboard | ✅ Complete |
| 5 | Docker packaging (Dockerfiles, Compose, TrueNAS deploy) | ⏳ Partial (files exist, /health missing) |
| 6 | Polish (notifications, SMART overlay, export) | 🔲 Not started |

Full build plan: `~/repositories/spinwatch/PLAN.md`

### Schema design (redesigned — do not rely on older summaries)

The schema was significantly redesigned. Key changes from the original naive design:

**Physical disk identity is separate from pool membership.** `disks` is keyed by serial number. `pool_memberships` tracks which pool each disk belongs to and which `/dev/sdX` path it currently has. All time-series data (`disk_states`, `wake_events`, `load_cycles`) is keyed by `disk_id` — it survives pool changes and device-path reassignments.

**Wake attribution is a separate table.** A single wake can have multiple attributors (several processes writing near the wake time). `wake_events` has one row per wake; `wake_attributions` has one row per process per wake. The API returns the primary attribution (highest confidence, most writes) inlined on each event.

**Daemon liveness is not in `config`.** `daemon_status` is a single-row table (`CHECK(id = 1)`) updated by `/ingest/ping`. The dashboard uses `ping_interval_seconds × 3` as the online threshold.

**`ping_interval_seconds` and `poll_interval_seconds` are separate.** Default 5s ping vs 30s poll. The daemon sends frequent heartbeats without wasting SMART polls.

**`registerDisk()` handles the full lifecycle in one transaction:** serial-based lookup → device-path fallback → INSERT if new → manage membership (no-op, UPDATE device, or close+reopen for pool change).

### Process + container attribution model

fatrace sees process names (the binary name). Container names are resolved separately via `/proc/{pid}/cgroup`. These often differ — e.g. `php-fpm` runs inside the `nextcloud` container. The daemon records both; the API exposes both; the UI prefers `container_name` when non-null. `container_name = NULL` means a bare system or kernel process (`smbd`, `rsync`, `kworker`, etc.).

---

## Chats where work was done (claude.ai)

These are the source conversations. You cannot import them into Claude Code directly — use this document instead as your context.

| Topic | URL |
|---|---|
| NAS power measurement + SpinWatch concept | https://claude.ai/chat/1a890965-e27b-48ea-a1d2-9d5833ab1f82 |
| Phase 1–2: Moving app data to orpheus SSD | https://claude.ai/chat/65612da7-fed4-4207-b684-06168ff6bb8c |
| Phase 3–4: Wake source investigation + spin-down attempt | https://claude.ai/chat/505305f9-cf1b-4524-a6ec-d04dea8533a2 |
| SpinWatch design + stack selection + Phase 0 scaffold | (claude.ai session, not importable) |
| Schema redesign, web server, frontend — Phases 1/3/4 complete | (Claude Code session, see PLAN.md) |
