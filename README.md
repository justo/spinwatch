# SpinWatch

**HDD power-state monitoring and wake attribution for TrueNAS SCALE.**

Some users want the drives in their NAS to sleep when they are inactive. SpinWatch tracks
HDD power state changes so you can see whether the drives are sleeping when expected, and
figure out what is keeping them awake if they aren't.

For each drive in your pools, SpinWatch records every wake from standby and tells you what
caused it: the process, file, container and app, or the ZFS, TrueNAS or system activity
behind it. It only observes, and never changes power settings or spins drives down on its own.

## What it does

**Power state**
- Live state per drive, including the EPC idle and standby sub-states (`IDLE_A/B/C`,
  `STANDBY_Y`, `STANDBY`) on drives that report them.
- Drives and pool membership come from TrueNAS (`disk.query`) and stay current as you
  add or replace disks. There's no device list to maintain and nothing to restart.

**Wake attribution**
- Every standby → active transition is recorded and attributed to the responsible
  process (PID, command line, user, parent), the file path it touched, and the TrueNAS
  app or container it ran in. Attribution is scoped to the pool that woke, and causes
  are ranked by how close they were to the wake.
- Wakes with no file access behind them are attributed too:
  - **ZFS maintenance** (scrub, resilver, trim, and the rest), with exact start and
    finish times from the kernel zevent stream.
  - **Snapshots** created or destroyed, including a periodic task's retention prune.
  - **Transaction group commits** that flushed dirty data.
  - **Host daemons** from the systemd journal (`middlewared`, `zettarepl`, `zed`, `smbd`,
    cron), and scheduled SMART tests.
- **Scheduled tasks** are named from TrueNAS's own registry (snapshot, replication,
  cloud sync, rsync, scrub, cron) and marked on the timeline. Where TrueNAS exposes it,
  the job feed also tells a scheduled run apart from one someone started by hand.
- Per wake, it records whether the platter actually did any I/O (from `/proc/diskstats`),
  and which SMB clients were connected.
- Platter I/O is also recorded minute by minute, so a quiet stretch reads as measured
  idle rather than missing data.
- A **knowledge base** turns raw process names into a readable explanation: what the
  program is, why it touches disks, and whether that can be avoided. Its entries cite
  TrueNAS source.
- **Continuous IO attribution** (on by default) also logs what keeps drives *awake*, not
  just what woke them.

**Sleep inspection**
- One page per pool and drive listing every input SpinWatch checks: standby settings,
  where the apps and system datasets live, `atime`, and what woke it.
- Flags a drive that stayed spinning through a long stretch with no platter I/O, which
  means something is resetting its idle timer without moving data.
- Before/after comparison around a change, such as a new HDD Standby setting or a fix
  you applied: sleep share and wakes per day on each side.

**System changes**
- When the evidence calls for one, SpinWatch offers a fix. Today that is the TrueNAS
  25.10 spin-down workaround. You get the exact steps to apply it yourself, or, with a
  separate write key you choose to provide, SpinWatch applies and undoes it for you.
- It keeps checking that an applied fix is still in effect, and alerts if it lapses.
- Can be switched off entirely in Settings.

**Alerts**
- A drive or pool that never sleeps, or that stopped sleeping after a restart.
- A pool member that isn't sleeping when the rest of its pool is.
- A drive whose TrueNAS **HDD Standby** setting is *Always On*.
- An apps (`ix-apps`) or system dataset on a pool you monitor, which means that pool can
  never sleep.
- A pool that's degraded, faulted or offline, or a drive that has vanished.
- A process waking drives that hasn't been seen before.
- SpinWatch's own health: the probe is unreachable or the host is incompatible. A
  banner warns before the TrueNAS API key expires.

**Interface and API**
- Dashboard, Drives, Events, Sleep inspection, System changes, Logs and Settings
  pages, plus per-process detail pages.
- Pool and drive timelines on one shared axis, with pan, zoom and a live "follow" mode.
  They show power state, wake markers, process sessions, maintenance spans, scheduled
  tasks and vdev health.
- A REST API covering everything the UI shows, with live updates over SSE. Login is
  required; scripts can use API keys, read-only unless minted with write access.
