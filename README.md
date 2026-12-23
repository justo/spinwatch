# SpinWatch

**A TrueNAS SCALE app that tracks when your hard drives sleep and helps explain what wakes them.**

SpinWatch records when each drive spins down and when it wakes. When the evidence
allows, it names the process, app or ZFS, TrueNAS or system task behind the wake.
It runs as an app on the NAS and has a web UI.

**It watches from inside the kernel with [eBPF](https://ebpf.io).** Most tools can tell you
a disk was busy, but not who was responsible. ZFS makes that harder: reads served from
memory never touch the disks, and writes are saved up and flushed later by ZFS itself.
SpinWatch attaches small programs to the kernel's I/O and ZFS paths, so it can tell a
cached read from one that reached the disks and link a delayed write to the programs that
likely made it. It does this without polling for activity or mounting your pools into the
app.

It only observes. Checking a drive's power state does not wake it, and SpinWatch changes
nothing on the NAS unless you ask it to.

![A pool's 24-hour timeline: its power state, the processes and maintenance doing I/O, and a tooltip naming the Nextcloud app whose apache2 woke the pool](docs/images/timeline.png)

## What you get

- **A timeline per pool and drive.** Active, idle and standby, each wake, the processes
  doing I/O, scrubs and scheduled tasks, all on one axis. Drives that report EPC states
  (`IDLE_A/B/C`, `STANDBY_Y`) show those too.
- **A page per drive with its power use.** Estimate energy use and standby savings
  using wattage data for roughly 900 HDD models.
- **Wake causes.** See which process, app or container touched the pool or whether
  a scrub, SMART test, host daemon or TrueNAS scheduled task explains the wake. Each
  wake also shows whether the drive read or wrote data and which SMB clients were
  connected, when that information is available.
- **Activity between wakes.** Process details list the ZFS datasets touched.
  **Settings → Enhanced tracing** is off by default and can be enabled during an
  investigation to verify which processes contributed to a ZFS transaction group.
  I/O samples identify datasets and omit the paths of the files accessed.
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
- **A fix for TrueNAS 25.10 and 27**, where temperature polling and SMART alert checks keep
  drives from spinning down. SpinWatch gives you the steps, or applies and removes the
  workaround for you if you give it a second, write-capable API key. The cost is no SATA
  drive temperatures or overheating alerts in TrueNAS, and SMART problems, including
  failed self-tests, reported only on Sundays.
- **Sleep now.** Put a drive or a whole pool into standby from the UI.

Drives and pools are discovered from TrueNAS and follow disk replacements. Pick which
pools to monitor in Settings. There is also a REST API with API keys, HTTPS using a
certificate TrueNAS already manages ([`docs/HTTPS.md`](docs/HTTPS.md)), logs from both
containers in one page, and database backup and restore.

![One drive's last 24 hours: power state, estimated draw with the energy standby saved shaded, disk activity, the processes doing I/O, and each wake's cause](docs/images/power.png)

![The wake events list: each wake with the drives it woke, the program and TrueNAS app or scheduled task behind it, and how confident the attribution is](docs/images/events.png)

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

**First update to eBPF-only capture.** Paste the updated
[`infra/docker-compose.yml`](infra/docker-compose.yml) once, carrying over your
custom settings. The probe no longer needs `/mnt:/mnt:ro`, `SPINWATCH_EBPF`, or
watch grants. The upgrade keeps power history and wake records. It clears all
causes on pre-eBPF wakes, fanotify attributions and sessions, sample file paths,
and capture-change markers. It also drops hourly totals that include fanotify
activity, including the eBPF activity in those mixed hours.

`latest` tracks the newest stable release. Set
`SPINWATCH_TAG=edge` to follow every build instead. **To pin or roll back**, set
`SPINWATCH_TAG` to a version or `sha-<short>` tag ([`docs/RELEASING.md`](docs/RELEASING.md)).
Upgrades that migrate the database save a copy in `backups/`. Restore it before
[rolling back](docs/RELEASING.md#rolling-back).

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

Two containers. Everything that needs privilege on the host is in `probe`; the web app
and your history are in `core`, which has none.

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
- **Write access is optional.** Only the spin-down fix uses it. Connect with an admin key
  and SpinWatch uses it for that too; keep the read-only key and you enter a Full Admin
  key on the fix's card instead, which you can delete at any time. Either can change
  anything on the NAS.
- **SpinWatch talks only to the NAS it runs on.** The probe refuses any TrueNAS address
  that isn't one of this NAS's own, so a key is never sent to another machine.
- **Nothing leaves the NAS.** History is kept in SQLite on a local volume. There is no
  telemetry.

More in [`SECURITY.md`](SECURITY.md) and
[`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md).

## Planned

- **Sleep advice**: per pool, why it isn't sleeping and what to change, ordered by how
  much sleep each cause costs ([#220](https://github.com/justo/spinwatch/issues/220)).
- **TrueNAS catalog app**, so it installs like any other app
  ([#44](https://github.com/justo/spinwatch/issues/44)).
- **Notifications** on unexpected wakes
  ([#38](https://github.com/justo/spinwatch/issues/38)).
- **Drive temperatures that don't wake drives**, replacing what the spin-down fix turns off
  ([#431](https://github.com/justo/spinwatch/issues/431)).
- **Drive commands on the timeline**, to name what woke a drive when no data moved
  ([#529](https://github.com/justo/spinwatch/issues/529)).
- **Sleep self-test**: prove a drive can reach standby at all
  ([#412](https://github.com/justo/spinwatch/issues/412)).
- **Export** of wake history as CSV or JSON
  ([#39](https://github.com/justo/spinwatch/issues/39)).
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
process activity and I/O-based wake causes are missing until capture resumes. A
reason ending in `retrying` means the probe keeps trying to reattach by itself, at
most five minutes apart. Otherwise fix the reported cause and restart SpinWatch.

In **Settings → Diagnostics**, choose what to include, preview the report, and
download it. Attach it to an [issue](https://github.com/justo/spinwatch/issues/new).

Reports use labels and catalog matches by default. **Real names** can include
serial numbers, paths, command lines, and log text. Masking is best effort.
Check the preview before sharing.

## Development

Requires Go 1.26.11+, Bun, and [Task](https://taskfile.dev).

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
details are in the `AGENTS.md` files.

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
