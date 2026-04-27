# SpinWatch — Requirements

_Last updated: 2026-04-25_

This is the living requirements document for SpinWatch. Update it whenever a requirement changes status, is added, or is revised. MVP = the system is runnable, simulated data flows into the DB, and a browser shows a basic table of drive states with tier labels.

---

## Phase Completion Summary

| Phase | Description | Status |
|---|---|---|
| 0 | Monorepo scaffold | ✅ Complete |
| 0.5 | Power state type system (tiers + drive specs) | ✅ Complete |
| 1S | Simulator — fake disk polling for local dev | 🟡 S-9 script written; S-1–S-5 not started |
| 1R | Raw capture tool — real smartctl output from TrueNAS | 🟡 `tools/capture.sh` written; needs execution on TrueNAS |
| 1D | Daemon — real disk polling (production) | 🔲 Not started |
| 2 | Wake attribution (fatrace + Docker) | 🔲 Not started |
| 3 | Web server ingest + browser API | ✅ Skeleton + tests complete |
| 4 | Frontend dashboard | 🔲 Skeleton only |
| 5 | Docker packaging + TrueNAS deploy | 🔲 Skeleton only |
| 6 | Polish (notifications, export) | 🔲 Not started |

---

## I — Infrastructure & Dev Environment

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| I-1 | `bun run web/src/index.ts` starts without errors | **YES** | 🔲 | Web server skeleton exists but not yet run end-to-end |
| I-2 | `docker-compose.dev.yml` brings up web + frontend cleanly | **YES** | 🔲 | Compose file exists; needs smoke-test |
| I-3 | CI: Go build + bun typecheck + vitest run on push | no | 🔲 | Stub in PLAN.md, never wired |

---

## S — Simulator

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| S-1 | `SPINWATCH_SIMULATE=true` env var activates simulation mode in daemon | **YES** | 🔲 | Core of local dev workflow |
| S-2 | Default generative mode: 3 fake drives, no config file required | **YES** | 🔲 | `SPINWATCH_SIMULATE=true` alone must be usable |
| S-3 | Drives cycle through realistic EPC states: ACTIVE → IDLE_B → IDLE_C → STANDBY_Z | **YES** | 🔲 | Must exercise all three tiers |
| S-4 | Configurable via env vars: `SIMULATE_DEVICES`, `SIMULATE_STANDBY_AFTER`, `SIMULATE_WAKE_EVERY` | **YES** | 🔲 | Minimum config surface |
| S-5 | `SPINWATCH_REPLAY_SPEED` multiplier (e.g. `10.0` = 10× faster) | **YES** | 🔲 | Without this, testing long idle cycles takes too long |
| S-6 | Scripted scenario files (YAML, hand-written events with exact timings) | no | 🔲 | Generative mode covers MVP |
| S-7 | Generative mode with per-drive behavior config in scenario file | no | 🔲 | |
| S-8 | `SPINWATCH_SIMULATE_LOOP=true` restarts scenario when finished | no | 🔲 | |
| S-9 | **Raw capture tool** — captures real smartctl/hdparm output from a live TrueNAS instance for replay and parser validation | **YES** | 🟡 Script written (`tools/capture.sh`); needs real run on TrueNAS | See expanded spec below |
| S-10 | Fake wake events with simulated process attribution in simulator | no | 🔲 | Wake attribution is Phase 2 |

### S-9 Expanded: Raw Capture Tool

**Why MVP:** We must validate that our smartctl JSON parsing, EPC state string normalization, and tier mappings are correct against real hardware before building further. Without this, the drive spec system and poller are unverified guesswork.

**Design:** A standalone bash script (`tools/capture.sh`) that runs on TrueNAS with no installation required — copy and run. A compiled Go binary (`cmd/capture`) is a stretch goal for richer output.

**What it captures per drive, per poll:**

| Data | Command | Purpose |
|---|---|---|
| Full SMART + power mode (JSON) | `smartctl -j -a /dev/sdX` | Primary: validate `power_mode` JSON field format and value strings |
| Safe power check (JSON, no spinup) | `smartctl -j -n standby /dev/sdX` | Validate our production polling command behavior |
| Power state via hdparm | `hdparm -C /dev/sdX` | Cross-reference: compare hdparm output vs smartctl |
| APM + EPC capability flags | `hdparm -I /dev/sdX` | Confirm which features the drive supports |
| EPC timer configuration | `smartctl -j -l epc /dev/sdX` | Capture current IDLE_A/B/C/STANDBY_Z timer values |

**Output format:** NDJSON (one JSON object per line), one record per drive per poll interval. Each record includes:
- `ts` — Unix timestamp
- `device` — e.g. `/dev/sdb`
- `poll_type` — `"safe"` (no-spinup) or `"full"`
- `smartctl_exit_code` — integer
- `smartctl_json` — raw smartctl JSON output (the whole thing)
- `hdparm_C_output` — raw text from `hdparm -C`
- `hdparm_I_excerpt` — lines containing "power", "APM", "EPC"