- **HTTPS** using a certificate TrueNAS already manages: point SpinWatch at it and it
  serves that certificate, picking up renewals by itself. It can also bind to a
  dedicated IP, so it answers on the standard port 443 alongside the TrueNAS UI. See
  [`docs/HTTPS.md`](docs/HTTPS.md).
- Logs from both containers in one searchable page, with the log level set at runtime.
- Database export, import and reset from Settings. Exports leave out every credential.

## Planned

The issue tracker has the full list. These are the major pieces:

- **Sleep advice** ([#220](https://github.com/justo/spinwatch/issues/220)): a per-pool
  report of why it isn't sleeping and what to change, in order of how much sleep each
  cause costs, with TrueNAS-specific remedies and a check that the fix worked.
- **TrueNAS catalog app** ([#44](https://github.com/justo/spinwatch/issues/44)).
- **Notifications** for unexpected wakes
  ([#38](https://github.com/justo/spinwatch/issues/38)).
- **Export** wake history as CSV or JSON
  ([#39](https://github.com/justo/spinwatch/issues/39)), and a diagnostic bundle for bug
  reports ([#154](https://github.com/justo/spinwatch/issues/154)).

---

## Requirements

- **TrueNAS SCALE 25.10 or 25.04.** 27, due in December 2026, is supported ahead of its
  release, and 25.04 stays supported after it. SpinWatch checks for the capabilities it
  needs rather than matching version strings. See
  [`docs/PLATFORM-SUPPORT.md`](docs/PLATFORM-SUPPORT.md).
- **A TrueNAS API key**, ideally for a user with the `READONLY_ADMIN` role. Drive
  discovery depends on it. The setup page walks you through creating one.
- **A CPU from roughly 2011 or later** (x86-64-v2): any Intel Core i3/i5/i7, AMD from
  2011, and Intel Atom/Celeron from 2013, including the J4105 and N5105. Some budget
  chips sold after that lack it, notably the AMD processors in the HP MicroServer
  N40L/N54L. On those, the app exits at startup and says why.

## Not supported

- **TrueNAS CORE, or any OS other than TrueNAS SCALE.**
- **TrueNAS releases older than 25.04.**
- **SSDs and NVMe drives.** Only spinning drives are monitored.
- **SAS drives and hardware RAID volumes.** SpinWatch can't read their power state yet
  ([#355](https://github.com/justo/spinwatch/issues/355)).
- **USB-attached drives.**
- **More than one NAS per install.**
- **Naming containers started outside TrueNAS Apps.** Their I/O is still attributed to
  the process.
- **Telling scheduled runs from manual ones** for scrub, snapshot, rsync, cron and cloud
  backup jobs. TrueNAS only shows replication and cloud sync jobs to a read-only key.
- **Changing power settings or spinning drives down.** SpinWatch only observes, apart
  from the opt-in fixes under System changes, which run only when you apply them.

## Install

The images are published to GHCR: `ghcr.io/justo/spinwatch/probe` and
`ghcr.io/justo/spinwatch/core`.

1. In TrueNAS, go to **Apps → Discover Apps → ⋮ → Install via YAML**, and paste in
   [`infra/docker-compose.yml`](infra/docker-compose.yml).
2. Open `http://<your-nas>:7070` (or `https://` once HTTPS is on). A fresh install opens
   on a setup page: create the admin account, then paste in the TrueNAS API key.

Optional settings go in the compose environment and are listed in
[`.env.example`](.env.example): the port (`SPINWATCH_PORT`), HTTPS and a dedicated IP
([`docs/HTTPS.md`](docs/HTTPS.md)), first-boot account seeds for headless installs, and
`AUTH_RESET` if you forget the password. See [`docs/AUTH.md`](docs/AUTH.md).

**To update**, redeploy the app. The compose file sets `pull_policy: always`, so a
redeploy pulls `latest`, the newest stable release; set `SPINWATCH_TAG=edge` to follow
every build instead. **To pin or roll back**, set `SPINWATCH_TAG` to a `sha-<short>`
tag; both images move together. Tagging is covered in
[`docs/RELEASING.md`](docs/RELEASING.md).

---

## Security

SpinWatch needs real privilege on the host to read drive power states and see file
access. That privilege is confined to one of its two containers.

- **`probe` is privileged, `core` is not.** The probe uses fanotify (`CAP_SYS_ADMIN`),
  ATA pass-through (`CAP_SYS_RAWIO`), the host PID namespace, `/dev`, and `/mnt`
  read-only. Running host tools through `nsenter` also needs `CAP_SYS_PTRACE` and an
  unconfined AppArmor label. It does not run `privileged`
  ([#148](https://github.com/justo/spinwatch/issues/148)). The `core`
  container has no added capabilities. Its only host mounts are read-only:
  `/etc/hostname`, `/etc/os-release`, and the certificate directory when HTTPS is on.
  It doesn't mount the Docker socket either: apps are named from TrueNAS's app registry.
- **One package runs external commands.** Every binary the probe runs goes through
  [`src/probe/internal/hostcmd`](src/probe/internal/hostcmd/commands.go), and a test
  fails CI if any other package imports `os/exec`. Those binaries are a bundled
  `smartctl`, plus the host's `zpool`, `hdparm`, `journalctl`, `smbstatus` and
  openSeaChest, all reached through `nsenter`. Argument lists are
  built from fixed parts and device names are validated first. No shell is involved.
- **The probe isn't on the network.** `core` reaches it over a Unix socket on a shared
  volume, and the app publishes no probe port. The probe has an optional TCP debug port,
  which it refuses to open without an API key.
- **Read-only access to TrueNAS.** A `READONLY_ADMIN` key can't change anything, and the
  probe allowlists the middleware methods it calls on top of that. The key is never
  logged, and the API never returns it.
- **Write access is opt-in and separate.** Applying a fix from System changes needs a
  second key, with the `SYSTEM_CRON_WRITE` role, that you enter only if you want that.
  It is lent to the probe per action, can be deleted at any time, and the managed path
  is off unless the release is one the fix targets. See [`SECURITY.md`](SECURITY.md).
- **Nothing leaves the NAS.** History is kept in SQLite on a local volume. There is no
  telemetry, and no outbound connection except to TrueNAS's own API.

## Architecture

```
┌──────────────────────────────────────┐        ┌──────────────────────────────────────┐
│ probe  (Go, privileged)              │        │ core  (TypeScript/Bun, unprivileged) │
│                                      │        │                                      │
│ CAP_SYS_ADMIN + CAP_SYS_RAWIO        │        │ no added caps, read-only host files  │
│ pid:host  /dev  /mnt (read-only)     │        │                                      │
│                                      │        │ • Poll loop: detects transitions,    │
│ • fanotify file access               │        │   queries probe, attributes wakes    │
│ • smartctl power state, diskstats    │◀───────│ • Knowledge base + alert engine      │
│ • zpool status + zevent stream       │        │ • SQLite: all persistence            │
│ • systemd journal                    │        │ • REST + SSE + UI on :7070 (HTTPS)   │
│ • TrueNAS API (read-only key)        │        │                                      │
└──────────────────────────────────────┘        └──────────────────────────────────────┘
```

`core` reaches the probe over a Unix socket on a shared volume; nothing else connects them.
[`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md) has the probe API and host contract.

## Development

```
src/
├── probe/        probe container (Go)
└── core/         core container (Bun workspace)
    ├── server/   poll loop, attribution, alerts, SQLite, REST/SSE
    ├── ui/       Vite + React SPA
    ├── shared/   types shared by server and ui
    └── hdddb/    drive spec database
```

You need Go 1.26+, Bun, and Docker. [Task](https://taskfile.dev) is optional.

```bash
cd src/core && bun install --frozen-lockfile
task build          # build everything
task test           # run all suites
task server:seed    # demo database with fictional data, so no NAS is needed
task dev            # server + UI with hot reload
```

The probe uses Linux-only syscalls. It builds and tests anywhere, but runs only inside
Docker on Linux. Formatting, linting and per-service details are in the `CLAUDE.md`
files.

Bug reports and drive or waker data from your own system are welcome as
[issues](https://github.com/justo/spinwatch/issues).

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
