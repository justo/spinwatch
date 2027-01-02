<a href="../README.md"><img src="images/spinwatch-logo.svg" alt="SpinWatch" width="160"></a>

# Supported TrueNAS releases

The version policy scoping every ticket under #224.

## The window

**TrueNAS 27 is the current target.** SpinWatch supports the previous release,
25.10, and continues to support 25.04 while doing so adds little maintenance
(#486). If compatibility becomes costly, reconsider 25.04 first.

27 is the release numbered 26 until its RC, so "26.0" in dated docs and the
`TS-26.0.0-*` tags in `verifiedIn` and citations mean 27. Those tags are real and
stay. The work to support it, and the RC.1 audit against 25.10.7, live on epic #358.

Document any proposed change to the support window and its reason on the relevant issue.

In the catalog, the floor is `annotations.min_scale_version: 25.04` in `app.yaml`,
applied when #44 submits one. No `max_scale_version` — it would lock users out of
the next stable on the day it ships. The annotation is per app version and gates
install only, not upgrade or version selection.

## What differs across the window

| | 25.04 (N-2) | 25.10 (N-1) | 27 (target) |
|---|---|---|---|
| JSON-RPC `/api/current` | ✅ | ✅ | ✅ |
| Unix socket root auth | ✅ | ✅ | ✅ (refactored, same semantics) |
| `zfs.resource.query` | ❌ new in 25.10 | ✅ | ✅ |
| Loopback TCP site `:6000` | ✅ | ✅ | ❌ removed |
| `virt.*` | ✅ | ✅ | ❌ renamed `container.*` |
| `zpool.query` / `zpool.scrub` | ❌ | ❌ | ✅ new |
| Job a scheduled scrub runs as | `pool.scrub.scrub` | `pool.scrub.scrub` | `zpool.scrub.run` |
| `disk.query` events | ❌ | ❌ | ✅ new |
| REST `/api/v2.0` | ✅ deprecated | ✅ deprecated | ❌ removed |
| SCRAM API-key auth | ❌ | ❌ | ✅ new |
| S.M.A.R.T. service toggle | ✅ | ❌ | ❌ |
| `drivetemp` loaded at boot | ❌ | ✅ | ✅ |
| SMART alert source (`alert/source/smart.py`) | ❌ | ✅ | ✅ |
| Add User has **TrueNAS Access** (a role) | ❌ — Auxiliary Groups | ✅ | not checked |

Citations are in `docs/2026-08-28-truenas-platform-integration-research.md`.
The last four rows were read off the 25.04.2.6 rig (#486, and `smartd` running under
`smartmontools.service` on 2026-11-27). The `drivetemp` and SMART alert rows are why the
NAS-137887 patch targets 25.10 and 27, not 25.04: 25.04 has neither behaviour it stops.
On 27.0.0 both are unchanged from 25.10 (read on the rig 2026-12-10): netdata and the
temperature alert still read every disk every 5 minutes with no standby check, and the
SMART alert still runs `smartctl -x` without `-n standby` every 90 minutes. NAS-142826,
listed in the 27.0.0 notes, fixes error handling in drivetemp's SCSI path, not the reads.
NAS-137887 is still open.

**27.0.1 was re-verified on 2026-12-31 (#488).** It changes one middleware file the
knowledge base cites, `plugins/truesearch.py`, outside the cited lines, and brings kernel
6.18.67, a patched ZFS 2.4.4 and Samba 4.24.10. The live eBPF tests pass, `smbstatus -j`
keeps the session fields the probe reads, and the app connects over SCRAM with capture `ok`.

**25.04 was validated on its rig on 2026-11-22 (#486):** first-run setup in a browser to
a connected dashboard, with a `READONLY_ADMIN` key made through the 25.04 UI, and every per-release middleware,
`smbstatus` and `zfs get` capture re-run, kept as `*-25.04` files only where 25.04 differs.
On 2026-11-23 the attribution paths followed: a cron-fired SMART test is named from the
journal, `zpool events` and the txgs kstat parse as on 25.10, and the knowledge-base
signatures that apply on 25.04 were re-read at `TS-25.04.2.6`. The middlewared
signatures were also matched against its live processes. A read-only key sees the same
jobs as on 25.10 (`read_roles`, `job.py`).

Two consequences:

- **`zfs.resource.query` is 25.10+**, and so is not how datasets are found.
  Decided on #234: the probe reads the host's mount table (`/proc/1/mountinfo`),
  the table `zfs mount` lists, which is the same on every release in the window.
  A feature that wants dataset *properties* (#77) calls `zfs.resource.query` as
  a capability, absent on 25.04.
- **Never build on `127.0.0.1:6000`.** Present on 25.04 and 25.10, removed in 27.
  Only the nginx-fronted `wss://` endpoint spans all three and is reachable from a
  catalog app.

### The API key across an upgrade to 27

A key created on 25.10 keeps working after an in-place upgrade to 27. The probe
reconnected automatically on the 25.10.7 → 25.10.8 → 27.0.0 upgrade (#488)
and on both 27.0.0-RC.1 trials (#353). The
27 migration (`alembic/versions/27.0/…convert-api-keys.py`) derives the SCRAM material
from the stored `$pbkdf2-sha512$500000$…` hash, so the key the probe holds still
works, with the same id, user, role and `expiry`. After the upgrade both PLAIN and SCRAM authenticate with it,
`auto` moves to SCRAM, and the probe reconnects by itself after the reboot.

**The migration revokes any other hash**: a pbkdf2-sha256 key from before 25.04
that was never used on 25.04 or 25.10, which rehash on login. That migration path
was read from source, not run. A revocation simulated with `api_key.revoke` on the
rig showed what follows: on its next login the probe reports `unauthenticated`
("Invalid API key"), the UI goes back to setup's "Key rejected" step, and TrueNAS
raises its own `ApiKeyRevoked` alert naming the reason. A session already open
stays connected until it reconnects, but an upgrade always reboots. The remedy is
a new key. A key the probe has been using on 25.04+ was
already rehashed, so this only reaches someone skipping those releases.

## Probe for what exists

**Detect middleware API support by capability.** Call the method and treat "method not found"
as absence, or read `core.get_methods` once at connect. The recorded capability set
is what the code branches on, and #230 surfaces it on `/info` and `/diagnostics`.

Host binaries carry no version floor. The one there was — OpenZFS ≥ 2.3.0, because
`zfs mount -j` below it returns nothing instead of failing — retired with
`zfs mount -j` (#234).

## Knowledge base lifecycle

AGENTS.md §5 accumulates signatures rather than replacing them. A bounded window
bounds that too: when a train leaves the window, delete its signatures — gated on
the train actually dropping out of support, not on a guess about who still runs it.
The middlewared 25.x `asyncio_loop` shapes retire when 25.04 does.

Removal moves `signatureFingerprint` and triggers a backfill, exactly as addition
does. Intended.

### System → Services recognition

The knowledge base matches processes observed in eBPF activity on monitored ZFS
datasets or in journal lines admitted by the probe's daemon filter.

The table records file-event results from the 25.10.7 and 27.0.0-RC.1 rigs on
2026-11-27, with each service started.

| Services | Recognised as |
|---|---|
| SMB, NFS | `smbd`, kernel `nfsd` (existing entries) |
| FTP | `proftpd` |
| SSH | `sshd` on 25.x; `sshd-session` on 27, where OpenSSH 10 moved logins and SFTP out of `sshd` |
| S3, WebShare (27) | TrueNAS S3 and WebShare process identities |
| iSCSI, NVMe-oF, SNMP, UPS | The rig checks yielded no captured file activity or admitted journal lines. iSCSI on 27.0.0-RC.1 still runs SCST, not LIO |
| S.M.A.R.T. (25.04 only) | Not recognised: `smartd` is a 25.04-only service and the probe's journal filter does not admit it |

## Per-release re-verification

**Trigger:** a new `TS-` tag for a train in the window, or a new stable train (which
also moves the window and makes a retirement pass due). **Owner:** whoever cuts the
next SpinWatch release — a release gate, not background work. **Tracked as:** an
issue per tag.

A pass: re-read every source path cited by an entry whose `verifiedIn` predates the
tag, add signatures where a shape changed, delete any train that left the window,
re-check the table above, run `bun test src/poller/attribution/`. Then run the live
eBPF tests on that release's rig ([how](../src/probe/internal/ebpf/README.md#on-a-real-system)):
a ZFS internal that moved can leave capture `active` with rows missing.
