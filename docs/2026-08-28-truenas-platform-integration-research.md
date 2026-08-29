# What TrueNAS itself can tell SpinWatch

Research notes, 2026-08-28. Everything here is read out of the source TrueNAS
ships — `truenas/middleware` at `TS-25.10.6` and `TS-26.0.0-BETA.3`,
`truenas/scale-build` at `TS-25.10.6`, `truenas/zfs` at `TS-25.10.6`,
`truenas/linux` at `TS-25.10.5` — not inferred from docs or forum posts. Line
citations are pinned permalinks, same rule as the knowledge base
(`knowledge/AGENTS.md`).

The question this answers: **SpinWatch infers almost everything from process
names, paths and argv. What does the platform already know that we are
re-deriving, and what does it know that we cannot derive at all?**

Short answer: a lot, and the way in is cheap.

---

## 1. The way in: middlewared's Unix socket is the designed local-admin channel

`middlewared` listens on `/var/run/middleware/middlewared.sock`, chmod `0666`
([main.py#L1462-1465][mw-sock]). Authorisation is decided from `SO_PEERCRED`,
not from a token: a connection whose peer uid is 0 and whose `loginuid` is
unset short-circuits to `auth.authenticate_root` and gets a full-admin session
([auth.py#L1302-1339][mw-auth], [origin.py][mw-origin]).

A daemon in a privileged container is exactly that shape — uid 0, and
`/proc/self/loginuid` is `AUID_UNSET` for anything not started by an
interactive login. So the probe can talk to middleware with **no API key, no
key rotation, and no user setup step**. That is what makes this worth doing:
the alternative — asking every user to mint an API key and paste it into the
app — is a large enough adoption tax that it would sink most of what follows.

The same code path exists unchanged in `TS-26.0.0-BETA.3` (refactored, same
semantics), so this is not a one-release trick.

**Cost:** one bind mount. The compose file already mounts
`/var/run/docker.sock`; this is `/var/run/middleware:/var/run/middleware:ro`
alongside it.

### Is this intended, or are we walking through a hole?

Intended, and documented as such. Three independent confirmations:

1. **The official client's README states it as the design.** `truenas/api_client`:
   *"The client's default behavior is to connect to the localhost's middlewared
   socket. For a remote connection… you must specify the `--uri` option and
   authenticate with either user credentials or an API key."* Local socket =
   ambient authority; remote = credentials required. That is the stated contract,
   not an accident.
2. **`midclt` is exactly this and nothing else.** The host's own CLI has no
   credential of any kind; it connects to this socket and is authorised by uid.
   Both the Python and Go clients default to it.
3. **TrueNAS itself depends on it.** The SMART self-test migration rewrote user
   schedules into cron entries running `midclt call disk.smart_test …` as root,
   with no key ([fix_smart_cron.py][mw-fixsmart]). If this channel were
   accidental, TrueNAS's own scheduled maintenance would be built on an accident.

### Does our Docker config create the exposure?

No — the config is *why we qualify*, but it grants nothing we do not already
have. The probe runs `privileged: true`, `pid: host`, `cgroup: host`, `/dev`
mounted, `CAP_SYS_ADMIN` + `CAP_SYS_RAWIO`, and a `b *:* rwm` device rule. That
container is root on the host in every sense that matters: it can already write
raw blocks to any disk and enter PID 1's namespaces — which is precisely how
`hostcmd` runs the host's `zfs`, `zpool` and `journalctl` today.

So the honest framing is not "the socket lets an unprivileged container become
admin". It is "**a process that is already root on the host can also use the
host's admin API**" — which is the same authority, reached through a more
structured door. The middleware socket adds **zero** privilege on top of what
`privileged: true` + `pid: host` already grants. If someone can reach that
socket through our container, they own the NAS regardless of whether we ever
open it.

Two things that *would* be dicey, and are not what we are doing:

- Exposing the socket outside the probe — to `core`, or over `DEBUG_PORT`.
  Don't. It stays inside the probe process, behind the existing probe API.
- Writing through it. We only read, and that should be enforced structurally
  (§5), not by convention.

The genuine risk here is not security, it is **dependency**: an undocumented-
for-third-parties channel that iX could tighten. That is a real cost, and the
mitigation is the same as for every host binary we call — treat absence as a
normal state and degrade. See §5.

**There is an official Go client.** [`github.com/truenas/api-client-go`][goclient]
— the maintained successor to the archived `api_client_golang`. It speaks
JSON-RPC 2.0, and `Connect("")` defaults to exactly this Unix socket
([client.go#L91-101][goclient-connect]). It supports event subscriptions and
`private_methods`, and pulls in four dependencies (`gorilla/websocket`,
`google/uuid`, `xdg-go/stringprep`, `golang.org/x/term`). LGPL-3.0-or-later,
which links cleanly into our GPL-3.0-or-later probe; it needs a `NOTICE` entry.

Its full exported surface is `Call` / `CallContext` / `CallRawContext`,
`StartJob` / `CallJob`, `Subscribe` / `Unsubscribe`, `Ping`, `Close`,
`LoginWithAPIKey`, `LoginWithPassword`. `CallRawContext` returns
`json.RawMessage`, so we decode into our own structs — there are no generated
models to drift against the release.

Three caveats worth knowing before committing:

- **No reconnect logic.** This is the one real integration cost. The client
  dials once; when the connection dies, `Close` is broadcast to in-flight calls
  and subscriptions go silent, with no exported `Done()`/`Closed()` to select
  on. `middlewared` restarts on every system update, so a long-lived
  `core.get_jobs` or `zfs.pool.scan` subscription **will** outlive its
  connection. We need a supervising wrapper: periodic `Ping()` as the health
  check, redial and re-subscribe on failure. Perhaps a hundred lines, and it is
  ours to write and test.
- It requires TrueNAS 25.04+ (the `/api/current` JSON-RPC endpoint). Older
  releases used a different protocol; the client's `PLAN.md` lists that port as
  deferred, not done.
- 26.0 drops the `127.0.0.1:6000` TCP site that 25.10 also listens on
  ([main.py diff][mw-26-sock]), so the Unix socket is the only durable path.
  Do not build on port 6000.

### If we used an API key instead

Worth being clear that this is the *harder* path, not the safer one.

The client supports it — `LoginWithAPIKey`, SCRAM-SHA-512 with RFC 5929 channel
binding, falling back to PLAIN, and the local socket is explicitly exempted from
the channel-binding requirement ([auth.go][goclient-auth]). But an API key is
redundant *over the socket*, where uid already authorises us. To make a key
meaningful we would have to connect over the network instead — and 26.0 removed
the loopback TCP site, so that means nginx on 80/443, reached from a bridged
container via the docker gateway IP, with a self-signed cert to either validate
or knowingly skip.

That trades a bind mount for: a user-facing key-creation step, key storage and
rotation, a host-IP discovery problem, and a TLS decision. All to reach the same
authority the socket already grants. Keep `LoginWithAPIKey` available for the
remote/debug case, but the socket is the default.

Everything in §2 goes through this socket. §3 needs nothing but host binaries
we already run.

---

## 2. What middleware knows

### 2.1 `core.get_jobs` — the running-task interface

Every long-running middleware operation is a *job* with `method`, `arguments`,
`description`, `state`, `time_started`, `time_finished`, `progress` and
`credentials` — who started it ([core.py#L84-121][mw-jobs]). It is queryable,
and it is **subscribable**: `core.get_jobs` emits `added` and `changed` events,
registered `no_authz_required`.

This is the direct answer to "is there an interface for running tasks". A
subscription gives SpinWatch a live, authoritative feed of every replication,
cloud sync, scrub, rsync, dataset operation and app deploy — with start and end
timestamps that are exact rather than poll-quantised, and an initiator.

### 2.2 The scheduled-task registry — a wake calendar

Each task type exposes a path or dataset, a cron schedule, a description, an
`enabled` flag, and the last job's state:

| Call | Carries |
|---|---|
| `pool.scrub.query` | `pool_name`, `description`, cron `schedule`, `threshold`, `enabled` ([pool_scrub.py#L25-39][mw-scrub]) |
| `pool.snapshottask.query` | `dataset`, `recursive`, `naming_schema`, cron `schedule` ([pool_snapshottask.py][mw-snaptask]) |
| `cloudsync.query` / `cloud_backup.query` | `description` (the task's UI name), `path`, cron `schedule` ([cloud.py#L50-80][mw-cloud]) |
| `rsynctask.query` | `path`, `desc`, `direction`, cron `schedule`, `user` ([rsync_task.py][mw-rsync]) |
| `replication.query` | source/target datasets, schedule |
| `cronjob.query` | the literal `command`, the `user`, `description`, cron `schedule` ([cronjob.py][mw-cron]) |
| `pool.resilver.config` | the resilver priority window |

Two things fall out of this. First, **naming**: an observed scrub stops being
"a scrub on tank" and becomes "the scheduled scrub for tank, Sundays 00:00,
threshold 35 days" — the example in the original question, answered. Second,
**prediction**: this is a complete per-pool calendar of what will touch the
pool and when, which is issue #40 ("Expected wake schedule") essentially served
by one API surface.

`cronjob.query` deserves its own line. TrueNAS **removed SMART from middleware
and the UI in 25.04** ([drop_smart.py][mw-dropsmart]) and migrated self-tests
to plain cron entries running `midclt call disk.smart_test`
([fix_smart_cron.py][mw-fixsmart]). So on 25.04+ there is no `smartd`, our
journal-based `smartd` cause cannot fire, and the real signal is a cron job
whose `command` string names itself.

### 2.3 `disk.query` — the standby settings, and pool membership without `blkid`

Per disk: `hddstandby`, `advpowermgmt`, `pool`, `serial`, `model`,
`rotationrate`, `zfs_guid`, `devname`, `lunid`, `size`, `bus`, and
`enclosure.{number,slot}` ([disk.py#L35-78][mw-disk]).

**`hddstandby` and `advpowermgmt` are the drive's own timers.**
`disk_/power_management_linux.py` turns them into `hdparm -B <apm>` and
`hdparm -S <idle>` ([power_management_linux.py][mw-pm]). `ALWAYS ON` means
`hdparm -S 0` — the standby timer is *disabled*, and the drive will never spin
down no matter how quiet the pool is. SpinWatch currently reports such a drive
as an unexplained never-sleeper; it is a setting, and we can read it.

Knowing the configured timer also unlocks a genuinely better analysis than
"here is what woke it". The timer is drive-side and resets on every I/O, so a
drive with `hddstandby=30` needs *thirty consecutive quiet minutes*. SpinWatch
already has the full I/O timeline. It can therefore say: **"this drive needs a
30-minute quiet gap; your longest gap in the last 24h was 11 minutes, bounded
by `middlewared` at :07 and :18"** — which is a much more actionable statement
than a list of wake causes.

**`pool` is free pool membership.** We run `blkid` at startup for this, and the
requirements doc notes it "raw-probes every block device… and can wake or hold
awake standby drives", which is why it is startup-only and why pool changes
need a restart. `disk.query` reads middleware's disk table with zero device
I/O, is safe on a poll path, and reflects pool changes live. 26.0 additionally
emits `disk.query` `ADDED`/`CHANGED`/`REMOVED` events.

Since SpinWatch is TrueNAS-only, this can be a straight **replacement** rather
than a fallback chain — `blkid` earns its keep only on 24.10, which predates the
JSON-RPC endpoint. Whether to keep that path at all is a support-window
decision, not an architectural one. What must survive either way is the
distinction `DiscoverPools` already draws between "the lookup failed" and "no
ZFS members exist": those have opposite remediations, and collapsing them was
called out as a hazard when that code was written.

`enclosure.slot` is a smaller but real UX win: "Bay 7" instead of `/dev/sdg`.

### 2.4 The standby setting is applied at boot and never reapplied

`hdparm -S`/`-B` run in exactly two places: on the `system.ready` event at
boot, and on `disk.update` when the value changes
([disk.py#L183-239][mw-pmwiring]). Nothing reapplies them.

Any event that resets the drive — a bus reset, a hot-plug, a controller error,
an `sd` rescan, a link power-management transition — silently drops the standby
timer, and TrueNAS will not set it again until the next reboot. The drive then
never spins down, while the UI still shows the configured value. This matches
the recurring "the HDD standby toggle stopped working" reports on the TrueNAS
forums.

`configure_power_management` is also skipped entirely when
`system.product_type` is `ENTERPRISE`.

SpinWatch is in an unusually good position here: it can compare the *setting*
(`disk.query.hddstandby`) against the drive's *actual* firmware timer (§3.3)
and report the divergence. That is a real bug in the platform that no other
tool is looking for.

### 2.5 `pool.dataset.attachments` — TrueNAS's own "who uses this dataset"

Given a path, `pool.dataset.attachments` returns every service and task that
uses it, each with a human title and the attachment's name
([dataset_attachments.py][mw-attach]). The registered delegates cover **SMB,
NFS, iSCSI, NVMe-oF, Apps, Virtualisation/containers, VMs, Replication, Cloud
Sync, Cloud Backup, Rsync, Docker, and periodic snapshot tasks**.

This is the registry the knowledge base is hand-building one entry at a time,
except it is maintained by the platform and is specific to *this* system: not
"smbd is a Samba daemon" but "this path is SMB share `Media`, cloud sync task
`Offsite nightly`, and app `immich`".

It does not replace the KB — the KB explains *what a program is and what to do
about it*, which attachments cannot. It replaces the guessing about *which
configured thing on this box* a wake belongs to.

### 2.6 `pool.dataset.processes` — holders, not just actors

Walks `/proc/*/fd` and returns processes with an open descriptor on the
dataset, tagged with the TrueNAS service name via `service.identify_process`
([dataset_processes.py#L118-200][mw-procs]).

This is orthogonal to fanotify. fanotify sees *operations*; this sees
*holders* — a process that has a file open and periodically dirties a page
does not necessarily produce an event we catch, but it shows up here. Sampling
it at wake time is a second, independent attribution signal.

### 2.7 `audit.query` — client identity for SMB wakes

TrueNAS keeps audit databases as plain SQLite at `/audit/{MIDDLEWARE,SMB,SUDO,SYSTEM}.db`
([audit/utils.py#L13-58][mw-auditutils]), queryable via `audit.query`. Every
record carries `timestamp`, `address`, `username`, `session`, `event`,
`event_data`, `success` ([audit.py#L89-112][mw-auditapi]).

For `services: ['SMB']`, `CREATE` events carry `file.path` and `file.name`
alongside the client IP and username ([schema/smb.py#L121-135][mw-auditsmb],
[schema/common.py#L111-118][mw-auditfile]). That turns "smbd read
`/mnt/tank/media/foo.mkv`" into "**the client at 192.0.2.50, as user `alice`,
opened `/mnt/tank/media/foo.mkv`**" — issue #183, answered exactly.

For `services: ['MIDDLEWARE']`, it is a log of every API call with its caller —
attribution for `middlewared`'s own wakes, which today get the generic "this is
normal on any TrueNAS system" advice.

Caveat: SMB auditing is **opt-in per share**. `audit.config.enabled_services.SMB`
lists which shares have it on. Treat this as a "if you turn this on, SpinWatch
can tell you more" capability, not a baseline. §3.2 is the always-available
version.

### 2.8 The system dataset is very likely the answer to "why does this pool never sleep"

`systemdataset.config` returns the pool hosting the system dataset. Its
children are ([system_dataset/hierarchy.py][mw-sysds]):

```
<pool>/.system/cores
<pool>/.system/nfs
<pool>/.system/samba4          Samba's TDBs — written whenever SMB is active
<pool>/.system/vm
<pool>/.system/configs-<uuid>
<pool>/.system/netdata-<uuid>  netdata's time-series database
```

**netdata writes its metrics database continuously.** If the system dataset
sits on a data pool, that pool cannot ever be idle, full stop — no amount of
fixing application behaviour will help.

This is a total blind spot for SpinWatch today, and doubly so:

1. The system dataset mounts at `/var/db/system` (a `legacy` mountpoint), not
   under `/mnt` — and the probe container only bind-mounts `/mnt`. fanotify
   cannot mark a path the container cannot see, so these writes are invisible.
2. Because they are invisible, the resulting wakes are recorded with no
   attribution, and land in the "unexplained" bucket (#76) forever.

The fix does not even require watching it: one `systemdataset.config` call,
compared against the monitored pools, yields a definitive verdict — *"the
system dataset is on `tank`; netdata's metrics DB and Samba's databases are
written there continuously, so `tank` cannot sleep. Move it to the boot pool."*
That is probably the single highest-value sentence SpinWatch could learn to
say, and it feeds #220 and #77 directly.

### 2.9 Smaller things

- **`zfs.resource.query`** (new in 25.10) returns dataset properties with
  values, raw values and *source* — including `atime`, `sync`, `recordsize`,
  `readonly`, `mounted`, `mountpoint` ([zfs_resource_crud.py][mw-zfsres]).
  `atime` feeds #77. It would also let dataset discovery stop depending on
  `zfs mount -j`, which is the sole reason preflight demands zfs ≥ 2.3.0.
- **`app.query`** maps a container id → app name, `service_name`, `image`, and
  `volume_mounts` with host `source` paths ([app.py#L47-132][mw-app]). The
  probe already reports `container_id`; this names the app the way the TrueNAS
  UI does, without parsing compose labels.
- **`service.query`** plus the service→unit table
  (`cifs`→`smbd`, `nfs`→`nfs-server`, `ftp`→`proftpd`, `mdns`→`avahi-daemon`,
  `idmap`→`winbind`, `netbios`→`nmbd`, `iscsitarget`→`scst`, `ups`→`nut-monitor`,
  `wsdd`→`wsdd`, `snmp`→`snmpd`, … [services/*.py][mw-services]) tells us which
  services are *enabled*, and gives a ready-made set of `cgroupPath` anchors
  for KB entries.
- **`reporting.netdata_get_data`** exposes netdata's per-disk
  `truenas_disk_stats.{io,ops,busy}.<disk>` charts at 2-second resolution with
  two retention tiers ([netdata/graphs.py#L40-66][mw-ndgraphs],
  [netdata.conf.mako][mw-ndconf]). Useful mainly for backfilling history from
  *before* SpinWatch was installed. Note netdata binds `127.0.0.1:6999`, which
  a bridged container cannot reach — going through middleware avoids that, or
  read `/proc/diskstats` ourselves (§3.4).
- **`alert.list`** surfaces `ScrubStarted`, `ScrubPaused`, SMART failures, pool
  degradation — context worth showing next to a wake.

---

## 3. Things that need no middleware at all

These are host binaries or kernel interfaces. Some are better than the API
route because they involve no new dependency and no new socket.

### 3.1 `zpool events` — the kernel's own ZFS event stream

Middleware gets its scrub/resilver signal by reading the raw kernel zevent
stream through libzfs (`zpool_events(blocking=True)`,
[zfs_/events.py][mw-zfsevents]) and re-publishing a `zfs.pool.scan` event
([zfs_events.py#L40-43][mw-scan]). **We can read the same stream directly** —
`zpool events -f -v` is the CLI form, and we already run `zpool` via nsenter.

What the stream carries (from [`sys/fs/zfs.h`][zfs-hdr]):

- `sysevent.fs.zfs.scrub_start` / `scrub_finish` / `scrub_abort` /
  `resilver_start` / `resilver_finish` / `trim_start` / `trim_finish`, with
  `pool_name` and `resilver_type`.
- `sysevent.fs.zfs.history_event`, carrying `history_command` (the literal
  command line), `history_who` (uid), `history_hostname`, `history_txg`,
  `history_internal_name` (`snapshot`, `destroy`, `scan setup`, …),
  `history_dsname` and `history_dsid`.
- `resource.fs.zfs.statechange` for vdev state, and the `ereport.fs.zfs.*`
  error classes.

This is strictly better than the current `zpool status` polling sensor: exact
timestamps instead of poll-quantised ones, snapshot creation attributed to a
dataset *and a uid*, TRIM covered, and it is a blocking read that costs nothing
between events. The one thing to watch is that the kernel ring is bounded
(`zfs_zevent_len_max`, default 512), so a follower must keep up.

### 3.2 `smbstatus -j -L` — open SMB files with the client that opened them

`smb.status` shells out to `smbstatus` ([smb_/status.py#L53-115][mw-smbstatus]).
`LOCKS` yields the open file paths, each with the connecting username and
machine. Unlike §2.7 this needs **no audit configuration**, and unlike the API
route it needs nothing but a host binary we can nsenter to. Sampling it at wake
time is the cheapest possible answer to "which client woke this pool".

### 3.3 `openSeaChest_PowerControl` — the drive's *actual* timers

TrueNAS ships `openseachest` on the host ([build.manifest#L267][sb-manifest]).
`openSeaChest_PowerControl --showEPCSettings` reads the drive's real Extended
Power Conditions configuration — the `idle_a` / `idle_b` / `idle_c` /
`standby_y` / `standby_z` timers and whether EPC is enabled ([man page][seachest]).

Those five states are *exactly* the enum SpinWatch already models. The app
displays which state a drive is in but has no way to show the timers that
govern the transitions. This is issues #17 and #20, with a shipped binary that
needs no new image dependency — and it is the ground truth to check §2.4's
setting against.

#### Could it replace the bundled smartctl?

Tempting — it would drop a pinned binary from the image — but **no, not on the
poll path.** It is the right tool for the timers and the wrong one for the state.

What we ask smartctl for is one command per drive per tick:
`smartctl --json --nocheck=standby --device=sat --info <dev>`, which returns
`power_mode.{ata_value,name}` *and* `model_name` *and* `serial_number` together.
Against that:

1. **No JSON.** openSeaChest prints English prose. Its JSON support is compile-
   gated behind `FEATURE_JSONOUTPUT_SUPPORT` and covers only SMART attribute raw
   data and CDL settings — not power mode, not identity. We would be regex-
   matching sentences like `"Device is in the PM1: Idle state and the device is
   in the Idle_b power condition"`.
2. **No `--nocheck=standby` equivalent**, and this is the disqualifying one.
   That flag is an explicit contract: do not touch a drive that is asleep.
   openSeaChest's `print_Current_Power_Mode` issues `ata_Identify` *first* to
   read EPC capability from Identify words 119/120, then `ata_Check_Power_Mode`
   — on top of whatever its device-open discovery does. Its SAS/SCSI branch
   carries the comment *"Removed the code which was checking to see if the power
   mode is supported mainly because it was changing the power state of the
   drive."* A tool whose maintainers had to delete a probe for perturbing power
   state is the wrong tool for the one read this whole product depends on not
   perturbing.
3. **Two process spawns per drive per tick** instead of one — `PowerControl
   --checkPowerMode` for state plus `Info -i` for identity, each redoing device
   discovery.
4. **Our state vocabulary is smartctl's.** `STANDBY`, `STANDBY_Y`, `IDLE`,
   `IDLE_A`, `IDLE_B`, `IDLE_C`, `ACTIVE_NV_DOWN`, `ACTIVE_NV_UP`,
   `ACTIVE or IDLE`, `SLEEP` are smartctl 7.5's own `powername` table
   ([ataprint.cpp][smartctl-pm]) — which is why `shared/src/index.ts` normalises
   `"ACTIVE OR IDLE"`. Switching means re-deriving the enum from prose.
5. **The prose has warts.** At `case 0x80` it prints without a trailing newline
   and says `"EPC feature disabled"` in the branch taken when EPC is supported
   *or* enabled.
6. **It would be a host-version dependency in place of a pinned one.** TrueNAS
   installs the stock Debian package — `install_recommends: false`, comment
   *"requested by performance team (NAS-106154)"* — not a TrueNAS fork and not a
   user-facing contract. `hostcmd`'s package doc already makes the argument for
   why smartctl is the deliberate exception to the run-the-host's-binary rule:
   it "speaks ATA/SCSI passthrough straight to /dev, is coupled to no host
   state". That reasoning holds.
7. It uses `/dev/sg<#>` handles, so it needs an `sdX` → `sgN` mapping via
   `/sys/block/*/device/scsi_generic/` — and `/dev/sg*` is a **character**
   device, another reason §6 needs `c *:* rw`.
8. It would not even remove the smartmontools dependency: `NOTICE` records that
   we use its `drivedb.h` for the build-time database.

**Where it does win, and smartctl cannot follow:** the EPC *timers*. smartctl
only *names* log address 0x08 ("Power Conditions log") in its log-directory
listing — there is no decoder for its contents. `--showEPCSettings` reads it.
That is on-demand and once per drive, not per tick, so prose parsing is an
acceptable cost there.

So: smartctl keeps the poll path, openSeaChest answers "what are this drive's
configured timers, and do they match what TrueNAS thinks it set" (§2.4, #226).

### 3.4 `/proc/diskstats`

netdata's `truenas_disk_stats` collector is a thin wrapper over per-disk
read/write op and byte counters ([truenas_disk_stats.chart.py][mw-ndstats]).
Reading `/proc/diskstats` ourselves each poll tick costs nothing, touches no
drive, and separates a read-driven wake from a write-driven one directly rather
than by inference. No TrueNAS involvement at all.

### 3.5 `bpftrace` / `bpfcc-tools`

TrueNAS ships both ([build.manifest#L63-65][sb-manifest]). Block-layer tracing
(`biosnoop`) attributes I/O below the filesystem, which is where fanotify
cannot reach. Worth an experiment, with the caveat that ZFS issues most reads
from its own taskq threads, so the attributed comm is frequently `z_rd_int`
rather than anything useful. Filed as a research lead, not a plan.

---

## 4. A finding that is not an integration: TrueNAS polls every drive every 5 minutes

This one is worth stating on its own because it changes what "unexplained
wake" means.

- TrueNAS force-loads the `drivetemp` kernel module at boot
  ([modules-load.d/truenas.conf][mw-modules]).
- netdata's `truenas_disk_temp` collector sets `update_every = 300` and reads
  `disk.temp()` for **every** disk on every cycle, with no power-state check
  ([truenas_disk_temp.chart.py][mw-ndtemp]).
- `disk.temp()` reads `hwmon/temp1_input`, and its own docstring warns: *"The
  `temp1_input` file will issue a command to the disk each time it's accessed
  from user-space"* ([disk_class.py#L339-347][mw-temp]).
- `drivetemp` services that read with an `ATA_CMD_SMART` / `SMART_READ_LOG`
  passthrough, and the driver contains **no standby guard** anywhere
  ([drivetemp.c][kern-drivetemp]).

So there is a TrueNAS-shipped, always-on, unconditional SMART command to every
drive every 300 seconds. Whether it actually spins up a standby drive is
drive-dependent — that variance is the whole reason `smartctl` has
`-n standby` — but it is a strong candidate for a recurring ~5-minute
unexplained wake, and SpinWatch sees it as *nothing at all*: no file event, no
journal line, no txg, no zevent.

**SpinWatch is the right tool to settle this empirically.** It already polls
power state and records transitions. A correlation between unexplained wakes
and netdata's 300 s cadence would be strong evidence; the decisive test is
stopping the netdata service and watching the unexplained-wake rate. If it
holds, the advice is concrete and no one else is giving it.

(Our own `smartctl` calls are clean — `hostcmd` passes `--nocheck=standby` and
the reasoning is documented in `drives/smartctl.go`.)

---

## 5. Risk and shape

- **SpinWatch is TrueNAS-only.** Relying on TrueNAS APIs, TrueNAS-shipped host
  binaries and TrueNAS layout is in scope and needs no abstraction layer or
  portability hedge. What still has to degrade is *within* TrueNAS: the socket
  may not be mounted yet after an upgrade, `middlewared` restarts on every
  system update, and 24.10 predates the JSON-RPC endpoint entirely. Absence is a
  normal state, not a fault — the same classification `hostcmd` already applies
  to host binaries.
- **Do not put middleware on the wake path's critical section.** These are
  enrichment sources. A slow or wedged `middlewared` must degrade attribution,
  never delay or drop a wake record — the same contract `/events/query` already
  has.
- **The root-over-socket session is full admin.** We only ever read. Worth an
  explicit, tested boundary — a call allowlist in whatever wrapper we build —
  so that a bug cannot mutate the user's NAS. This is the kind of thing
  `hostcmd`'s boundary test already does for `os/exec`, and the same pattern
  applies.
- **Version spread.** 25.10 and 26.0 differ: `virt.*` is renamed to
  `container.*`, new `zpool.query`/`zpool.scrub` models appear, and the TCP
  site is gone. The KB's rule — never gate on version, add signatures rather
  than replace them — applies to API calls too: probe for what exists, do not
  branch on a release string.
- **Confidence.** Data sourced from the platform is *configuration*, not
  inference, and should be marked as such wherever attributions carry
  confidence (#175). "TrueNAS says this dataset belongs to cloud sync task
  `Offsite nightly`" is a different grade of claim from "the process was
  called `rclone`".

---

## 6. Does any of this let us drop container privileges?

Asked directly, so answered directly: **the API retires one permission, not the
core set** — but auditing the list turned up a bigger reduction that has nothing
to do with the API.

| Permission | What it actually serves | Retirable? |
|---|---|---|
| `privileged: true` | blanket — all caps, no seccomp, all devices | **Probably yes.** See below. Biggest single win. |
| `/var/run/docker.sock` | container id → name, image, compose labels | **Yes** — `app.query` replaces it |
| `b *:* rwm` | block device access | **Narrow** to `rw`; `m` (mknod) is unused |
| `CAP_SYS_ADMIN` | `fanotify_init`, `FAN_MARK_FILESYSTEM`, `setns` for nsenter | No |
| `CAP_SYS_RAWIO` | `smartctl` ATA passthrough, `hdparm -y` | No |
| `/dev:/dev` | the device nodes those two open | No |
| `pid: host` | fanotify PIDs resolvable, `/proc/<pid>/*`, `nsenter --target 1` | No |
| `cgroup: host` | non-namespace-relative `/proc/<pid>/cgroup` (#176) | No |
| `/mnt:/mnt:ro` | fanotify marks | No |

### Why the core set cannot go

The two things that need privilege are the two things TrueNAS has no API for:

- **fanotify.** `FAN_MARK_FILESYSTEM` and reading `meta.Pid` require
  `CAP_SYS_ADMIN`, full stop. Nothing in middleware exposes per-file-operation
  events with PIDs.
- **Drive power state.** There is **no power-state API in middleware on either
  train** — I grepped 25.10.6 and 26.0.0-BETA.3 for it. TrueNAS does not read
  power state at all, and when it wants to *set* it, it shells out to `hdparm`
  exactly as we do ([power_management_linux.py][mw-pm]). `smartctl`'s ATA
  passthrough goes through `SG_IO`, which the block layer gates on
  `CAP_SYS_RAWIO`.

Everything else in §2 is *enrichment of records we already have*. None of it
replaces a sensor.

### `privileged: true` looks redundant — and that is the real win

The compose file declares `cap_add`, `device_cgroup_rules` **and**
`privileged: true`. The first two are what a de-privileged container would
need; the third makes them redundant while also granting ~35 capabilities we
never use (`CAP_SYS_MODULE`, `CAP_SYS_BOOT`, `CAP_NET_ADMIN`, `CAP_MAC_ADMIN`, …),
disabling seccomp, and making `/sys` writable.

Two things I checked that would otherwise block dropping it:

- **Docker's default seccomp profile does not stand in the way.** In
  [`moby/profiles/seccomp/default.json`][seccomp], `fanotify_init` and `setns`
  are `SCMP_ACT_ALLOW` gated on `CAP_SYS_ADMIN` — which we declare — and
  `fanotify_mark` and `ioctl` are allowed unconditionally.
- **TrueNAS does not ship AppArmor** (absent from `scale-build/conf/build.manifest`
  and from `src/freenas/`), so the `docker-default` profile — which would deny
  the ptrace access `nsenter` needs against an unconfined PID 1 — is not in play.

`CAP_SYS_PTRACE` should also *not* be needed: `nsenter --target 1` opens
`/proc/1/ns/mnt`, and `ptrace_may_access` short-circuits to allow when the
caller's uid matches the target's — root against root, same user namespace.

**One trap.** `device_cgroup_rules: ['b *:* rwm']` covers **block** devices only.
`/dev/zfs` is a **character** device (misc, major 10), and every `zfs`/`zpool`
call opens it — `nsenter --mount` changes the mount namespace but leaves the
process in our device cgroup. Today `privileged: true` hides this. Dropping it
without adding a character-device rule would break ZFS discovery, the
maintenance sensor and #227 simultaneously. NVMe device nodes are character
devices too.

This is #148 ("Validate the minimal privilege profile for the probe on live
TrueNAS") and it needs a real NAS — I cannot test it from here. Candidate
profile to validate:

```yaml
# privileged: true          # removed
cap_add: [SYS_ADMIN, SYS_RAWIO]
device_cgroup_rules:
  - 'b *:* rw'              # block: smartctl, hdparm  (m/mknod dropped)
  - 'c *:* rw'              # char:  /dev/zfs, nvme    (NEW — was masked by privileged)
pid: host
cgroup: host
```

### Where the middleware client should live

Worth deciding deliberately, because the obvious answer is wrong.

`core` is already unprivileged, has no `USER` directive in its Dockerfile (so it
runs as uid 0), and needs no `pid: host` for `SO_PEERCRED` to resolve — the host
sees the container's host-side pid regardless. So `core` *could* hold the
middleware socket at a cost of zero capabilities, and §2 is all enrichment of
records `core` already owns. Architecturally that reads as the natural home.

**Don't.** `core` is the web-facing component, and its own compose comments note
that auth is **off by default** (`AUTH_USERNAME`/`AUTH_PASSWORD` unset → "the UI
and API are OPEN"). Putting a root-equivalent socket behind an unauthenticated
HTTP surface is a materially worse risk profile than putting it in a process
that is *already* root on the host and has no inbound network beyond a
loopback-bound, API-key-gated debug port.

So: the client lives in the **probe**, where it adds literally zero marginal
privilege, and `core` reads the results over the existing probe API. That also
preserves the boundary the repo already committed to — the probe is the only
component that touches the host.

### Net effect

- `docker.sock` goes away. Container identity comes from `app.query`, which
  also yields a better name than we get today: the probe extracts `container_id`
  from `/proc/<pid>/cgroup` with no socket at all, and `app.query` maps it to the
  app's real name rather than the `ix-<app_name>` compose-project string
  `resolver.go` parses now.
- We add `middlewared.sock`. Being honest: this is **roughly a lateral trade on
  privilege**, not a win. Both sockets are root-equivalent — docker.sock can
  start a privileged container, middlewared.sock has `full_privilege`. The gain
  is that we hold *one* such socket instead of two, and ours is behind a
  read-only allowlist we control (§5).
- The genuine reduction is dropping `privileged: true`, and that was available
  before any of this research. The API work is what makes it worth doing the
  audit now.

---

## 7. What this maps to

Existing issues these findings serve directly:

| Issue | What changes |
|---|---|
| #220 Epic: Sleep advice | §2.8 system dataset, §2.4 unapplied standby setting, §2.3 both become concrete advice |
| #40 Expected wake schedule | §2.2 is the whole feature |
| #183 SMB client address | §3.2 (no config) or §2.7 (richer, opt-in) |
| #77 ZFS advisories | §2.9 `atime` with property *source*, §2.8 dataset placement |
| #17, #20 EPC/APM | §3.3 `openSeaChest --showEPCSettings`, a shipped binary |
| #71 Non-filesystem wake sources | §4 drivetemp, §3.1 zevents |
| #76 Unexplained-wake detector | §4 gives a named hypothesis to test against |
| #180, #182 Non-KB causes | §2.5 attachments give per-system identity the KB cannot |
| #154 Diagnostic bundle | `disk.query`, `systemdataset.config`, `audit.config` are exactly what a support bundle wants |
| #172 KB | §2.9 service→unit table is a ready-made set of `cgroupPath` anchors |
| #148 Minimal privilege profile | §6 — `privileged: true` is redundant, `docker.sock` is retirable, and the char-device rule is a trap to test for |

Suggested order, by value over effort:

1. **`systemdataset.config`** (§2.8) — one call, and it may explain more
   never-sleeping pools than everything else here combined.
2. **`disk.query`** (§2.3, §2.4) — standby settings, free pool membership,
   enclosure slots, and the setting-vs-reality check.
3. **`zpool events`** (§3.1) — no new dependency, strictly better than the
   current polling sensor.
4. **Scheduled-task registry** (§2.2) — names observed maintenance, and is #40.
5. **`core.get_jobs` subscription** (§2.1) — live task feed.
6. **`smbstatus -L`** (§3.2) and **openSeaChest** (§3.3) — both host-only.
7. Investigate §4 with real data before advising anyone about it.

[mw-sock]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/main.py#L1462-L1465
[mw-auth]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/auth.py#L1302-L1339
[mw-origin]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/utils/origin.py
[mw-26-sock]: https://github.com/truenas/middleware/blob/TS-26.0.0-BETA.3/src/middlewared/middlewared/main.py
[goclient]: https://github.com/truenas/api-client-go
[goclient-connect]: https://github.com/truenas/api-client-go/blob/master/client.go
[goclient-auth]: https://github.com/truenas/api-client-go/blob/master/auth.go
[mw-jobs]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/core.py#L84-L121
[mw-scrub]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/pool_scrub.py#L25-L39
[mw-snaptask]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/pool_snapshottask.py
[mw-cloud]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/cloud.py#L50-L80
[mw-rsync]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/rsync_task.py
[mw-cron]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/cronjob.py
[mw-dropsmart]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/alembic/versions/25.10/2025-03-20_11-52_drop_smart.py
[mw-fixsmart]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/alembic/versions/25.10/2025-11-19_14-17_fix_smart_cron.py
[mw-disk]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/disk.py#L35-L78
[mw-pm]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/disk_/power_management_linux.py
[mw-pmwiring]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/disk.py#L183-L239
[mw-attach]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/pool_/dataset_attachments.py
[mw-procs]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/pool_/dataset_processes.py#L118-L200
[mw-auditutils]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/audit/utils.py#L13-L58
[mw-auditapi]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/audit.py#L89-L112
[mw-auditsmb]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/audit/schema/smb.py#L121-L135
[mw-auditfile]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/audit/schema/common.py#L111-L118
[mw-sysds]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/system_dataset/hierarchy.py
[mw-zfsres]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/zfs_resource_crud.py
[mw-app]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/api/v25_10_0/app.py#L47-L132
[mw-services]: https://github.com/truenas/middleware/tree/TS-25.10.6/src/middlewared/middlewared/plugins/service_/services
[mw-ndgraphs]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/reporting/netdata/graphs.py#L40-L66
[mw-ndconf]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/etc_files/netdata/netdata.conf.mako
[mw-zfsevents]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/zfs_/events.py
[mw-scan]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/zfs_/zfs_events.py#L40-L43
[zfs-hdr]: https://github.com/truenas/zfs/blob/TS-25.10.6/include/sys/fs/zfs.h
[mw-smbstatus]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/plugins/smb_/status.py#L53-L115
[sb-manifest]: https://github.com/truenas/scale-build/blob/TS-25.10.6/conf/build.manifest
[smartctl-pm]: https://github.com/smartmontools/smartmontools/blob/RELEASE_7_5/smartmontools/ataprint.cpp#L3413-L3431
[seccomp]: https://github.com/moby/moby/blob/v27.3.1/profiles/seccomp/default.json
[seachest]: https://manpages.debian.org/unstable/openseachest/openSeaChest_PowerControl.8.en.html
[mw-ndstats]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/freenas/usr/lib/netdata/python.d/truenas_disk_stats.chart.py
[mw-modules]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/freenas/usr/lib/modules-load.d/truenas.conf
[mw-ndtemp]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/freenas/usr/lib/netdata/python.d/truenas_disk_temp.chart.py
[mw-temp]: https://github.com/truenas/middleware/blob/TS-25.10.6/src/middlewared/middlewared/utils/disks_/disk_class.py#L339-L347
[kern-drivetemp]: https://github.com/truenas/linux/blob/TS-25.10.5/drivers/hwmon/drivetemp.c
