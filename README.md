# SpinWatch

**HDD spin-down monitoring and wake attribution for TrueNAS Scale (and any Linux NAS).**

SpinWatch tells you:
- Which drives are currently spinning vs. parked
- How many times each drive has woken up today / this week
- *What* woke each drive — process name, file path, and Docker container if applicable
- Historical park/wake timelines per drive

It does not spin drives down itself. That's the OS's job. SpinWatch just watches, records, and explains.

---

## Architecture

Two containers, one shared Unix socket volume:

```
┌─────────────────────────────────────────────────┐
│  probe  (privileged)                            │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + /dev access    │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl / blkid / zfs list wrappers         │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/probe.sock                    │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  app  (unprivileged)                            │
│                                                 │
│  • Bun / Hono — serves frontend + REST + SSE    │
│  • Poll loop — detects transitions, queries     │
│    probe, writes SQLite, fans out SSE           │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

| Container | Language | Role |
|---|---|---|
| `probe` | Go | Privileged sensor — fanotify events, smartctl drive states, blkid pool discovery |
| `web` | Bun + Hono | Unprivileged — poll loop, SQLite, REST/SSE, frontend dashboard |

---

## Quick start (Docker Compose)

Images are published to GHCR on every merge to `main`, so there is nothing to
build — compose pulls them.

```bash
git clone https://github.com/yourname/spinwatch
cd spinwatch
cp .env.example .env          # edit SPINWATCH_PORT if needed
docker compose -f infra/docker-compose.yml up -d
open http://your-nas-ip:7070
```

## Deploying to TrueNAS Scale

Deploy via **Apps → Custom App**, pasting in
[`infra/docker-compose.yml`](infra/docker-compose.yml). Once the GHCR packages are
public no registry credentials are needed — see
[the one-time setup](docs/RELEASING.md#one-time-setup), which has to be done after
the first publish.

**To update:** open the app in the Apps UI and redeploy. The compose file sets
`pull_policy: always`, so a redeploy pulls the current `latest` rather than reusing
the cached layer.

**To pin or roll back:** set `SPINWATCH_TAG` to an immutable `sha-<short>` tag
(visible on the GHCR package page, one per commit) and redeploy. Unset it to go
back to tracking `latest`.

> Both images move together — `SPINWATCH_TAG` applies to `probe` and `web`.

See [docs/RELEASING.md](docs/RELEASING.md) for how images are tagged, and
`task infra:deploy` for the local build-and-ship path used during development.

---

## Dev requirements

| Tool | Version | Purpose |
|---|---|---|
| [Go](https://go.dev/dl/) | 1.26+ | Build and test the probe |
| [Bun](https://bun.sh) | latest | JS runtime, package manager, test runner for `ts/web` and `ts/frontend` |
| [Docker](https://docs.docker.com/get-docker/) + Compose | v2+ | Build images; run the local dev stack |
| [Task](https://taskfile.dev/installation/) | v3+ | Optional — convenience wrapper around the commands below |
| [direnv](https://direnv.net/docs/installation.html) | latest | Optional — auto-loads `.env.local` secrets when you enter the repo |

> The probe uses Linux-only syscalls (`fanotify`, `CAP_SYS_ADMIN`). It can only run inside a container or on a Linux host. On macOS you can build and test all three packages locally, but the probe will only execute inside Docker.

Install JS dependencies once from the workspace root:

```bash
cd ts && bun install
```

## Development

```bash
# Probe (Go)
cd probe
go build ./cmd
go test ./...

# Web server (Bun + Hono)
cd ts/web
bun test
bun run src/index.ts        # needs DB_PATH env var; set PROBE_SOCKET to enable the poll loop

# Frontend (Vite + React)
cd ts/frontend
bun run vitest run
bun run dev                 # Vite dev server, proxies /api → localhost:3000
```

With Task installed, the above are wrapped as:

```bash
task build   # build all three
task test    # test all three
task dev     # start web + frontend with hot reload
```

---

## Disk layout (example — auto-discovered from blkid + zfs list)

| Device | Pool | Model family |
|---|---|---|
| /dev/sda | pool2 | HGST Deskstar NAS |
| /dev/sdb | pool2 | HGST Deskstar NAS |
| /dev/sdf | pool2 | HGST Deskstar NAS |
| /dev/sdd | tank | Seagate Exos ST16000NM000J |
| /dev/sde | tank | Seagate Exos ST16000NM000J |

Drive discovery is automatic — the probe runs `blkid` + `zfs list` at startup to find all ZFS pool member devices and their mount points.

---

## Data collected

- **Disk state transitions** — every standby ↔ active change, timestamped
- **Wake events** — waker PID, process name, file path, Docker container (if applicable)
- **Config** — watched devices, poll interval, retention period

No data leaves the container. SQLite file lives on a named volume you control.

---

## License

SpinWatch is licensed under the **GNU General Public License, version 3 or later
(GPL-3.0-or-later)** — see [`LICENSE`](LICENSE).

The HDD database is seeded from smartmontools' `drivedb.h`, which is
GPL-2.0-or-later; its "or later" grant lets the combined work ship under
GPL-3.0. See [`NOTICE`](NOTICE) for third-party attributions.
