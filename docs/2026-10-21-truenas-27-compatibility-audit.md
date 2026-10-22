# TrueNAS 27 compatibility audit

Date: 2026-10-21. Against **TrueNAS 27.0.0-RC.1** (6 October 2026; GA scheduled for
early December 2026), compared with **25.10.7**. What was released as 27 had been
numbered "26" until RC; every "26.0" in this tree, in `PLATFORM-SUPPORT.md`, and in
code comments means this release.

Goal: SpinWatch runs on both 25.10 and 27. At 27 GA, 27 becomes the target and 25.10
becomes N-1. 25.04 stays supported as N-2 where possible (see `PLATFORM-SUPPORT.md`).

## Method

Evidence comes from three sources:

1. **Live, on both releases at once.** Two dev rigs, one per release, each with the
   same guest config (pools, apps, share, snapshot task, READONLY_ADMIN key), both
   running dev image `sha-ff0f939`. On each rig: every allowlisted method was called
   with the probe's own arguments under the probe's key; `core.get_methods` and
   `core.get_events` were dumped; the host commands in `hostcmd/commands.go` were run.
2. **Middleware source,** `truenas/middleware` at tags `TS-25.10.7` and
   `TS-27.0.0-RC.1`: the API models (`api/v25_10_5` vs `api/v27_0_0`), the plugin
   list, and the service units.
3. **Release notes and the deprecations page** for 27, plus the 26-beta notes they
   reference.

## Result

**Nothing SpinWatch uses today breaks on 27.** The same image deployed to both rigs
behaved the same: it connected over `wss://…/api/current`, passed the privilege check
as READONLY_ADMIN, read pool membership through `disk.query` `extra.pools` (3 pools,
11 members), and registered 11 watch paths. On 27 the key negotiated SCRAM. The work
27 does create is in attribution (new daemons and datasets that touch disks), in
#234's design, and in the upgrade path.

## What was checked and is unchanged

