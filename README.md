# SpinWatch

**A TrueNAS SCALE app that tracks the power state of your hard drives and identifies what caused each change.**

SpinWatch records when each drive spins down and when it wakes, and names what woke it:
the process, file and app, or the ZFS, TrueNAS or system task behind it. It runs as an
app on the NAS and has a web UI.

It only observes. Checking a drive's power state does not wake it, and SpinWatch changes
nothing on the NAS unless you ask it to.

![A pool's 24-hour timeline: its power state, the processes and maintenance doing I/O, and a tooltip naming the Nextcloud app whose apache2 woke the pool](docs/images/timeline.png)

## What you get

- **A timeline per pool and drive.** Active, idle and standby, each wake, the processes
  doing I/O, scrubs and scheduled tasks, all on one axis. Drives that report EPC states
  (`IDLE_A/B/C`, `STANDBY_Y`) show those too.
- **A page per drive with its power use.** The drive database has wattage data for
  roughly 900 HDD models. The Drives page prices each drive's time active, idle, in
  low-power modes and in standby to estimate its draw and the energy standby saved, by
  day, month or all time, next to the processes doing I/O on its pool.
- **A cause for every wake.** The process that touched the pool, the file it opened, and
  the TrueNAS app or container it runs in. Wakes with no file access are traced to a
  scrub, resilver or trim, a snapshot, a SMART test, a host daemon, or a TrueNAS
  scheduled task (snapshot, replication, cloud sync, rsync, scrub, cron). Each wake also
  shows whether the drive actually read or wrote data, and which SMB clients were
  connected.
- **What keeps drives awake**, not only what woke them: I/O is tracked continuously
  between wakes.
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

Drives and pools are discovered from TrueNAS and follow disk replacements. Pick which
pools to monitor in Settings. There is also a REST API with API keys, HTTPS using a
certificate TrueNAS already manages ([`docs/HTTPS.md`](docs/HTTPS.md)), logs from both
containers in one page, and database backup and restore.

![One drive's last 24 hours: power state, estimated draw with the energy standby saved shaded, disk activity, the processes doing I/O, and each wake's cause](docs/images/power.png)

![The wake events list: each wake with the drives it woke, the program and TrueNAS app or scheduled task behind it, and how confident the attribution is](docs/images/events.png)

## Requirements

- **TrueNAS SCALE 25.04 or 25.10.** 27 is supported ahead of its release in December
  2026. See [`docs/PLATFORM-SUPPORT.md`](docs/PLATFORM-SUPPORT.md).
- **SATA hard drives on the motherboard's own ports.** SATA drives behind an HBA in IT
  mode should work but are untested.
- **A TrueNAS API key**, ideally for a user with the `READONLY_ADMIN` role. The setup
  page walks you through creating one.
- **A CPU from roughly 2011 or later** (x86-64-v2). Some budget chips lack it, notably
  the AMD processors in the HP MicroServer N40L/N54L. On those the app exits at startup
  and says why.

**Not supported:** TrueNAS CORE, releases older than 25.04, SAS drives
([#355](https://github.com/justo/spinwatch/issues/355)), USB drives, hardware RAID
volumes, and more than one NAS per install. SSDs and NVMe drives are ignored.

## Install

Install SpinWatch as a **Custom App** using Docker Compose.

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
4. When the app is **Running**, open `http://<nas-host>:7070` from the local network
   and create the SpinWatch administrator account.
5. Connect to TrueNAS in the setup wizard using the monitoring API key. After drive
   and pool discovery completes, select the pools to monitor in **Settings**.
   [First-run setup](docs/AUTH.md#first-run)

### Updates and version pinning

To pull newer images, select the running app under **Apps → Installed**, click
**Edit**, and save the existing YAML. This redeploys the app and keeps its history
and settings.

`latest` tracks the newest stable release. Set
`SPINWATCH_TAG=edge` to follow every build instead. **To pin or roll back**, set
`SPINWATCH_TAG` to a version or `sha-<short>` tag ([`docs/RELEASING.md`](docs/RELEASING.md)).
An upgrade that changes the database first saves a copy in `backups/` beside it. An
older version that has this check refuses to start on the upgraded database, and its
log names that copy and how to restore it; versions released before it have no such
check ([Rolling back](docs/RELEASING.md#rolling-back)).

Optional settings are listed in [`.env.example`](.env.example): the port, HTTPS, a
dedicated IP, and `AUTH_RESET` for a forgotten password ([`docs/AUTH.md`](docs/AUTH.md)).
For a TrueNAS Custom App, enter the settings directly in the YAML.

SpinWatch is meant for a trusted home network. Don't expose it to the internet.

## Before you remove SpinWatch

If you applied the spin-down fix, undo it on the **Patches** page first. Removing
SpinWatch does not remove it.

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
- **TrueNAS access is read-only.** A `READONLY_ADMIN` key can't change anything.
- **Write access is separate and optional.** Only the 25.10 fix uses it, through a
  second key you enter if you want SpinWatch to apply the fix for you. That key can run
  commands as root on the NAS, and you can delete it at any time.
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
- **Drive temperatures that don't wake drives**, replacing what the 25.10 fix turns off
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

## Report a problem

Open **Settings → Diagnostics**, choose what to include, preview the report and
download it. Attach the file to an
[issue](https://github.com/justo/spinwatch/issues/new).

By default the report replaces pool, dataset, disk and process names with
labels and includes catalog matches, not raw text: no serials, paths, drive
models, command lines or log messages. SpinWatch refuses to produce a labelled
report if anything other than a label or a known value would be in it. Turn on
**Real names** to add what each label stands for (names, serials, models and
paths) along with command lines and log text. Masking there is best effort:
SpinWatch hides obvious passwords, tokens and keys, but others can get through,
so check the preview before sharing.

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
details are in the `AGENTS.md` files.

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
