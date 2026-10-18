# SpinWatch

**HDD spin-down monitoring and wake attribution for TrueNAS Scale.**

SpinWatch monitors the power state of every drive on a TrueNAS Scale system, records each
standby → active transition, and identifies what caused it. Causes are reported as the
responsible process, its command line and user, the file path accessed, and the container
it ran in, plus non-file sources such as ZFS maintenance activity and host daemons.

History is stored locally in SQLite and exposed through a web dashboard and a REST/SSE
API. SpinWatch does not change drive power settings or spin drives down. That remains the
operating system's job. It observes, records, and attributes.

---

## Features

- **Live power state per drive**: reports the drive's current state, including the ACS-4
  EPC sub-states (`IDLE_A`, `IDLE_B`, `IDLE_C`, `STANDBY_Y`, `STANDBY`) on drives that
  expose them, rather than only active/standby.
- **Wake attribution**: records every standby → active transition with the responsible
  process, PID, command line, user, parent process, file path, and Docker image and
  compose project.
- **Non-file wake causes**: attributes wakes that have no userspace file access behind
  them, including ZFS scrub, resilver and trim activity, transaction group commits that
  flushed dirty data, and host daemon activity (`smartd`, `middlewared`, `zettarepl`,
  `zed`, `smbd`).
- **Waker knowledge base**: resolves known TrueNAS wakers to a readable name, a
  description of what they do, and whether the wake is avoidable, with citations to
  TrueNAS release source.
- **Pool and drive timelines**: interactive timelines with pan and zoom, synced across
  panels, showing power state, wake markers and per-process sessions on a shared axis.
- **Drive spec database**: a checked-in drive database annotated with per-family power
  management capability, so drives that ignore APM or cannot report low-power states are
  identified as such.
- **Force sleep**: park a drive on demand from any pool or disk row.
- **REST + SSE API with authentication**: every value shown in the UI is available over
  HTTP and live via SSE, with optional login, long-lived sessions, and API keys for
  scripts.

---

## Architecture

Two containers, one shared Unix socket volume:

```
┌────────────────────────────────────┐        ┌────────────────────────────────────┐
│  probe  (privileged)               │        │  core  (unprivileged)              │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO     │        │  no capabilities, no host mounts   │
│  pid:host  /dev  /mnt (read-only)  │        │                                    │
│                                    │        │  • Poll loop: detects transitions, │
│  • fanotify listener               │        │    queries probe, attributes wakes │
│  • smartctl power state            │◀───────│  • Knowledge base + alert engine   │
│  • ZFS scrub / resilver / trim     │        │  • SQLite: all persistence         │
│  • systemd journal lookups         │        │  • REST + SSE + UI                 │
│  • host binaries via nsenter       │        │                                    │
└────────────────────────────────────┘        └────────────────────────────────────┘
```

The core container reaches the probe over a Unix socket at `/run/spinwatch/probe.sock`,
carried on a volume shared between the two. Nothing else connects them.

| Container | Language | Host access | Role |
|---|---|---|---|
| `probe` | Go | Privileged | fanotify events, drive power states, ZFS and journal lookups |
| `core` | TypeScript | None | poll loop, attribution, alerts, SQLite, REST/SSE, dashboard |