**Operation:**
```bash
# On TrueNAS — run for 10 minutes, poll every 30s
bash capture.sh --devices /dev/sdb,/dev/sdc,/dev/sdd,/dev/sde,/dev/sdf \
                --interval 30 \
                --duration 600 \
                --output capture-$(date +%Y%m%d-%H%M%S).ndjson
```

**What we learn from the output:**
1. Exact string values in the `power_mode` JSON field for these specific drive families
2. Whether `smartctl -j -n standby` outputs JSON on exit code 2 (standby) or only on exit code 0
3. Whether EPC state strings differ between smartmontools versions on TrueNAS
4. APM vs EPC support confirmed per drive model
5. Any drive-specific quirks not covered by the spec files

**Deliverable:** At least one captured session stored in `tools/captures/` committed to the repo (real drive data, so no PII — serial numbers may be redacted). Used to write regression tests for the smartctl parser.

---

## D — Daemon (Real Polling, Production)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| D-1 | Config polling loop: `GET /ingest/config` on startup + every N seconds | no | 🔲 | Only needed when not in simulate mode |
| D-2 | Disk inventory POST: `smartctl -j -i` → model/serial → `POST /ingest/disks` | no | 🔲 | |
| D-3 | Per-drive poller goroutines, interval from config | no | 🔲 | |
| D-4 | `DefaultSmartctl` parses `smartctl -j -n standby` JSON for full EPC state | no | 🔲 | Coded; not field-tested — S-9 validates this |
| D-5 | Graceful shutdown: cancel all poller goroutines on SIGTERM | no | 🔲 | Scaffolded in main.go |
| D-6 | Load cycle count read from SMART on each wake, POST `/ingest/load-cycle` | no | 🔲 | Phase 2+ |

---

## W — Wake Attribution (Phase 2)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| W-1 | fatrace subprocess runner + line parser | no | 🔲 | Parser coded + tested; runner scaffold exists |
| W-2 | Circular buffer queried on standby→active transition | no | 🔲 | Buffer coded + tested |
| W-3 | Docker container attribution via `/proc/{pid}/cgroup` | no | 🔲 | cgroup parser coded + tested |
| W-4 | Attribution confidence levels (high/medium/low/unknown) | no | 🔲 | |
| W-5 | POST `/ingest/wake` with full attribution record | no | 🔲 | |
| W-6 | Graceful fallback: skip attribution if fatrace unavailable | no | 🔲 | |

---

## WS — Web Server (Phase 3)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| WS-1 | `POST /ingest/disks` — upsert disk inventory with spec matching | **YES** | ✅ Done | Tested |
| WS-2 | `POST /ingest/state` — store raw_state + resolved tier, emit SSE | **YES** | ✅ Done | Tested |
| WS-3 | `POST /ingest/wake` — store wake event | no | ✅ Done | Coded; not needed until Phase 2 |
| WS-4 | `POST /ingest/load-cycle` — store load cycle snapshot | no | ✅ Done | Coded |
| WS-5 | `GET /ingest/config` — return config + watched devices to daemon | **YES** | ✅ Done | Tested |
| WS-6 | `GET /api/disks` — all disks with current_raw_state + current_tier | **YES** | ✅ Done | Tested |
| WS-7 | `GET /api/disks/:id` | no | ✅ Done | Coded |
| WS-8 | `GET /api/disks/:id/states` — paginated state history | no | ✅ Done | Coded |
| WS-9 | `GET /api/events` — wake event list | no | ✅ Done | Coded |
| WS-10 | `GET /api/events/:id` | no | ✅ Done | Coded |
| WS-11 | `GET /api/stats` — aggregate counts by tier (spinning/low_power/sleeping) | no | ✅ Done | Coded |
| WS-12 | `GET /api/config` + `PATCH /api/config` | no | ✅ Done | Coded + tested |
| WS-13 | `GET /api/config/devices` + `PATCH /api/config/devices/:id` | no | ✅ Done | Coded + tested |
| WS-14 | `GET /api/stream` — SSE fan-out to browser clients | no | ✅ Done | Coded; live updates are post-MVP |
| WS-15 | Serve built Vite frontend as static files from `public/` | **YES** | 🔲 | Skeleton returns 404; needs static file middleware |
| WS-16 | `GET /healthz` | **YES** | ✅ Done | |
| WS-17 | Auth middleware for ingest endpoints (`INGEST_SECRET`) | no | ✅ Done | Coded; not needed for local dev |

---

