# SpinWatch

**HDD power-state monitoring and wake attribution for TrueNAS SCALE.**

See when your drives sleep, what wakes them, and what keeps them busy.
SpinWatch correlates wakes with file access, processes, apps and system activity.
Monitoring is read-only; optional controls and remedies can change the NAS when
you request them.

## What it does

- **Live power state** for each drive, including EPC idle and standby states where
  available, with model-specific drive profiles. Drives and pool membership are
  discovered from TrueNAS; choose which pools to monitor in Settings.
- **Wake attribution** linking transitions to processes, files, containers, apps,
  scheduled tasks, ZFS maintenance, snapshots, transaction group commits and host
  daemons, with connected-client snapshots for SMB wakes. Some wakes remain
  unexplained. Container names come from TrueNAS Apps; other containers are
  attributed to their processes.
- **Continuous activity tracking** showing what keeps drives awake, with platter
  I/O recorded alongside power state.
- **Sleep inspection and alerts** for drives that never sleep, changes in sleep
  behavior, busy pools, standby settings, apps or system datasets on monitored
  pools, and possible idle-timer resets. Also reports pool and probe health.
- **Cause explanations** describing recognized programs, why they access disks,
  and possible remedies, with source references.
- **Interactive timelines** for pools and drives, plus event history, process
  details, logs and an authenticated REST API with live updates.
- **Change markers** comparing sleep share, wake frequency and causes before and
  after a change. HDD Standby changes are recorded automatically; add your own
  markers for other changes.
- **Database backup and restore** from Settings, with configurable history
  retention. Exports require the admin password and exclude TrueNAS credentials
  and login secrets.

Planned work is tracked in [GitHub issues](https://github.com/justo/spinwatch/issues).

## Sleep remedies

Remedies (currently under **System changes** in the app) address observed sleep
problems, with manual instructions or a managed apply path. Managed changes use
a separate TrueNAS API key with `SYSTEM_CRON_WRITE` and show the commands before typed
confirmation. SpinWatch can remove the jobs it created and reports when a fix
changes or lapses.

The current remedy targets **TrueNAS 25.10**: it installs persistent boot and
hourly jobs to stop temperature polling and reduce SMART health-alert checks to
a weekly window. The tradeoffs are **no SATA disk temperatures in TrueNAS** and
**weekly SMART health alerts**. Review the evidence and tradeoffs before applying.
Hiding System changes in Settings does not remove installed jobs.

Separate **Sleep** controls can put an ATA drive or a pool's drives into standby
after confirmation, without changing their standby timers.

## Supported

- **TrueNAS SCALE 25.04 or 25.10**, with support prepared for 27. See
  [platform support](docs/PLATFORM-SUPPORT.md).
- **Direct-attached SATA HDDs**, including EPC power states where available.
- **One NAS per installation**, with multiple pools and drives.

## Requirements

- **A TrueNAS API key**, preferably for a user with the `READONLY_ADMIN` role.
  First-run setup guides you through creating one.
- **An x86-64-v2 CPU.** Some older processors, including those in the HP
  MicroServer N40L/N54L, lack the required instructions.

## Not supported

- **TrueNAS CORE, other operating systems, or releases older than 25.04.**
- **SSDs, NVMe, USB-attached drives and hardware RAID volumes.**
- **Native SAS drives.** Support is deferred
  ([#355](https://github.com/justo/spinwatch/issues/355)).
- **Distinguishing scheduled from manual runs** for scrub, snapshot, rsync, cron
  and cloud backup jobs.

## Not verified

- **SATA drives behind an HBA in IT/passthrough mode.** Expected to work; unverified
  on physical hardware ([#355](https://github.com/justo/spinwatch/issues/355)).

## Install

1. In TrueNAS, go to **Apps → Discover Apps → ⋮ → Install via YAML**, and paste in
   [`infra/docker-compose.yml`](infra/docker-compose.yml).
2. Open `http://<your-nas>:7070`, create an admin account, and enter your TrueNAS
   API key.

**Update:** redeploy the app to pull the latest release.
**Pin or roll back:** set `SPINWATCH_TAG` to a published `sha-<short>` tag.
See [releases and image tags](docs/RELEASING.md).

Optional environment settings, including the port and password reset, are in
[`.env.example`](.env.example). See [authentication](docs/AUTH.md) for account
and API access.

## Security

- **The probe is privileged; core is not.** The probe needs host process and device
  access, plus read-only access to pool files. Core serves the UI and keeps history
  in SQLite. Neither container mounts the Docker socket.
- **Power polling uses a direct ATA CHECK POWER MODE command.** Identity is cached;
  external commands run through the probe's
  [host-command boundary](src/probe/internal/hostcmd/commands.go).
- **Core connects to the probe over a Unix socket.** The compose file also exposes
  a probe debug port on host loopback only.
- **Monitoring uses a read-only TrueNAS key** and a middleware-method allowlist.
  Managed remedies use a separate stored write key, which can run commands as
  root. It is lent to the probe for confirmed actions and can be deleted in Settings.
- **History stays on the NAS.** There is no telemetry.

See the [probe API and host contract](docs/REQUIREMENTS.md) for architecture and
privilege details.

## Development

The probe is Go; core is a Bun workspace containing the server, React UI, shared
types and drive database. Live monitoring requires Linux and host access.

Install Go 1.26.10+, Bun and [Task](https://taskfile.dev). Docker is needed for
container builds and deployment. From the repository root:

```bash
(cd src/core && bun install --frozen-lockfile)
task build
task test
task server:seed    # fictional data; no NAS needed
```

For local development, run the server and UI in separate terminals:

```bash
(cd src/core/server && DB_PATH=./demo.db bun run --watch src/index.ts)
(cd src/core/ui && bun run dev)
```

Open the Vite URL and sign in with the demo account: `admin` / `spinwatch`.
Per-service commands and formatting rules are in the repository's `CLAUDE.md`
files. Bug reports and drive data are welcome as
[issues](https://github.com/justo/spinwatch/issues).

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [NOTICE](NOTICE).