Drives and watch paths are discovered automatically and kept current while the app runs
(TrueNAS's `disk.query` for pool membership, `zfs mount` for dataset mount points), so
there is no device list to maintain and no restart when a pool changes.
The probe runs the **host's** `zfs`, `zpool`, `blkid`, `hdparm` and `journalctl` via
`nsenter` rather than bundling its own, so the host needs OpenZFS **2.3.0+**, checked at
startup. See [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md) for the full API and
host-dependency contract.

### Supported TrueNAS releases

The current stable train and the one before it — today **25.10** and **25.04**, with
**26.0** designed in ahead of its release. SpinWatch detects the capabilities it needs
rather than branching on a release string. See
[`docs/PLATFORM-SUPPORT.md`](docs/PLATFORM-SUPPORT.md).

### CPU

An x86-64-v2 CPU (SSSE3, SSE4.1/4.2, POPCNT): Intel Nehalem or AMD Bulldozer and later,
including Celeron J4105/J4125/N5105. Older chips such as the AMD Turion/Athlon II in the HP
MicroServer N40L/N54L can't run it; the core container exits at startup and says why
([#316](https://github.com/justo/spinwatch/issues/316)).

---

## Security

Reading drive power states and attributing wakes needs real privilege on the host.

**The probe is privileged. The core container is not.** The probe runs with
`CAP_SYS_ADMIN` for fanotify, `CAP_SYS_RAWIO` for SMART and ATA pass-through, and
`pid:host` so a PID from a file event resolves to a real process. It mounts `/dev`, plus
`/mnt` read-only. Containers are named from TrueNAS' own app registry over the read-only
API key, so the Docker socket is not mounted at all. The core container gets none of that: no added capabilities, no host mounts, no
device access.

**One package is allowed to execute anything.** Every external binary is run from
`probe/internal/hostcmd`, and `os/exec` is banned everywhere else in the probe.
`internal/hostcmd/boundary_test.go` parses the module on every test run and fails CI if
any other package imports it, so the complete list of commands the privileged process can
run stays readable in one file: a bundled `smartctl`, plus the host's `hdparm`, `blkid`,
`zfs`, `zpool` and `journalctl` reached through `nsenter`. The single documented exception
is the fanotify syscall wrapper in `events/capture/fanotify_linux.go`.

**Arguments are fixed, not composed.** Each wrapper builds its argument list literally
instead of formatting a shell string, and device and pool names are validated before use.
No shell is involved, so a crafted dataset or device name has nothing to escape into.

**The privileged half is not reachable from the network.** The probe listens on a Unix
socket in the shared volume. Its optional debug port binds to `127.0.0.1` only and
requires an API key. The core container is the only one that listens on your LAN, and it
holds no privileges of its own.

**Nothing leaves the machine.** History lives in SQLite on a volume you control. There is
no telemetry and no outbound calls.

These measures constrain what SpinWatch's own code can do. They are not a sandbox around
the container. The surface is deliberately small, and
[`probe/internal/hostcmd/hostcmd.go`](probe/internal/hostcmd/hostcmd.go) is the file to
read first.

---

## Quick start (Docker Compose)

Images are published to GHCR, so there is nothing to build: compose pulls them.

```bash
git clone https://github.com/justo/spinwatch
cd spinwatch
cp .env.example .env          # set SPINWATCH_PORT, and AUTH_* if you want a login
docker compose -f infra/docker-compose.yml up -d
open http://your-nas-ip:7070
```

> With `AUTH_USERNAME` / `AUTH_PASSWORD` unset the UI and API run **open** and log a
> warning. Set both before exposing the port beyond your LAN. See [`docs/AUTH.md`](docs/AUTH.md).

## Deploying to TrueNAS Scale

Deploy via **Apps → Custom App**, pasting in
[`infra/docker-compose.yml`](infra/docker-compose.yml). No registry credentials are needed
once the GHCR packages are public. See
[the one-time setup](docs/RELEASING.md#one-time-setup).

**To update:** redeploy the app from the Apps UI. The compose file sets
`pull_policy: always`, so a redeploy pulls the current `latest` rather than reusing the
cached layer.

**To pin or roll back:** set `SPINWATCH_TAG` to an immutable `sha-<short>` tag (one per
commit, visible on the GHCR package page) and redeploy. Unset it to track `latest` again.
Both images move together: `SPINWATCH_TAG` applies to `probe` and `core`.

See [docs/RELEASING.md](docs/RELEASING.md) for how images are tagged, and
`task infra:deploy` for the local build-and-ship path used during development.

---

## Development

Each container owns one directory under `src/`, and nothing outside `src/` ships
inside an image:

```
src/
├── probe/          # probe container — Go
└── core/           # core container — bun workspace, all four packages ship in one image
    ├── server/     # poll loop, attribution, knowledge base, alerts, SQLite, REST/SSE
    ├── ui/         # Vite + React SPA, built to static files the server serves
    ├── shared/     # TypeScript types shared by server and ui
    └── hdddb/      # drive spec database, generated at build time
```

| Tool | Version | Purpose |
|---|---|---|
| [Go](https://go.dev/dl/) | 1.26+ | Build and test the probe |
| [Bun](https://bun.sh) | latest | Runtime, package manager and test runner for `src/core/` |
| [Docker](https://docs.docker.com/get-docker/) + Compose | v2+ | Build images; run the local stack |
| [Task](https://taskfile.dev/installation/) | v3+ | Optional: wraps the commands below |
| [direnv](https://direnv.net/docs/installation.html) | latest | Optional: auto-loads `.env.local` |

Install JS dependencies once from the workspace root:

```bash
cd src/core && bun install
```

```bash
task build          # build probe, hdddb, server and ui
task test           # run all suites
task lint           # go vet + eslint
task fmt            # format the src/core workspace with Biome

task server:seed    # seed a demo database with fictional data (no NAS needed)
task server:dev     # server with hot reload (needs DB_PATH)
task ui:dev         # Vite dev server, proxies /api → localhost:3000
```

The probe uses Linux-only syscalls (`fanotify`, `CAP_SYS_ADMIN`). On macOS you can build
and test every package, but the probe itself only executes inside Docker.

---

## Contributing

Placeholder. There is no defined process for either of these yet, and no submission
endpoint, format, or review path has been designed. Both are recorded here as intent:

- **Drive power data for the spec database.** The drive database annotates families with
  their power-management behaviour, and coverage is only as good as the hardware it has
  been checked against. Owners of drives it handles poorly should eventually be able to
  submit measured behaviour so the entry can be corrected.
- **Attribution and process data.** Which processes wake drives varies by system and by
  installed apps. Contributed examples of wakers and the process identity behind them
  would extend the knowledge base past what can be derived from TrueNAS release source.

Both would involve users sending data from their own systems, so scope, consent, and what
gets stripped before submission have to be settled before either is built.

---

## License

SpinWatch is licensed under the **GNU General Public License, version 3 or later
(GPL-3.0-or-later)**. See [`LICENSE`](LICENSE).

The drive database is seeded from smartmontools' `drivedb.h`, which is GPL-2.0-or-later;
its "or later" grant lets the combined work ship under GPL-3.0. See [`NOTICE`](NOTICE) for
third-party attributions.