## SP — Drive Spec System (Phase 0.5)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| SP-1 | `Tier` type: `spinning \| low_power \| sleep` | **YES** | ✅ Done | |
| SP-2 | Specs for Seagate Exos, IronWolf, WD Red Pro, WD Gold, Generic | **YES** | ✅ Done | Regex model matching |
| SP-3 | Model regex matching → `spec_id` stored on disk record | **YES** | ✅ Done | |
| SP-4 | Tier resolution on `POST /ingest/state` | **YES** | ✅ Done | Tested for IDLE_B, IDLE_C, STANDBY_Z |
| SP-5 | APM numeric level (`APM:128`) parsed to tier | **YES** | ✅ Done | |
| SP-6 | Spec warnings surfaced in UI (Exos IDLE_A↔IDLE_B oscillation risk) | no | 🔲 | |
| SP-7 | Spec files validated against real drive output (from S-9 capture) | **YES** | 🔲 | Cannot confirm specs are correct without real data |

---

## F — Frontend (Phase 4)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| F-1 | Basic table: one row per disk — device, label, pool, raw state, tier, wake count | **YES** | 🔲 | MVP UX per user definition |
| F-2 | Tier shown as text label ("Spinning" / "Low Power" / "Asleep") | **YES** | 🔲 | Logic in DriveCard; needs table layout |
| F-3 | Raw state shown alongside tier (e.g. "Asleep — STANDBY_Z") | **YES** | 🔲 | Logic in DriveCard; needs table layout |
| F-4 | Page polls `/api/disks` every ~5s (no SSE for MVP) | **YES** | 🔲 | Simpler than SSE for initial validation |
| F-5 | Drive card grid with live SSE updates | no | 🔲 | Post-MVP |
| F-6 | Drive detail page — state timeline chart, full history | no | 🔲 | |
| F-7 | Event log page — filterable wake event table | no | 🔲 | |
| F-8 | Config page — form to edit watched devices, intervals | no | 🔲 | |
| F-9 | Dark mode styling | no | 🔲 | |
| F-10 | Tier-based color coding (green/amber/blue) | no | 🔲 | Can add after basic table works |

---

## DO — Docker & Deployment (Phase 5)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| DO-1 | `daemon/Dockerfile` builds cleanly | no | 🔲 | Skeleton exists |
| DO-2 | `web/Dockerfile` multi-stage (Vite build → Bun server) builds cleanly | no | 🔲 | Skeleton exists |
| DO-3 | `docker-compose.yml` (production) `up -d` works end-to-end | no | 🔲 | |
| DO-4 | `docker-compose.dev.yml` local dev brings up all three services | **YES** | 🔲 | Needed for simulator workflow |
| DO-5 | `.env.example` documented | **YES** | ✅ Done | |
| DO-6 | Health checks in both Dockerfiles | no | 🔲 | |
| DO-7 | TrueNAS Custom App deployment documentation | no | 🔲 | |
| DO-8 | TrueNAS app catalog submission | no | 🔲 | |

---

## P — Polish (Phase 6)

| ID | Requirement | MVP | Status | Notes |
|---|---|---|---|---|
| P-1 | Webhook notifications (ntfy.sh / Pushover) on unexpected wake | no | 🔲 | |
| P-2 | Expected active time windows ("quiet hours" alerting) | no | 🔲 | |
| P-3 | SMART Load_Cycle_Count trend overlay on drive detail | no | 🔲 | |
| P-4 | CSV/JSON export of wake events | no | 🔲 | |
| P-5 | SMART test scheduling without waking drives (`smartctl -n standby -t short`) | no | 🔲 | TrueNAS NAS project Phase 5 |

---

## MVP Critical Path

The minimum work to reach the stated MVP (runnable, simulated data → DB → basic browser table):

| Step | Items | Effort |
|---|---|---|
| 1 | Write `tools/capture.sh` to collect real drive data from TrueNAS | S-9 |
| 2 | Validate drive spec tier mappings against captured data | SP-7 |
| 3 | Implement simulator (generative mode, default drives, replay speed) | S-1 through S-5 |
| 4 | Verify web server starts and serves frontend static files | I-1, WS-15 |
| 5 | Replace DriveCard sketch with a simple polling table | F-1 through F-4 |
| 6 | Verify dev compose wires simulator → web → frontend cleanly | I-2, DO-4 |

Everything else is post-MVP.

---

## NAS Context (from CONTEXT.md)

The target deployment is `freenas.menking.dev` running TrueNAS Scale 25.10.3. Drives that SpinWatch will monitor:

| Device | Pool | Type | Model family |
|---|---|---|---|
| `/dev/sdb` | artemis | HDD | Unknown — needs S-9 capture |
| `/dev/sdc` | artemis | HDD | Unknown — needs S-9 capture |
| `/dev/sde` | artemis | HDD | Unknown — needs S-9 capture |
| `/dev/sdd` | tank | HDD | Seagate Exos ST18000NT001 |
| `/dev/sdf` | tank | HDD | Seagate Exos ST18000NT001 |

The artemis drives' exact models are unconfirmed — S-9 will capture this. The tank Exos drives are confirmed not to support APM; EPC only.

Phase 4 (spin-down enablement) on the NAS is blocked pending EPC timer tuning on the Exos drives. SpinWatch is being built in parallel.
