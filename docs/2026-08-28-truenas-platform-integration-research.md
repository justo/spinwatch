# What TrueNAS itself can tell SpinWatch

Research notes, 2026-08-28. Everything here is read out of the source TrueNAS
ships — `truenas/middleware` at `TS-25.10.6` and `TS-26.0.0-BETA.3`,
`truenas/scale-build` at `TS-25.10.6`, `truenas/zfs` at `TS-25.10.6`,
`truenas/linux` at `TS-25.10.5` — not inferred from docs or forum posts. Line
citations are pinned permalinks, same rule as the knowledge base
(`knowledge/AGENTS.md`). The release called 26.0 here was renumbered 27 at its RC
(`docs/PLATFORM-SUPPORT.md`).

The question this answers: **SpinWatch infers almost everything from process
names, paths and argv. What does the platform already know that we are
re-deriving, and what does it know that we cannot derive at all?**

Short answer: a lot, and the way in is cheap.

**Validation pass, 2026-08-29.** The API-key path and the ten calls it depends
on were exercised against a live TrueNAS 25.10.6 system and the responses
checked against what the source predicted. Findings from that run are marked
inline; two of them corrected claims made from source alone (§2.3 `pool`, §3.3
smartctl version). No identifying data from that system is reproduced here —
pool, dataset, app and drive identifiers in this document are placeholders.

---

## 1. The way in: a scoped API key against the middleware API

SpinWatch talks to `middlewared` over its versioned **JSON-RPC 2.0 API**, the
same interface `midclt` and the web UI use, authenticated with a **TrueNAS API
key scoped to `READONLY_ADMIN`**. The key is required — without it the app
cannot discover drives at all (§2.3), so it is a first-run setup step, not an
optional enrichment toggle.

There is an official Go client: [`truenas/api-client-go`][goclient],
LGPL-3.0-or-later, which links cleanly into our GPL-3.0-or-later probe and needs
a `NOTICE` entry. Four dependencies (`gorilla/websocket`, `google/uuid`,
`xdg-go/stringprep`, `golang.org/x/term`). It does calls, jobs and event
subscriptions, and `CallRawContext` returns `json.RawMessage`, so we decode into
our own structs — no generated models to drift against the release.

```go
c, _ := truenas.Connect("wss://host.docker.internal/api/current", &truenas.Options{
    InsecureSkipVerify: true,          // TrueNAS ships a self-signed cert
})
c.LoginWithAPIKey(username, key, nil)  // SCRAM-SHA-512, key never sent in clear
```

### Why a key rather than the Unix socket

