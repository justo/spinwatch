# SpinWatch

**A TrueNAS SCALE app that tracks hard drive power state and helps you identify what wakes your drives.**

SpinWatch runs on your NAS and shows when each drive spins down, what woke it, and
what keeps it awake. Its web UI brings drive activity, processes, apps, and ZFS and
TrueNAS jobs together on one timeline.

SpinWatch checks drive power state without waking the drives.

[Install on TrueNAS before catalog availability](#deploying-to-truenas-scale)

![A pool's 24-hour timeline: its power state, the processes and maintenance doing I/O, and a tooltip naming the Nextcloud app whose apache2 woke the pool](docs/images/timeline.png)

## What you get

- **A timeline per pool and drive.** Active, idle and standby, each wake, the processes
  doing I/O, scrubs and scheduled tasks, all on one axis. Drives that report EPC states
  (`IDLE_A/B/C`, `STANDBY_Y`) show those too.
- **Power estimates per drive.** The Power page estimates how much energy each drive
  used and how much standby saved across the selected time range. It uses drive model
  data where available and shows the basis for each estimate.
- **Wake causes and ongoing I/O.** When the evidence is available, SpinWatch identifies
  the process, file or app involved, or a background task such as a scrub, snapshot,
  SMART test or replication job. It shows whether data moved, which SMB clients
  were connected, and which processes kept doing I/O between wakes.
- **Explanations.** Known causes come with what the program is, why it touches disks,
  and what you can do about it.
- **Sleep inspection.** One page per pool listing everything that decides whether it can
  sleep: HDD Standby settings, apps or the system dataset living on the pool, `atime`, a
  member out of step with the rest of its pool, and a drive that stays spinning with no
  I/O because something keeps resetting its idle timer.
- **Before and after.** Mark a change, such as a new HDD Standby setting, and compare
  sleep time and wakes per day on each side of it.
- **Alerts** for a drive or pool that never sleeps or has stopped sleeping, a drive set to
  *Always On*, a process waking drives for the first time, and a degraded pool or
  missing drive.
- **A fix for TrueNAS 25.10**, where temperature polling and SMART alert checks keep
  drives from spinning down. SpinWatch gives you the steps, or applies and removes the
  workaround for you if you give it a second, write-capable API key. The cost is no SATA
  drive temperatures in TrueNAS, and SMART health alerts checked weekly.
- **Sleep now.** Put a drive or a whole pool into standby from the UI.

Drive discovery follows disk replacements in TrueNAS. SpinWatch also has a REST API
with API keys, a combined log view, and database backup and restore. It can serve HTTPS
using a certificate TrueNAS already manages. [HTTPS setup](docs/HTTPS.md)

![One drive's last 24 hours: power state, estimated draw with the energy standby saved shaded, disk activity, the processes doing I/O, and each wake's cause](docs/images/power.png)

![The wake events list: each wake with the drives it woke, the program and TrueNAS app or scheduled task behind it, and how confident the attribution is](docs/images/events.png)

## Requirements

- **TrueNAS SCALE 25.04, 25.10 or 27.** See the [platform support policy](docs/PLATFORM-SUPPORT.md).
- **SATA hard drives on the motherboard's own ports.** SATA drives behind an HBA in IT
  mode should work but are untested.
- **A TrueNAS API key**, ideally for a user with the `READONLY_ADMIN` role. The setup
  page walks you through creating one.
- **An x86-64 CPU with x86-64-v2 support.** Some older CPUs lack it, including the AMD
  processors in the HP MicroServer N40L/N54L.

**Not supported:** TrueNAS CORE, releases older than 25.04, SAS drives
([#355](https://github.com/justo/spinwatch/issues/355)), USB drives, hardware RAID
volumes, and more than one NAS per install. SSDs and NVMe drives are ignored.

## Deploying to TrueNAS SCALE

Install SpinWatch as a **Custom App** using Docker Compose while catalog support
is in development. [Follow the catalog issue](https://github.com/justo/spinwatch/issues/44).

1. Open **Apps** in TrueNAS and choose an Apps pool if prompted.
2. **If the container packages are private**, sign in under **Apps → Configuration →
   Sign-in to a Docker registry**. Add `https://ghcr.io` as **Other Registry**.
   Use a GitHub account with access to both the `core` and `probe` packages, and
   enter a classic personal access token with `read:packages` as the password.
   Public packages can be pulled anonymously.
   [TrueNAS registry setup](https://apps.truenas.com/getting-started/initial-setup/#signing-in-to-a-docker-registry)
   · [GitHub Container Registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)
3. Go to **Discover Apps → ⋮ → Install via YAML**. Name the app `spinwatch` and copy the
   entire Compose file into **Custom Config**. If port `7070` is already in use, change
   the `published:` port under `core` and use that port in the next step. Click **Save**.
   [`infra/docker-compose.yml`](infra/docker-compose.yml)
4. When the app is **Running**, open `http://mynas:7070` on your local network.
   Replace `mynas` with your NAS hostname or IP address. Create the SpinWatch
   admin account as soon as the page is available.
5. Follow the setup wizard to connect to TrueNAS with an API key. Use a dedicated
   TrueNAS user with the `READONLY_ADMIN` role for monitoring. Once connected,
   SpinWatch discovers your drives and pools. Choose which pools to monitor in
   **Settings**. [First-run setup](docs/AUTH.md#first-run)

Keep SpinWatch on a trusted network. See the [security guide](SECURITY.md#running-spinwatch-safely)
and the [available deployment settings](.env.example).

### Updating or pinning a version

Both images default to `latest`, which tracks stable releases. To pull newer images,
select the running app under **Apps → Installed**, click **Edit**, and save the
existing YAML. This redeploys the app and keeps its history and settings. To pin
a version, edit both `image:` lines to use the same published version or
`sha-<short>` tag. Check the database restore instructions before rolling back
across an upgrade that migrated the database. [Image tags](docs/RELEASING.md#images)
· [Rolling back](docs/RELEASING.md#rolling-back)

## Before you remove SpinWatch

If you applied the spin-down fix, undo it on the **System Patches** page before
deleting the app. TrueNAS keeps the fix's startup script and cron job after app removal.

### Uninstalling the fix by hand

If SpinWatch is already gone:

1. **System › Advanced Settings › Init/Shutdown Scripts**: delete every entry whose
   description starts with `SpinWatch:`.
2. **System › Advanced Settings › Cron Jobs**: the same.
3. If you applied it yourself, delete the `spindown.sh` you saved.
4. Reboot, or run `sudo modprobe drivetemp`.

Also delete the TrueNAS API keys you made for SpinWatch.

## How it works

Two containers. Everything that needs privilege on the host is in `probe`; the web app
and your history are in `core`, which has none.

```text
┌──────────────────────────────────────┐        ┌──────────────────────────────────────┐
│ probe  (Go, privileged)              │        │ core  (Bun, unprivileged)            │
│                                      │        │                                      │
│ SYS_ADMIN, SYS_RAWIO, SYS_PTRACE     │        │ no added capabilities                │
│ host PID namespace, /dev, /mnt (ro)  │        │ read-only host files                 │
│                                      │        │                                      │
│ • Drive power state and disk I/O     │◀───────│ • Detects wakes, finds the cause     │
│ • File access, by process            │        │ • Alerts and explanations            │
│ • ZFS pool status and events         │        │ • History in SQLite                  │
│ • System journal and SMB sessions    │        │ • Web UI and REST API on :7070       │
│ • TrueNAS API (read-only key)        │        │                                      │
└──────────────────────────────────────┘        └──────────────────────────────────────┘
```

`core` reaches `probe` over a Unix socket on a shared volume. The probe publishes no
network port.

- **The probe needs real privilege** to see file access and talk to drives: three added
  capabilities, the host PID namespace, `/dev`, and `/mnt` read-only. It does not run
  `privileged`, and neither container mounts the Docker socket.
- **Monitoring uses read-only TrueNAS access.** Use a `READONLY_ADMIN` key to limit
  what SpinWatch can do through the TrueNAS API.
- **Write access is separate and optional.** Only the 25.10 fix uses it, through a
  second key you enter if you want SpinWatch to apply the fix for you. That key can run
  commands as root on the NAS, and you can delete it at any time.
- **History stays on the NAS.** SpinWatch keeps it in SQLite on a local volume and
  sends no telemetry.

More in [`SECURITY.md`](SECURITY.md) and
[`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md).

## Planned

- **Sleep advice**: per pool, why it isn't sleeping and what to change, ordered by how
  much sleep each cause costs ([#220](https://github.com/justo/spinwatch/issues/220)).
- **TrueNAS catalog app**, so it installs like any other app
  ([#44](https://github.com/justo/spinwatch/issues/44)).
- **Notifications** on unexpected wakes
  ([#38](https://github.com/justo/spinwatch/issues/38)).
- **Drive temperatures that don't wake drives**, replacing what the 25.10 fix turns off
  ([#431](https://github.com/justo/spinwatch/issues/431)).
- **Drive commands on the timeline**, to name what woke a drive when no data moved
  ([#529](https://github.com/justo/spinwatch/issues/529)).
- **Sleep self-test**: prove a drive can reach standby at all
  ([#412](https://github.com/justo/spinwatch/issues/412)).
- **Export** of wake history as CSV or JSON
  ([#39](https://github.com/justo/spinwatch/issues/39)), and a diagnostic report for bug
  reports ([#154](https://github.com/justo/spinwatch/issues/154)).
- **SAS drives**, once there is hardware to test on
  ([#355](https://github.com/justo/spinwatch/issues/355)).

Everything else is in the [issue tracker](https://github.com/justo/spinwatch/issues).

## Development

The probe is Go; core is a Bun workspace (server, React UI, shared types, drive
database). You need Go 1.26.11+, Bun and [Task](https://taskfile.dev).

```bash
(cd src/core && bun install --frozen-lockfile)
task build
task test
task server:seed    # demo database with fictional data, no NAS needed

# server and UI, in separate terminals
(cd src/core/server && DB_PATH=./demo.db bun run --watch src/index.ts)
(cd src/core/ui && bun run dev)
```

Sign in to the demo with `admin` / `spinwatch`. Formatting, linting and per-service
details are in the `AGENTS.md` files. Bug reports and drive data from your own system
are welcome as [issues](https://github.com/justo/spinwatch/issues).

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
