<h1 align="center">
  <img src="docs/images/spinwatch-logo.svg" alt="SpinWatch" width="280">
</h1>

SpinWatch monitors hard drives on TrueNAS SCALE. It shows when disks sleep,
what wakes them, and what keeps them spinning.

## Features

### Monitoring

- Charts each drive's **ATA power state changes** without waking it.
- Shows disk I/O, process activity, and power changes on one timeline per pool.
- Alerts when a pool stops sleeping or a new process or app repeatedly wakes it.
- Puts a drive or an entire pool into standby on demand.

### Wake detection

- Identifies **likely causes of disk wakes**.
  - Host processes, shell scripts, and cron jobs
  - Processes inside TrueNAS apps and Docker containers
  - SMB (`smbd`), NFS (`nfsd`), FTP, and SFTP access
  - ZFS scrubs, resilvers, rebuilds, TRIM, initialization, and RAIDZ expansion
  - ZFS snapshot creation, deletion, and replication
  - Scheduled rsync, Cloud Sync, and Cloud Backup tasks
  - TrueNAS background services
- Shows [which processes wake disks most often](docs/EXAMPLES.md#frequent-wakes).
- Distinguishes cached reads from reads that reach the disks.
- Links delayed ZFS writes to the processes that likely issued them.
- Lists the ZFS datasets each process accessed.
- Records which SMB clients were connected when disks woke.

### Sleep diagnostics

- Flags **issues that prevent sleep** and suggests fixes.
  - HDD Standby set to *Always On*
  - Drives still spinning past their standby timer with no disk I/O
  - Apps or the TrueNAS system dataset on the pool
  - ZFS `atime` updates that turn file reads into writes
- Compares TrueNAS HDD Standby and Advanced Power Management (APM) settings across drives.
- Warns when [APM may be putting drives to sleep early](docs/EXAMPLES.md#early-standby).
- Compares sleep time and daily wakes before and after configuration changes.
- Offers an optional [spin-down fix](#truenas-spin-down-fix) for TrueNAS 25.10 and 27.

### Power consumption

- Estimates **energy use and standby savings** by drive and pool.
- Matches recorded power states to wattage figures from the drive's datasheet.
- Compares [idle and standby wattage](docs/EXAMPLES.md#power-by-drive-model) for each drive model.
- Uses disk I/O to distinguish active power draw from idle draw.
- Charts estimated wattage alongside wake events and disk activity.
- Breaks down energy use by power state for a selected date range.
- Estimates the extra energy used while waiting for standby.
- Includes **1,200+ researched HDD models** with RPM, power states, and wattage where available.
- Optionally fills missing wattage figures with estimates from similar drives.

[Requirements](#requirements) · [Install](#install) · [How it works](#how-it-works)

## Screenshots

These examples use 30 days of simulated activity across eight drives.

**Wake detection** · A 26-minute offsite backup and a Nextcloud read woke `tank`
overnight. A scheduled ZFS scrub kept all five RAIDZ1 drives busy for nine hours.
[View all five drives (still image)](docs/images/timeline.png)

![Timeline highlighting the rclone backup, the apache2 process in Nextcloud, and the scheduled ZFS scrub](docs/images/timeline.gif)

<details>
<summary>See why the offsite backup woke the disks</summary>

![Clicking the rclone event shows a read that missed the ZFS cache, the affected dataset, and the TrueNAS Cloud Sync schedule](docs/images/wake-details.gif)

</details>

**Before and after** · After rsync switched from every two hours to nightly,
`archive` averaged 2.9 wakes per day, down from 13. Time asleep rose from 61% to 87%.

![Seven days on either side of the schedule change, with rsync wakes dropping from 76 to 7](docs/images/comparison.png)

**Drive power** · On December 18, the first day of the new schedule, `archive-1`
woke once and spent 96% of the day in standby.

![The 30-day chart shows a drop in daily power draw on December 18 and an estimated 3.11 kWh saved over the month](docs/images/power.png)

**Standby savings** · Across both pools, the eight drives used an estimated
16.2 kWh in 30 days and saved 22.4 kWh by sleeping.

![Estimated consumption with and without standby, broken down by pool and drive](docs/images/pools.png)

## Requirements

- **TrueNAS 27, 25.10 or 25.04.** See [supported releases](docs/PLATFORM-SUPPORT.md).
- **SATA hard drives on the motherboard's own ports.** SATA drives behind an HBA in IT
  mode should work but are untested.
- **A TrueNAS API key**: a Readonly Admin key (recommended), or any Full Admin key if
  you'd rather use one key for everything. The setup page walks you through it.
- **An x86-64-v2 CPU.** The HP MicroServer N40L/N54L lacks this support.

**Not supported:** TrueNAS CORE, releases older than 25.04, SAS drives
([#355](https://github.com/justo/spinwatch/issues/355)), USB drives, hardware RAID
volumes, and more than one NAS per install. SSDs and NVMe drives are ignored.
SpinWatch can't see zvol I/O (VM and iSCSI disks). On a pool with zvols, a wake can
still name an app that wrote files in the same flush, though a zvol may have caused it
([#677](https://github.com/justo/spinwatch/issues/677)).

## Install

1. In TrueNAS, go to **Apps → Discover Apps → ⋮ → Install via YAML**. Name the
   app `spinwatch`, paste [`infra/docker-compose.yml`](infra/docker-compose.yml)
   into **Custom Config**, and click **Save**.
2. Open `http://<nas-host>:7070`, create the SpinWatch administrator account,
   and connect to TrueNAS with a monitoring API key. [First-run setup](docs/AUTH.md#first-run)
3. Select the pools to monitor in **Settings**.

### Updates and version pinning

To update, open the running app under **Apps → Installed → Edit** and save the
YAML. This pulls newer images and keeps the data volume.

`latest` tracks the newest stable release. **To pin a version**, set `SPINWATCH_TAG`
to a version or `sha-<short>` tag ([`docs/RELEASING.md`](docs/RELEASING.md)).

Optional settings are listed in [`.env.example`](.env.example): the port, HTTPS, a
dedicated IP, and `AUTH_RESET` for a forgotten password ([`docs/AUTH.md`](docs/AUTH.md)).
For a TrueNAS Custom App, enter the settings directly in the YAML.

SpinWatch is meant for a trusted home network. Don't expose it to the internet.

## Before you remove SpinWatch

If you applied the spin-down fix, undo it in **System Patches** before uninstalling.

### Uninstalling the fix by hand

If SpinWatch is already gone:

1. **System › Advanced Settings › Init/Shutdown Scripts**: delete every entry whose
   description starts with `SpinWatch:`.
2. **System › Advanced Settings › Cron Jobs**: the same.
3. If you applied it yourself, delete the `spindown.sh` you saved.
4. Reboot, or run `sudo modprobe drivetemp`.

Also delete the TrueNAS API keys you made for SpinWatch.

## How it works

SpinWatch discovers drives and pools through TrueNAS. Each drive keeps its own
history when you move or replace it.

SpinWatch uses [eBPF](https://ebpf.io) to trace disk activity without mounting pools.
ZFS can serve reads from memory and flush writes long after a process issues them.
It tracks which processes read from disk and which likely contributed
to a write that woke the pool.
**Settings → Attribution → Enhanced tracing** can verify which processes contributed
to a ZFS transaction group. It is off by default. I/O samples record datasets and
omit file paths.

The `probe` container handles privileged host access. The unprivileged `core`
container serves the web UI and stores the history.

```text
┌──────────────────────────────────────┐        ┌──────────────────────────────────────┐
│ probe  (Go, privileged)              │        │ core  (Bun, unprivileged)            │
│                                      │        │                                      │
│ SYS_ADMIN, SYS_RAWIO, SYS_PTRACE     │        │ no added capabilities                │
│ host PID namespace, /dev             │        │ read-only host files                 │
│                                      │        │                                      │
│ • Drive power state and disk I/O     │◀───────│ • Detects wakes, finds the cause     │
│ • eBPF activity, by process          │        │ • Alerts and explanations            │
│ • ZFS pool status and events         │        │ • History in SQLite                  │
│ • System journal and SMB sessions    │        │ • Web UI and REST API on :7070       │
│ • TrueNAS API (read-only key)        │        │                                      │
└──────────────────────────────────────┘        └──────────────────────────────────────┘
```

`core` reaches `probe` over a Unix socket on a shared volume. The probe publishes no
network port.

- **The probe needs real privilege** to attach eBPF and talk to drives. It uses
  three added capabilities, the host PID namespace and `/dev`. It does not run
  `privileged`, and neither container mounts the Docker socket.
- **TrueNAS access is read-only by default.** A Readonly Admin key can't change anything.
- **Write access is optional.** Only the spin-down fix uses it. SpinWatch can reuse
  a Full Admin key or accept a separate one in **System Patches**.
  You can delete the separate key at any time. Either key can change
  anything on the NAS.
- **SpinWatch talks only to the NAS it runs on.** The probe refuses any TrueNAS address
  that isn't one of this NAS's own, so a key is never sent to another machine.
- **Nothing leaves the NAS.** History is kept in SQLite on a local volume. There is no
  telemetry.

The web UI includes logs from both containers and database backup and restore.
The REST API supports API keys. [HTTPS](docs/HTTPS.md) can use a certificate
managed by TrueNAS.

More in [`SECURITY.md`](SECURITY.md) and
[`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md).

### TrueNAS spin-down fix

On TrueNAS 25.10 and 27, temperature polling and SMART checks can reset drive
idle timers. **System Patches** provides manual instructions and can apply or
remove the workaround with a Full Admin key.

**The fix disables SATA drive temperatures and overheating alerts in TrueNAS.**
TrueNAS checks for SMART problems, including failed self-tests, only on Sundays.

## Planned

- **TrueNAS catalog app**, so it installs like any other app
  ([#44](https://github.com/justo/spinwatch/issues/44)).
- **Notifications** on unexpected wakes
  ([#38](https://github.com/justo/spinwatch/issues/38)).
- **Drive temperatures that don't wake drives**, replacing what the spin-down fix turns off
  ([#431](https://github.com/justo/spinwatch/issues/431)).
- **SAS drives**, once there is hardware to test on
  ([#355](https://github.com/justo/spinwatch/issues/355)).

Everything else is in the [issue tracker](https://github.com/justo/spinwatch/issues).

## Troubleshooting

- **The app stops at startup and `core` logs "this CPU is not x86-64-v2 capable".** The CPU
  is too old to run SpinWatch.
- **SpinWatch asks for a TrueNAS API key again.** The old key expired, was revoked or lost its
  role. [Create a new one](docs/AUTH.md#first-run) and enter it there. History is kept.
- **Forgotten password.** Set `AUTH_RESET: "1"` on `core` in the app's YAML and save. Set up the
  administrator and API key again, then remove it. History is kept.
  [Details](docs/AUTH.md#recovering-a-lost-password)

## Report a problem

**System → Capture** shows `Starting` while the probe discovers pools and attaches
eBPF. An attach or runtime failure, or startup that stays pending past the grace
period, raises **Activity capture unavailable**. Drive power states and wakes are
still recorded while the probe can read the drives. eBPF has no fallback, so new
process activity and I/O-based wake causes are missing until capture resumes. For
an attach or runtime failure, check the reported reason, fix it and restart SpinWatch.

In **Settings → Diagnostics**, choose what to include, preview the report, and
download it. Attach it to an [issue](https://github.com/justo/spinwatch/issues/new).

Reports use labels and catalog matches by default. **Real names** can include
serial numbers, paths, command lines, and log text. Masking is best effort.
Check the preview before sharing.

## Development

For local development, use Bun, Node.js (20.19+ on 20.x or 22.12+), and
[Task](https://taskfile.dev). Run these commands from the repository root.

```bash
(cd src/core && bun install --frozen-lockfile)
task server:seed
task dev
```

Open [http://localhost:5173](http://localhost:5173) and sign in with
`admin` / `spinwatch`. The demo uses fictional data and runs without a NAS.
To reset the demo database, stop `task dev` before running `task server:seed` again.

Building or testing the probe requires Go 1.27.5+. See [AGENTS.md](AGENTS.md)
for build, test, and formatting commands.

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
