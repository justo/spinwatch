# SpinWatch

**HDD spin-down monitoring and wake attribution for TrueNAS Scale.**

Idle drives are supposed to park. On a real NAS they often don't — and the reason is
almost never obvious. A nightly SMART task that forgot `-n standby`, a system dataset
sitting on a spinning pool, an app whose `appdata` lives on HDDs, a laptop quietly
indexing an SMB share: any one of them keeps a pool awake around the clock, and none of
them announce themselves.

SpinWatch watches every drive's power state, catches the moment one spins up, and names
what did it — the process, its command line, the file it touched, and the container it
ran in. It does not spin drives down itself; that's the OS's job. SpinWatch watches,
records, and explains.

---

## Features

- **Live power state per drive** — not just active/standby. Full ACS-4 EPC sub-states
  (`IDLE_A`, `IDLE_B`, `IDLE_C`, `STANDBY_Y`, `STANDBY`) where the drive reports them, so
  you can see a pool settling through its idle timers instead of guessing.
- **Wake attribution** — every standby → active transition is captured with the process,
  PID, command line, user, parent process, file path, and Docker image + compose project
  responsible. The probe records continuously into a sliding window, so the access that
  caused the spin-up is already buffered before the wake is even detected.
- **Causes beyond file I/O** — plenty of wakes have no userspace file event behind them.
  SpinWatch also correlates ZFS scrub/resilver/trim activity, committed transaction groups
  that flushed dirty data, and host daemon activity from the systemd journal (`smartd`,
  `middlewared`, `zettarepl`, `zed`, `smbd`), so a write-flush wake is distinguishable
  from an external-poll wake.
- **Knowledge base** — a raw `comm` string like `psutil-1` or a Samba worker renamed at
  runtime tells you nothing. SpinWatch recognises known TrueNAS wakers and gives them a
  real name, an explanation of what they do, and advice on whether the wake is avoidable.
  Entries are derived from pinned TrueNAS release source, with citations.
- **Pool and drive timelines** — canvas timelines with pan, zoom and pinch, synced across
  panels, layering power state, wake markers and per-process sessions on one axis.
- **Alerts** — rules that catch the failure modes worth knowing about: a pool that stopped
  sleeping, a drive that never sleeps at all, app data keeping a pool awake, a new waker
  appearing, attribution going blind, a degraded pool, a vanished drive, an unreachable or
  host-incompatible probe.
- **Drive spec database** — an owned, checked-in copy of smartmontools' drive database,
  annotated with per-family power management capability, so SpinWatch knows that an Exos
  ignores APM and an older Deskstar can't report low-power states at all.
- **Force sleep** — park a drive on demand from any pool or disk row to test whether it
  stays parked.
- **Host preflight and diagnostics** — the probe version-checks the host tooling it drives
  at startup and, if a core dependency is unmet, boots into diagnostic mode that says so
  plainly instead of silently reporting an empty, healthy-looking NAS.
- **REST + SSE API, with auth** — everything the UI shows is available over HTTP, live via
  SSE. Optional login, long-lived sessions, and API keys minted from the Settings page for
  scripts.

Everything stays on the box: SQLite on a volume you control, no telemetry, no outbound
calls.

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
