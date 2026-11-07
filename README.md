# SpinWatch

**HDD power-state monitoring and wake attribution for TrueNAS SCALE.**

See when your drives sleep, what wakes them, and what keeps them busy.
SpinWatch correlates wakes with file access, processes, apps and system activity.
Monitoring is read-only; optional controls and remedies can change the NAS when
you request them.

## What it watches

SpinWatch discovers drives and pool membership from TrueNAS and follows disk
replacements. Choose which pools to monitor in Settings.

- **Drive power state:** active, idle and standby, including EPC states such as
  `IDLE_A/B/C` and `STANDBY_Y` where available. Model-specific drive profiles help
  explain what those states mean.
- **File and app activity:** which process accessed which file, and the TrueNAS
  app or container it belongs to. Containers outside TrueNAS Apps are attributed
  to their processes.
- **ZFS and system activity:** scrubs, resilvers, trim, snapshot creation and
  deletion, transaction group flushes, host daemons and SMART tests. Scheduled
  work is matched to the configured TrueNAS task where possible.
- **SMB connections and disk I/O:** the clients connected when an SMB wake was
  detected, and whether the drive actually read or wrote data. A connected client
  is context, not proof it caused the wake.

## What it reports

Pool and drive timelines put power state, wakes, process activity and scheduled
work on the same axis. Wake attribution ranks nearby activity on the affected
pool; some wakes remain unexplained. Continuous activity tracking also shows
what keeps a pool busy between wakes.

**Sleep inspection** brings together observed sleep, standby settings, apps and
system datasets on the pool, and differences between pool members. It can flag a
drive that stays awake past its standby timer despite no platter I/O — a sign
that something may be resetting its timer.

Recognized causes come with explanations of what the program does, why it touches
disks and possible remedies, with source references. **Change markers** compare
sleep share, wake frequency and causes before and after a change. HDD Standby
changes are recorded automatically; add your own markers for other changes.

## System patches

The **Patches** page addresses observed sleep problems with manual instructions
or a managed apply path. Managed changes use a separate TrueNAS API key with
`SYSTEM_CRON_WRITE` and show the commands before typed confirmation. SpinWatch can
remove the jobs it created and reports when a fix changes or lapses.

The current remedy targets **TrueNAS 25.10**: it installs persistent boot and
hourly jobs to stop temperature polling and reduce SMART health-alert checks to
a weekly window. The tradeoffs are **no SATA disk temperatures in TrueNAS** and
**weekly SMART health alerts**. Review the evidence and tradeoffs before applying.
Hiding Patches in Settings does not remove installed jobs.

Separate **Sleep** controls can put an ATA drive or a pool's drives into standby
after confirmation, without changing their standby timers.

## Planned

- **Sleep advice:** prioritize changes by how much sleep each cause costs
  ([#220](https://github.com/justo/spinwatch/issues/220)).
- **TrueNAS catalog installation**
  ([#44](https://github.com/justo/spinwatch/issues/44)).
- **External notifications** for unexpected wakes and alerts
  ([#38](https://github.com/justo/spinwatch/issues/38)).
- **CSV/JSON event export** ([#39](https://github.com/justo/spinwatch/issues/39)) and
  a **diagnostic report** for troubleshooting
  ([#154](https://github.com/justo/spinwatch/issues/154)).

The [issue tracker](https://github.com/justo/spinwatch/issues) has the full roadmap.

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

## Architecture

Two containers keep privileged host access separate from the web app and history:

```text
┌───────────────────────────────┐   Unix socket    ┌───────────────────────────────┐
│ probe · Go · privileged       │                  │ core · Bun · unprivileged     │
│                               │                  │                               │
│ Drive state and disk I/O      │◀────────────────▶│ Wake attribution              │
│ File access and processes     │                  │ Inspection and timelines      │
│ ZFS and system activity       │                  │ SQLite history                │
│ TrueNAS API and patch actions │                  │ Web UI and patch controls     │
└───────────────────────────────┘                  └───────────────────────────────┘
```

## Security

- **The probe is privileged; core is not.** The probe needs host process and device
  access, plus read-only access to pool files. Core serves the UI and keeps history
  in SQLite. Neither container mounts the Docker socket.
- **Power polling uses a direct ATA CHECK POWER MODE command.** Identity is cached;
  external commands run through the probe's
  [host-command boundary](src/probe/internal/hostcmd/commands.go).
- **The probe debug port is limited to host loopback** in the compose file.
- **Monitoring uses a read-only TrueNAS key** and a middleware-method allowlist.
  Managed remedies use a separate stored write key, which can run commands as
  root. It is lent to the probe for confirmed actions and can be deleted in Settings.
- **History stays on the NAS.** There is no telemetry. Settings provides database
  backup and restore; exports require the admin password and exclude TrueNAS
  credentials and login secrets.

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