`middlewared` also listens on `/var/run/middleware/middlewared.sock` (chmod
`0666`), and authorises from `SO_PEERCRED`: uid 0 with an unset `loginuid`
short-circuits to `auth.authenticate_root` ([auth.py#L1302-1339][mw-auth],
[origin.py][mw-origin]). A privileged container is exactly that shape, so it
would work with no credential at all. That is the documented local-admin channel
— `midclt` has no other mode — and it is genuinely zero-config.

We are not using it, for two reasons.

**1. It is unavailable to catalog apps.** `/var/run/middleware` is on the
restricted-path blocklist in `truenas/apps` ([validations.py][apps-validations]),
enforced on every `host_path` mount by `allowed_fs_host_path_or_raise`, which
resolves symlinks first specifically to prevent bypasses. `/audit` and `/var/db`
are on the same list — no loss there, since we reach those through `audit.query`
and `systemdataset.config` rather than by mounting them. Building on the socket
would make catalog distribution (#44) a permanently second-class path.

**2. The key is the better credential on its merits.**

| | Unix socket | API key |
|---|---|---|
| Privilege | `full_privilege`, unconditionally | whatever roles the key's user has |
| Least privilege possible? | No | **Yes — `READONLY_ADMIN`** |
| Revocable | No (it is uid-based) | Yes (`revoked`) |
| Expiring | No | Yes (`expires_at`) |
| Attributable in the audit log | No — every call is "root" | Yes — the key's own user |
| Works in a catalog app | No | Yes |
| Setup cost | None | One user + one key |

Holding a full-admin session and promising to only read is a worse posture than
holding a credential that *cannot* write. The read-only allowlist (#230) stays
either way, but with a key it is defence in depth rather than the only control.

### `READONLY_ADMIN` covers everything we need

The role is defined as *every* role ending in `_READ`:

```python
ROLES['READONLY_ADMIN'] = Role(includes=[role for role in ROLES if role.endswith('_READ')], builtin=False)
```

and `CRUDService` derives `.query`'s role from `role_prefix` as `<PREFIX>_READ`
([crud_service.py#L116-117][mw-crud]). `READ_RESOURCE_BLACKLIST` excludes
`.create`, `.update` and `.delete`, so the role is structurally incapable of
mutating anything.

| Call | Role |
|---|---|
| `disk.query` | `DISK_READ` |
| `pool.dataset.attachments` | `DATASET_READ` |
| `systemdataset.config` | `POOL_READ` |
| `app.query` | `APPS_READ` |
| `pool.scrub.query` | `POOL_SCRUB_READ` |
| `cronjob.query` | `SYSTEM_CRON_READ` |
| `audit.query` | `SYSTEM_AUDIT_READ` |
| `zfs.resource.query` | `ZFS_RESOURCE_READ` |
| `core.get_jobs` | `no_authz_required` |

**One thing the key cannot do: private methods.**
`_can_call_private_methods` returns `False` for `origin.uid == 33` — www-data,
i.e. everything arriving through nginx, which is the entire network path
([rpc.py#L334-341][mw-privgate]). The gate currently only logs a warning, but it
carries an explicit `# FIXME: Eventually, prohibit this`. Do not design on it.
The only private method in §2 is `smb.status`; §3.2 uses the host `smbstatus`
binary instead, which is now the required approach rather than the preferred one.

**Rate limiting is a non-issue.** It applies only to unauthenticated calls to
`_no_auth_required` methods; `authorize_method_call` returns early for
authenticated sessions with the comment *"Do not rate limit authenticated
users"*.

### Reaching the API from a container

`add_extra_host("host.docker.internal", "host-gateway")` is a first-class call in
the catalog library, with `host-gateway` special-cased
([extra_hosts.py][apps-extrahosts]) and used by dozens of community apps. The
API is then `wss://host.docker.internal/api/current` via the host's nginx.

**Do not build on `127.0.0.1:6000`.** That loopback TCP site exists on 25.04 and
25.10 and is removed in 26.0.

#### There is a shipping precedent

`community/omni-infra-provider-truenas` is a catalog app that does exactly this:

```jinja
{% do c1.add_extra_host("host.docker.internal", "host-gateway") %}
{% do c1.environment.add_env("TRUENAS_HOST", values.omni.truenas.host) %}
{% do c1.environment.add_env("TRUENAS_API_KEY", values.omni.truenas.api_key) %}
{% do c1.environment.add_env("TRUENAS_INSECURE_SKIP_VERIFY", values.omni.truenas.insecure_skip_verify) %}
```

with `questions.yaml` asking for `host` (default `host.docker.internal`),
`api_key` (`private: true`, masked in the UI) and `insecure_skip_verify`
(default `true`). Its own description tells the user to create a dedicated
non-root user and *"Do not use the root user's key"* — we go one better and
specify `READONLY_ADMIN` rather than administrators.

### How a user creates the key

Keys are user-linked (`ApiKeyEntry.username` / `user_identifier`, plus
`expires_at` and `revoked`), and roles reach a user through a **Privilege**,
which attaches roles to *groups* rather than directly to users.

**The important thing is that none of that is required to get started.** The
one-click path — Credentials → API Keys → Add, on the admin account the user
is already logged in as — produces a key that works immediately, and that is
what nearly everyone will do. Demanding a dedicated group, privilege and
service user before the app will run is a setup wall for a monitoring tool. So
SpinWatch **accepts any key that authenticates**, and then *tells the user what
it is holding*:

- the key authenticates → the app works;
- the key is broader than `READONLY_ADMIN` → a dismissible setup notice
  offering the least-privilege recipe, not a block.

The least-privilege recipe, for users who want it:

1. Create a local group, e.g. `spinwatch`.
2. Create a Privilege granting `READONLY_ADMIN` to that group.
3. Create a local user in it — password disabled, no shell.
4. Create an API key naming that user, with an optional expiry.
5. Paste it into SpinWatch.

The key is returned **only at creation** — `api_key.create` returns
`ApiKeyEntryWithKey`, every later read returns only `keyhash` — so the UI shows
it once. Format is `<id>-<secret>` ([authkey.go][goclient-authkey]).

#### Detecting over-privilege: `auth.me`

Validated on a live 25.10.6 system with a key created the one-click way on the
`root` account. `midclt -u ws://localhost/api/current -K '<id>-<secret>' call
disk.query` returns real data, and `auth.me` on that session carries three
independent tells:

```jsonc
{
  "pw_name": "root", "pw_uid": 0, "source": "LOCAL", "local": true,
  "privilege": {
    "roles": { "$set": ["FULL_ADMIN", "READONLY_ADMIN", "DISK_WRITE", /* ~130 more */] },
    "allowlist": [{ "method": "*", "resource": "*" }],
    "web_shell": true,
    "webui_access": true
  },
  "account_attributes": ["LOCAL", "API_KEY", "SYS_ADMIN"]
}
```

Any of `allowlist` containing `{"method":"*","resource":"*"}`, `FULL_ADMIN` in
the role set, or `SYS_ADMIN` in `account_attributes` means the key is a
full-admin key. A properly scoped key has none of them and a role list that is
entirely `*_READ`. That is the check behind the advisory notice (#243), and it
costs one call at setup time.

Two shapes to code against:

- `privilege.roles` is **ejson-wrapped** — the value is
  `{"$set": [...]}`, not a bare array. The Go client's raw path hands this
  through verbatim, so the struct needs the wrapper (or a small unwrapping
  decoder). The same wrapping shows up on timestamps elsewhere in the API as
  `{"$date": 1787994000000}`.
- `auth.me` also returns the entire web-UI preference blob under `attributes`
  — saved dashboard layouts, table column configs, themes, tens of kilobytes
  of it. Decode only the fields above and discard the rest; do not log the
  response.

Steps 1–3 of the recipe are the real friction and are what the first-run setup
page walks the user through, with a copy-pasteable `midclt` snippet for anyone
with shell access.

*(The docs page for the click-path is
`truenas.com/docs/scale/25.10/scaletutorials/toptoolbar/managingapikeys/` — the
URL places it under the top toolbar rather than the Credentials sidebar. I could
not load it from this environment; verify the exact labels before writing them
into our own docs.)*

### What the client does not do: reconnect

The client dials once. On disconnect it broadcasts an error to in-flight calls
and subscriptions go silent, with no exported `Done()`/`Closed()` to select on.
`middlewared` restarts on every system update, so a long-lived `core.get_jobs`
or `zfs.pool.scan` subscription **will** outlive its connection. A supervising
wrapper — periodic `Ping()`, redial, re-subscribe, backoff — is ours to write,
and is the main implementation cost of the transport (#230).

Everything in §2 goes through this API. §3 needs nothing but host binaries we
already run.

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
and the UI in 25.10** ([drop_smart.py][mw-dropsmart], a 25.10 migration; corrected
2026-11-27, after `smartd` was seen running on the 25.04.2.6 rig) and migrated self-tests
to plain cron entries running `midclt call disk.smart_test`
([fix_smart_cron.py][mw-fixsmart]). So on 25.10+ there is no `smartd`, our
journal-based `smartd` cause cannot fire, and the real signal is a cron job
whose `command` string names itself.

Confirmed live on 25.10.6. `cronjob.query` returned exactly the migrated
entries, command strings intact:

```jsonc
{"command": "midclt call disk.smart_test SHORT '[\"*\"]'",
 "description": "S.M.A.R.T. Test: Weekly",
 "user": "root", "enabled": false,
 "schedule": {"minute": "00", "hour": "2", "dom": "*", "month": "*", "dow": "4"}}
{"command": "midclt call disk.smart_test LONG '[\"*\"]'",
 "description": "S.M.A.R.T. Test: Alternate weeks with SCRUB",
 "user": "root", "enabled": false,
 "schedule": {"minute": "00", "hour": "3", "dom": "7,21", "month": "*", "dow": "*"}}
```

So `command =~ /disk\.smart_test\s+(SHORT|LONG|CONVEYANCE|OFFLINE)/` is a
reliable detector, and `description` is already a display string. Note both
were `enabled: false` on that system — the 25.04 migration preserves whatever
state the old SMART tasks were in, so **`enabled` must be honoured** or we will
predict wakes that never happen.

**Schedule fields are strings and are not normalised.** Across scrub, snapshot
and cron tasks on one system: `"minute": "00"` and `"minute": "0"` both appear,
`dom` can be a list (`"7,21"`, `"14,28"`), and `dow` is sometimes numeric with
Sunday as `"7"` (`pool.scrub.query`) and sometimes a name (`"mon"`, `"tue"` on
`pool.snapshottask.query`). Anything that turns these into a "next run" needs a
real cron parser, not `parseInt`. Snapshot tasks additionally return
`state.datetime` as ejson `{"$date": <epoch ms>}`.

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

Both fields come back as **strings**, and they mix numbers with sentinels: a
live 25.10.6 system returned `"hddstandby": "30"` / `"advpowermgmt": "1"` for
its spinning disks and `"hddstandby": "ALWAYS ON"` / `"advpowermgmt":
"DISABLED"` for every SSD. Parse defensively — this is not an integer field
with a magic zero.

Knowing the configured timer also unlocks a genuinely better analysis than
"here is what woke it". The timer is drive-side and resets on every I/O, so a
drive with `hddstandby=30` needs *thirty consecutive quiet minutes*. SpinWatch
already has the full I/O timeline. It can therefore say: **"this drive needs a
30-minute quiet gap; your longest gap in the last 24h was 11 minutes, bounded
by `middlewared` at :07 and :18"** — which is a much more actionable statement
than a list of wake causes.

**`pool` replaces `blkid` — but it is not free, and not on by default.**
We run `blkid` at startup for this, and the requirements doc notes it
"raw-probes every block device… and can wake or hold awake standby drives",
which is why it is startup-only and why pool changes need a restart.

⚠️ **Verified against a live 25.10.6 system: a plain `disk.query` returns
`"pool": null` for every disk, including pool members.** The field is gated on
an extra ([disk.py#L96-129][mw-disk-ctx]):

```python
'pools': extra.get('pools', False),
...
if context['pools']:
    context['boot_pool_disks'] = await self.middleware.call('boot.get_disks')
    for pool in await self.middleware.call('zfs.pool.query'):
        topology = await self.middleware.call('pool.transform_topology_lightweight', pool['groups'])
        for vdev in await self.middleware.call('pool.flatten_topology', topology):
            if vdev['type'] == 'DISK':
                context['zfs_guid_to_pool'][vdev['guid']] = pool['name']
```

So the call is `disk.query [] {"extra": {"pools": true}}`. Still **zero device
I/O** — the whole path is middleware-internal — so the headline claim holds:
`blkid`'s raw block-device probing goes away. But it walks every pool's topology
per call, so it wants caching rather than a per-tick call. 26.0 additionally
emits `disk.query` `ADDED`/`CHANGED`/`REMOVED` events, which is the natural
invalidation signal.

`zfs_guid` **is** returned without the extra, and is exactly the key that
mapping is built on — so a cheaper path exists if the topology walk proves too
costly: read `zfs_guid` per disk and resolve guid → pool from a separately
cached topology.

Since SpinWatch is TrueNAS-only, this can be a straight **replacement** rather
than a fallback chain — `blkid` earns its keep only on 24.10, which predates the
JSON-RPC endpoint. Whether to keep that path at all is a support-window
decision, not an architectural one. What must survive either way is the
distinction `DiscoverPools` already draws between "the lookup failed" and "no
ZFS members exist": those have opposite remediations, and collapsing them was
called out as a hazard when that code was written.

`enclosure.slot` is a smaller but real UX win: "Bay 7" instead of `/dev/sdg` —
but it came back `null` for every disk on the validation system, which has no
expander. It is a bonus on hardware that has one, not something the UI can
assume; plan a device-name fallback.

Everything else on that system matched: `serial`, `model`, `size`,
`rotationrate`, `type`, `bus`, `devname`, `hddstandby` and `advpowermgmt` are
all present with no extras.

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
"smbd is a Samba daemon" but "this path is SMB share `Shared`, cloud sync task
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
`/mnt/tank/shared/foo.dat`" into "**the client at 192.0.2.50, as user `alice`,
opened `/mnt/tank/shared/foo.dat`**" — issue #183, answered exactly.

For `services: ['MIDDLEWARE']`, it is a log of every API call with its caller —
attribution for `middlewared`'s own wakes, which today get the generic "this is
normal on any TrueNAS system" advice.

Caveat: SMB auditing is **opt-in per share**. `audit.config.enabled_services.SMB`
lists which shares have it on. Treat this as a "if you turn this on, SpinWatch
can tell you more" capability, not a baseline. §3.2 is the always-available
version.

Live check on a 25.10.6 system with SMB running and shares in use:

```json
"enabled_services": {"MIDDLEWARE": [], "SMB": [], "SUDO": []}
```

Empty across the board — nothing had ever been switched on. That is the default
and almost certainly the common case, which settles the priority order: §3.2
(`smbstatus`) is the implementation, `audit.query` is the opt-in upgrade we
*advertise* from the UI ("turn on auditing for this share and SpinWatch can
name the client"), not something to build the SMB story on.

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

The live system was the **good** case, which is just as useful to have seen:

```json
{"pool": "freenas-boot", "basename": "freenas-boot/.system", "path": "/var/db/system"}
```

So the check is genuinely a one-liner — compare `pool` against the monitored
pool set — and it has to produce a clean "this is fine" verdict, not only a
warning. `pool` is the boot pool's name when the system dataset sits there, so
the comparison is against monitored data pools rather than against any
hardcoded `freenas-boot` string; a user who has renamed or replaced the boot
pool still gets the right answer.

### 2.9 Smaller things

- **`zfs.resource.query`** (new in 25.10) returns dataset properties with
  values, raw values and *source* — including `atime`, `sync`, `recordsize`,
  `readonly`, `mounted`, `mountpoint` ([zfs_resource_crud.py][mw-zfsres]).
  `atime` feeds #77. It would also let dataset discovery stop depending on
  `zfs mount -j`, which is the sole reason preflight demands zfs ≥ 2.3.0.
- **`app.query`** maps a container id → app name, `service_name`, `image`, and
  `volume_mounts` with host `source` paths ([app.py#L47-132][mw-app]). The
  probe already reports `container_id`; this names the app the way the TrueNAS
  UI does, without parsing compose labels. Confirmed live: each app carries
  `active_workloads.container_details[]` with the full 64-char container id,
  `service_name`, `image`, `state`, and every mount as
  `{source, destination, mode, type}` — enough to attribute a wake to *"app
  `foo`, container `bar`, via its `/mnt/pool1/shared` bind"* with no compose
  parsing at all. ⚠️ **Always pass a `select`.** An unfiltered `app.query`
  embeds each app's full catalog metadata and rendered README in `notes` /
  `metadata`; on a system with seven apps installed that was megabytes of
  response, enough to OOM a naive consumer. `{"select": ["name", "state",
  "active_workloads"]}` returns kilobytes.
- **`service.query`** plus the service→unit table
  (`cifs`→`smbd`, `nfs`→`nfs-server`, `ftp`→`proftpd`, `mdns`→`avahi-daemon`,
  `idmap`→`winbind`, `netbios`→`nmbd`, `iscsitarget`→`scst`, `ups`→`nut-monitor`,
  `wsdd`→`wsdd`, `snmp`→`snmpd`, … [services/*.py][mw-services]) tells us which
  services are *enabled*, and gives a ready-made set of `cgroupPath` anchors
  for KB entries. On the live system, six of the eight services were
  `{"enable": false, "state": "STOPPED"}` — only SMB and SSH were up. That is
  the ordinary shape of a home NAS, and it means one cheap call prunes most of
  the candidate-cause list before we ever look at a process: an NFS or iSCSI
  attribution on that box would be a bug, not a finding.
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
route because they involve no new dependency and no credential at all.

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
Confirmed present on a live 25.10.6 install at
`/usr/bin/openSeaChest_PowerControl`, version **3.4.0-6_2_0**, build date
2024-06-09 — the stock Debian package, NVMe-enabled. `smbstatus` (§3.2) is at
`/usr/bin/smbstatus` on the same system; `zfs` is 2.3.4-1, comfortably past the
2.3.0 that `zfs mount -j` needs; and `drivetemp` was loaded (§4).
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
6. **It would be a host-version dependency in place of a pinned one.** The
   live system carries `smartctl 7.4 2023-08-01 r5530 … (local build)` — a
   *local build*, and a minor version behind the 7.5 whose `powername` table
   point 4 relies on. That is the argument in miniature: the host's smartctl is
   whatever the image happened to ship, our bundled one is pinned and known.
   TrueNAS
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
  ([modules-load.d/truenas.conf][mw-modules]). Confirmed loaded on the live
  25.10.6 system, with `netdata` reported `active` by systemd — so both halves
  of this mechanism are running by default on a stock install, nobody opted in.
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
  portability hedge. **The API key is required, not optional** — once `blkid` is
  gone (§2.3) there is no drive discovery without it, so an absent or rejected
  key is a first-run/blocked state with a setup page, not a degraded mode.
  What must still degrade gracefully is *transient* failure: `middlewared`
  restarts on every system update, so a dropped connection is a normal event to
  reconnect through, never a reason to discard a working configuration. Where a
  fallback is deliberately dropped, the *failure* must still be legible: no
  silent empty dashboard.
- **The support window is current stable + one back** — 25.10 target, 25.04
  behind it, 26.0 designed in from the start. `zfs.resource.query` is 25.10+ and
  the loopback TCP site is gone in 26.0, so the window is not academic. Probe
  for what exists; never branch on a release string.
- **Do not put middleware on the wake path's critical section.** These are
  enrichment sources. A slow or wedged `middlewared` must degrade attribution,
  never delay or drop a wake record — the same contract `/events/query` already
  has.
- **Scope the credential, then police it anyway.** `READONLY_ADMIN` already makes
  mutation structurally impossible, but the wrapper still wants an explicit,
  tested call allowlist — it documents intent, catches a mis-scoped key early,
  and its test should also assert no `private=True` method is ever listed. Same
  pattern as `hostcmd`'s boundary test for `os/exec`.
- **The key is a secret.** Never logged, masked in `/diagnostics` and in any
  support bundle (#154), never returned by an API read. Note the exported
  database already counts as a credential (`docs/AUTH.md`); the TrueNAS key
  raises the stakes on that, and the maintenance endpoints stop being reachable
  without auth (#243).
- **Auth is mandatory.** Holding a platform credential settles the question
  `docs/AUTH.md` left open: the "runs open when unconfigured" mode is removed
  (#243).
- **Version spread.** The three trains in the window differ: `zfs.resource.query`
  arrives in 25.10; 26.0 renames `virt.*` to `container.*`, adds
  `zpool.query`/`zpool.scrub`, and removes the loopback TCP site. The KB's rule
  — add signatures rather than replace them — applies to API calls too, with a
  retirement step when a train leaves the window.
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
| `/var/run/docker.sock` | container id → name, image, compose labels | **Yes** — `app.query` replaces it, and nothing takes its place |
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

With a network API key rather than a socket, this is no longer a privilege
question — neither container needs anything extra to make an outbound HTTPS
connection. It is now a question of where the credential lives and who holds the
platform state.

**The client stays in the probe**, and `core` reads results over the existing
probe API. That preserves the boundary the repo already committed to — the probe
is the only component that touches the host — and keeps drive discovery,
which now depends on `disk.query`, in the component that owns discovery.

But the key is *entered* in `core`'s UI, so `core` unavoidably handles it. That
is acceptable precisely because it is `READONLY_ADMIN` and not a full-admin
socket — one of the concrete payoffs of §1's choice. The flow is: `core` stores
the key (it already owns config and SQLite), pushes it to the probe over the
probe's UDS API, and re-pushes on probe reconnect. **No container restart is
needed to apply a new key**, which matters because a self-restart is unreliable
and a TrueNAS app redeploy is a manual user action.

`core`'s own auth is **off by default** today (`AUTH_USERNAME`/`AUTH_PASSWORD`
unset → "the UI and API are OPEN"), which would put a setup page accepting a
TrueNAS credential on an unauthenticated surface. That is resolved rather than
mitigated: **the unauthenticated mode is being removed**, and first-run setup
creates a SpinWatch admin account before it will accept the key (#243). Storing a
platform credential is what makes mandatory auth obviously correct.

### Net effect

- `docker.sock` goes away. Container identity comes from `app.query`, which
  also yields a better name than we get today: the probe extracts `container_id`
  from `/proc/<pid>/cgroup` with no socket at all, and `app.query` maps it to the
  app's real name rather than the `ix-<app_name>` compose-project string
  `resolver.go` parses now.
- **Nothing replaces it.** An earlier draft of this section had us trading
  `docker.sock` for `middlewared.sock` and called that roughly lateral, since
  both are root-equivalent. With a scoped API key over the network there is no
  second socket at all: `docker.sock` is a net removal, and the credential that
  replaces its function cannot write anything.
- The genuine reduction is dropping `privileged: true`, and that was available
  before any of this research. The API work is what makes it worth doing the
  audit now.

---

## 7. The work

Ticketed as **#224 — Epic: TrueNAS platform integration**, phased.

### Phase 0 — Foundations
| | |
|---|---|
| #233 | Version support policy: current stable + one back, 26.0 designed in |
| #230 | Probe transport: middleware client, read-only allowlist, reconnect supervisor |
| #242 | API key as the required platform credential |
| #243 | First-run setup: admin account + TrueNAS key; auth becomes mandatory |

### Phase 1 — Answers we cannot give today
| | |
|---|---|
| #225 | System dataset on a monitored pool → that pool can never sleep **(P1)** |
| #226 | Detect an `hddstandby` configured but never applied |
| #238 | Read the drive's real EPC timers with openSeaChest |
| #235 | Ingest `pool.dataset.attachments` |
| #229 | Investigate the netdata/`drivetemp` 5-minute poll — evidence before advice |

### Phase 2 — Replace inferred data with platform data
| | |
|---|---|
| #231 | `disk.query` replaces startup-only `blkid` |
| #232 | `app.query` replaces docker.sock |
| #236 | Scheduled-task registry — a per-pool wake calendar |
| #237 | `core.get_jobs` subscription — live task feed |
| #234 | `zfs.resource.query` replaces `zfs mount -j` — 25.10+ only, deferred |

### Phase 3 — Better event sources
| | |
|---|---|
| #227 | Kernel zevent stream instead of polling `zpool status` |
| #239 | `smbstatus -j -L` at wake time for SMB client identity |
| #240 | `/proc/diskstats` read-vs-write split |
| #228 | The `smartd` journal cause cannot fire on any supported release |

### Phase 4 — Take the privileges back
| | |
|---|---|
| #148 | Drop `privileged: true`; validate the minimal profile on live hardware |
| #241 | Delete the code the platform supersedes — runs last, gated on validation |
| #44 | Catalog submission — blocked on the restricted-path constraint (§1) |

### Phase 5 — Surface it
#220 sleep advice · #40 expected wake schedule · #183 SMB client address ·
#77 ZFS advisories · #20 EPC timers · #182 / #180 non-file causes carry guidance ·
#175 confidence grade for platform-sourced data · #76 unexplained-wake detector

### Closed by this research
| | |
|---|---|
| #54, #57 | Rules engine + its settings UI — TrueNAS supplies per-system identity authoritatively |
| #71 | Broaden wake attribution — fully re-ticketed into #227 / #229 / #240 |
| #147, #56 | nsenter migration and provenance schema — both already done, never closed |

### Parked
**hdddb vs. openSeaChest** — if real EPC timers are readable per drive with a
shipped host binary, how much is the static community drive database (#17, #18,
#10) still worth? Deliberately unanswered.
