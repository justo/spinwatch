# SpinWatch

**HDD spin-down monitoring and wake attribution for TrueNAS Scale.**

SpinWatch monitors the power state of every drive on a TrueNAS Scale system, records each
standby → active transition, and identifies what caused it. Causes are reported as the
responsible process, its command line and user, the file path accessed, and the container
it ran in, plus non-file sources such as ZFS maintenance activity and host daemons.

History is stored locally in SQLite and exposed through a web dashboard and a REST/SSE
API. SpinWatch does not change drive power settings or spin drives down — that remains the
operating system's job. It observes, records, and attributes.

---

## Features

- **Live power state per drive** — reports the drive's current state, including the ACS-4
  EPC sub-states (`IDLE_A`, `IDLE_B`, `IDLE_C`, `STANDBY_Y`, `STANDBY`) on drives that
  expose them, rather than only active/standby.
- **Wake attribution** — records every standby → active transition with the responsible
  process, PID, command line, user, parent process, file path, and Docker image and
  compose project.
- **Non-file wake causes** — attributes wakes that have no userspace file access behind
  them: ZFS scrub, resilver and trim activity, transaction group commits that flushed
  dirty data, and host daemon activity (`smartd`, `middlewared`, `zettarepl`, `zed`,
  `smbd`).
- **Waker knowledge base** — resolves known TrueNAS wakers to a readable name, a
  description of what they do, and whether the wake is avoidable, with citations to
  TrueNAS release source.
- **Pool and drive timelines** — interactive timelines with pan and zoom, synced across
  panels, showing power state, wake markers and per-process sessions on a shared axis.
- **Alerts** — rules for a pool that stopped sleeping, a drive that never sleeps, app data
  keeping a pool awake, a newly seen waker, attribution going blind, a degraded pool, a
  vanished drive, and an unreachable or host-incompatible probe.
- **Drive spec database** — a checked-in drive database annotated with per-family power
  management capability, so drives that ignore APM or cannot report low-power states are
  identified as such.
- **Force sleep** — park a drive on demand from any pool or disk row.
- **Host preflight and diagnostics** — checks host tooling versions at startup and reports
  unmet dependencies explicitly instead of reporting an empty, healthy-looking system.
- **REST + SSE API with authentication** — every value shown in the UI is available over
  HTTP and live via SSE, with optional login, long-lived sessions, and API keys for
  scripts.

All data stays on the machine: SQLite on a volume you control, no telemetry and no
outbound calls.

---

## Architecture

Two containers, one shared Unix socket volume:

```
┌─────────────────────────────────────────────────┐
│  probe  (privileged)                            │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host       │
│  /dev + /mnt                                    │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl power state (CHECK POWER MODE)      │
│  • ZFS scrub/resilver/trim + txg sampling       │
│  • systemd journal lookups (host daemons)       │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/probe.sock                    │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  web  (unprivileged)                            │
│                                                 │
│  • Bun / Hono — serves frontend + REST + SSE    │
│  • Poll loop — detects transitions, queries     │
│    probe, attributes wakes, fans out SSE        │
│  • Attribution pipeline + knowledge base        │
│  • Alert engine                                 │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

| Container | Language | Role |
|---|---|---|
| `probe` | Go | Privileged sensor — fanotify events, drive power states, ZFS and journal lookups |
| `web` | Bun + Hono | Unprivileged — poll loop, attribution, alerts, SQLite, REST/SSE, dashboard |

Drives and watch paths are discovered automatically at probe startup (`blkid` for pool
membership, `zfs mount` for dataset mount points) — there is no device list to maintain.
The probe runs the **host's** `zfs`, `zpool`, `blkid`, `hdparm` and `journalctl` via
`nsenter` rather than bundling its own, so the host needs OpenZFS **2.3.0+** (TrueNAS
Scale 25.10 or newer). See [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md) for the full
API and host-dependency contract.

---

## Quick start (Docker Compose)

Images are published to GHCR, so there is nothing to build — compose pulls them.

```bash
git clone https://github.com/justo/spinwatch
cd spinwatch
cp .env.example .env          # set SPINWATCH_PORT, and AUTH_* if you want a login
docker compose -f infra/docker-compose.yml up -d
open http://your-nas-ip:7070
```

> With `AUTH_USERNAME` / `AUTH_PASSWORD` unset the UI and API run **open** and log a
> warning. Set both before exposing the port beyond your LAN — see [`docs/AUTH.md`](docs/AUTH.md).

## Deploying to TrueNAS Scale

Deploy via **Apps → Custom App**, pasting in
[`infra/docker-compose.yml`](infra/docker-compose.yml). No registry credentials are needed
once the GHCR packages are public — see
[the one-time setup](docs/RELEASING.md#one-time-setup).

**To update:** redeploy the app from the Apps UI. The compose file sets
`pull_policy: always`, so a redeploy pulls the current `latest` rather than reusing the
cached layer.

**To pin or roll back:** set `SPINWATCH_TAG` to an immutable `sha-<short>` tag (one per
commit, visible on the GHCR package page) and redeploy. Unset it to track `latest` again.
Both images move together — `SPINWATCH_TAG` applies to `probe` and `web`.

See [docs/RELEASING.md](docs/RELEASING.md) for how images are tagged, and
`task infra:deploy` for the local build-and-ship path used during development.

---

## Development

| Tool | Version | Purpose |
|---|---|---|
| [Go](https://go.dev/dl/) | 1.26+ | Build and test the probe |
| [Bun](https://bun.sh) | latest | Runtime, package manager and test runner for `ts/` |
| [Docker](https://docs.docker.com/get-docker/) + Compose | v2+ | Build images; run the local stack |
| [Task](https://taskfile.dev/installation/) | v3+ | Optional — wraps the commands below |
| [direnv](https://direnv.net/docs/installation.html) | latest | Optional — auto-loads `.env.local` |

Install JS dependencies once from the workspace root:

```bash
cd ts && bun install
```

```bash
task build          # build probe, hdddb, web and frontend
task test           # run all suites
task lint           # go vet + eslint
task fmt            # format the ts/ workspace with Biome

task web:seed       # seed a demo database with fictional data — no NAS needed
task web:dev        # web server with hot reload (needs DB_PATH)
task front:dev      # Vite dev server, proxies /api → localhost:3000
```

The probe uses Linux-only syscalls (`fanotify`, `CAP_SYS_ADMIN`). On macOS you can build
and test every package, but the probe itself only executes inside Docker.

---

## License

SpinWatch is licensed under the **GNU General Public License, version 3 or later
(GPL-3.0-or-later)** — see [`LICENSE`](LICENSE).

The drive database is seeded from smartmontools' `drivedb.h`, which is GPL-2.0-or-later;
its "or later" grant lets the combined work ship under GPL-3.0. See [`NOTICE`](NOTICE) for
third-party attributions.