| Surface | 25.10.7 → 27.0.0-RC.1 | Evidence |
|---|---|---|
| Endpoint `/api/current`, `auth.login_ex` with `API_KEY_PLAIN` | works; `mechanism: auto` picks SCRAM on 27 | live |
| All 19 allowlisted methods exist and return the same shape | additive only: `disk.query` +`sed`; `app.query` +`action_required`, +`latest_app_version`; `api_key.query` −`keyhash`, +SCRAM fields (we read only `expires_at`/`revoked`) | live shape diff |
| `rsynctask` / `cloudsync` / `cloud_backup` `path` | kept; read-only `dataset` and `relative_path` added | API models |
| `core.get_events` | identical set | live |
| `zpool status -LP -t` text | byte-identical structure, including `logs` TAB, `(untrimmed)`, `AVAIL` spare | live |
| `zfs mount -j` envelope | `output_version` 0.1, same keys | live |
| `zpool events -v` field layout | same; `history_hostname` now set | live |
| `/proc/spl/kstat/zfs/<pool>/txgs`, `/proc/diskstats` | same columns | live |
| `smbstatus -j` envelope | same keys (Samba 4.22 → 4.24) | live |
| Docker container cgroup | `0::/docker/<id>` (Docker 28.3 → 29.0) | live |
| HDD Standby implementation | `power_management_linux.py` unchanged | source |
| SMART alert poll (90 min) and disk temperature read (#229) | unchanged | source |
| `middlewared` identity | main thread `comm=middlewared`, argv `middlewared`, cgroup `middlewared.service`: the "26.x" shape `middlewared.ts` already carries | live |

Versions: OpenZFS 2.3.9 → **2.4.4**, kernel 6.12 → **6.18**, util-linux 2.38 →
**2.41**, systemd 254 → **257**, Python 3.11 → 3.13. The host's `smartctl` is still
**7.4**, below the 7.5 the bundled binary covers. The OpenZFS ≥ 2.3.0 preflight floor
holds.

## What changed and needs work

### 1. New disk-touching services the knowledge base does not know

These run on a stock 27 install (the first two were running on the rig) and write to
pools:

- **`truenas_zfstierd`**: dataset-tiering daemon. It has its own system dataset,
  `<pool>/.system/truenas_zfstierd`, so it writes to whichever pool holds the system
  dataset.
- **`truesearch`**: file indexer, `<pool>/.system/truesearch`. Gated on a license or
  TrueNAS Connect, and indexes share paths. The notes warn it "can use significant CPU
  and disk I/O". On a box that has it, this is a prime wake cause.
- **`truenas_s3`**: native S3 object service (new plugin `truenas_s3`); bucket data
  lives on pools.
- **`truenas-webshare-auth`** (WebShare): HTTP file sharing over shares.
- **`truenas-discoveryd`** replaces `avahi-daemon`, `nmbd` and `wsdd`. The sharing
  knowledge cites `truenas/avahi`.
- **`libvirtd` + `systemd-machined`**: the `container.*` plugin (LXC on libvirt)
  replaces Incus `virt.*`. `attribution/proc.go` labels a runtime `lxc` on a substring
  of the cgroup path; libvirt's `machine.slice/machine-lxc…scope` naming is unverified.
- **`systemd-journald@netdata`**: netdata logs to its own journal namespace, which a
  plain `journalctl` does not read.

→ #352, the per-release re-verification pass `PLATFORM-SUPPORT.md` requires for a
new `TS-` tag.

### 2. `zfs.resource.query` moved under #234

#234 has not shipped (the method is only allowlisted), but its design must hold on
both releases. On 27:

- `get_source` defaults to **false** (it was true);
- `properties` can be `null`;
- `max_depth` is new;
- a private `exclude_internal_paths` defaults to **true**, which may hide `.system` and
  `ix-apps` datasets;
- `children` is `null` rather than `[]` when not requested;
- roles add `ZFS_RESOURCE_WRITE` as an alternative (no change for READONLY_ADMIN).

**Tested 2026-10-22, same on both releases:** a `get_children` query on a pool hides
`.system/*` and `ix-apps/*`, naming them by path returns them, the filter cannot be
turned off, and `.system` datasets report `mountpoint: legacy` rather than their real
mount path. `max_depth` is EINVAL on 25.10. Design consequences are on #234. → noted on #234.

### 3. The upgrade path: unverified

27's notes describe migrating API keys from before 26 to "the optimized precomputed
format", and the 2FA interval is forced to 30 or 60s on upgrade. Both rigs were fresh
installs. Nobody has shown that a probe key created on 25.10 still authenticates after
an in-place upgrade to 27. If it does not, every user's probe silently drops to
diagnostic mode on the upgrade. That is the silent-failure class `CLAUDE.md` ranks
first. → #353.

### 4. Removed or deprecated in 27, none of it used by SpinWatch

- REST `/api/v2.0`: removed (404). Nothing in this tree calls it.
- `auth.login`, `auth.login_with_api_key`: deprecated, removal 27 or 28 (the docs
  disagree). We use `auth.login_ex`.
- `virt.*` (Incus): removed. `pool.is_upgraded`, `pool.ddt_prefetch`: removed.
  `pool.scrub.run`/`scrub`: deprecated in favour of `zpool.scrub.run`;
  `pool.scrub.query` remains.

## Seen in passing, not caused by 27

- **`smartctl --device=sat` on a SCSI-protocol disk** answers `Device is in SLEEP
  mode, exit(2)` with no serial or model, on both releases. Without `--device=sat` the
  same disk reports its serial. On the rig that is a QEMU `scsi-hd`, so every rig drive
  reads as `SLEEP` with empty identity. Whether a real SAS drive behind an HBA does the
  same is the question for #275, and it would be a permanent false standby. → noted on #275.
- Both rigs show `monitored_devices: 0` on `/info` despite 11 members. Same on both,
  so not 27-related; likely a consequence of the line above.

## Opportunities 27 adds

These are available on 27 only, so each needs the "probe for what exists" fallback:

- `zpool.query`;
- `pool.scan` change events, a push feed for scrub and resilver;
- `disk.query` added/changed/removed events;
- `dataset` on rsync, cloud sync and cloud backup tasks, which saves resolving `path`.

27 also still serves the 25.10 API versions (`/api/v25.10.0` … `v25.10.5`). Pinning
one is a fallback if `/api/current` ever changes a shape we read. This audit found no
such change, so `/api/current` plus capability detection stays the policy.

## Not covered

- Upgrade in place (finding 3).
- Real hardware: SAS, EPC, standby timing, ERC. The rig's disks are virtual.
- The Jira changelog (filter 14697), which the notes call the full list and the forum
  says was incomplete at RC.1.
- 25.04: still supported, but no 25.04 rig exists, so nothing here was checked against it.
