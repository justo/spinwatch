# SpinWatch

SpinWatch monitors hard drive power states on TrueNAS SCALE and attributes drive
wakes to processes, applications, and system tasks when evidence is available.
The web interface correlates drive activity with ZFS and TrueNAS events.
Power-state polling does not wake the drives.

[Installation](#installation)

![A pool's 24-hour timeline: its power state, the processes and maintenance doing I/O, and a tooltip naming the Nextcloud app whose apache2 woke the pool](docs/images/timeline.png)

## Features

- **Pool and drive timelines.** Show power states, wakes, I/O activity, ZFS scrubs,
  and scheduled tasks. EPC states (`IDLE_A/B/C`, `STANDBY_Y`) appear when reported
  by the drive.
- **Per-drive energy estimates.** Estimate energy use and standby savings over
  the selected time range. The Power page shows the basis for each estimate and uses
  model-specific wattage data where available.
- **Wake attribution and I/O tracking.** Associate wakes with processes, files,
  applications, and background tasks such as snapshots, SMART tests, and replication
  jobs. Show platter I/O, connected SMB clients, and process I/O between wakes.
  Recognized causes include explanations and suggested remedies where available.
- **Sleep inspection.** Surface factors that can prevent pool standby, including
  HDD Standby settings, app and system dataset placement, `atime`, drive behavior
  that differs from peers, and idle timer resets. Flagged checks appear first and
  include corrective steps where available.
- **Change markers.** Compare standby time and daily wake counts before and after
  configuration changes.
- **Alerts.** Report sleep regressions, *Always On* settings, newly observed wake
  causes, degraded pools, and missing drives.
- **TrueNAS 25.10 spin-down workaround.** Includes manual instructions and optional
  automated application and removal with a separate write-capable API key. The
  workaround disables SATA temperature readings in TrueNAS and reduces SMART health
  alert checks to a weekly schedule.
- **On-demand standby.** Put an individual drive or pool into standby from the web
  interface.

SpinWatch discovers drives and pools through TrueNAS and tracks disk replacements.
It also provides a REST API with API key authentication, a combined log view,
database backup and restore, and HTTPS using a TrueNAS-managed certificate.
[HTTPS configuration](docs/HTTPS.md)

![One drive's last 24 hours: power state, estimated draw with the energy standby saved shaded, disk activity, the processes doing I/O, and each wake's cause](docs/images/power.png)

![The wake events list: each wake with the drives it woke, the program and TrueNAS app or scheduled task behind it, and how confident the attribution is](docs/images/events.png)

## Requirements

- **TrueNAS SCALE 25.04, 25.10 or 27.** See the [platform support policy](docs/PLATFORM-SUPPORT.md).
- **SATA hard drives connected to motherboard ports.** SATA drives behind an HBA in
  IT mode remain untested.
- **A TrueNAS API key.** Use a dedicated TrueNAS user with the `READONLY_ADMIN` role
  for monitoring.
- **An x86-64 CPU with x86-64-v2 support.** Some older CPUs lack it, including the AMD
  processors in the HP MicroServer N40L/N54L.

SpinWatch monitors one NAS per installation and excludes SSDs and NVMe drives.
Unsupported configurations include TrueNAS CORE, releases older than 25.04, SAS drives,
USB drives, and hardware RAID volumes. [SAS support](https://github.com/justo/spinwatch/issues/355)

## Installation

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

SpinWatch is intended for deployment on a trusted network.
[Security guidance](SECURITY.md#running-spinwatch-safely) · [Deployment settings](.env.example)

For a TrueNAS Custom App, enter deployment settings directly in the YAML.
The values in `.env.example` are examples to copy into the relevant fields.

### Updates and version pinning

Both images default to `latest`, which tracks stable releases. To pull newer images,
select the running app under **Apps → Installed**, click **Edit**, and save the
existing YAML. This redeploys the app and keeps its history and settings. To pin
a version, edit both `image:` lines to use the same published version or
`sha-<short>` tag. Check the database restore instructions before rolling back
across an upgrade that migrated the database. [Image tags](docs/RELEASING.md#images)
· [Rolling back](docs/RELEASING.md#rolling-back)

## Uninstallation

If the spin-down workaround is active, revert it from **System Patches** before
deleting SpinWatch. TrueNAS retains the startup script and cron job after app removal.
Delete the app from **Apps → Installed** and revoke its TrueNAS API keys.

### Manual workaround removal

If SpinWatch has already been deleted, remove the workaround in TrueNAS.

1. Under **System → Advanced Settings → Init/Shutdown Scripts**, delete entries
   whose description starts with `SpinWatch:`.
2. Under **System → Advanced Settings → Cron Jobs**, delete entries with the same
   description prefix.
3. If the workaround was applied manually, delete the saved `spindown.sh` file.
4. Reboot, or run `sudo modprobe drivetemp`.

## Architecture

| Container | Responsibilities |
| --- | --- |
| `probe` (Go) | Collects drive power states, disk I/O, process file access, ZFS events, journal records, and SMB session data. Connects to the TrueNAS API. |
| `core` (Bun) | Detects wakes, attributes activity, stores history in SQLite, and serves the web interface and REST API. |

The containers communicate over a Unix socket on a shared volume. Only `core`
publishes a network port, which defaults to `7070`. History is stored on a local
volume. SpinWatch sends no telemetry.

The Compose configuration grants `probe` the `SYS_ADMIN`, `SYS_RAWIO`, and
`SYS_PTRACE` capabilities, host PID and cgroup namespaces, access to `/dev`, and
a read-only mount of `/mnt`. The `core` container drops all Linux capabilities.
Neither container mounts the Docker socket.

Monitoring uses a read-only TrueNAS API key. Managed application of the TrueNAS
25.10 workaround requires a separate key that can execute commands as root.
[Security model](SECURITY.md) · [Technical requirements](docs/REQUIREMENTS.md)

## Planned

- **TrueNAS catalog app**, so SpinWatch installs like any other app.
  [#44](https://github.com/justo/spinwatch/issues/44)
- **External delivery of new alerts.** [#38](https://github.com/justo/spinwatch/issues/38)
- **Drive temperature monitoring** for systems using the TrueNAS 25.10 spin-down fix,
  pending hardware tests to confirm it preserves standby behavior.
  [#431](https://github.com/justo/spinwatch/issues/431)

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

Submit drive data through the [issue tracker](https://github.com/justo/spinwatch/issues).

## Development

The probe is written in Go. The core Bun workspace includes the server, React UI,
shared types, and drive database. Install Go 1.26.11 or later, Bun, and
[Task](https://taskfile.dev).

```bash
(cd src/core && bun install --frozen-lockfile)
task build
task test
task server:seed    # demo database with fictional data, no NAS needed

# server and UI, in separate terminals
(cd src/core/server && DB_PATH=./demo.db bun run --watch src/index.ts)
(cd src/core/ui && bun run dev)
```

The demo database uses `admin` / `spinwatch` for sign-in. See the repository
guidelines for formatting, linting, and service-specific commands.
[Development guidelines](AGENTS.md)

## License

[GPL-3.0-or-later](LICENSE). The drive database is seeded from smartmontools'
`drivedb.h` (GPL-2.0-or-later). See [`NOTICE`](NOTICE).
