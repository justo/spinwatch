# Unproven assumptions about the real world

Date: 2026-09-11. The sweep #272 asked for.

Date of the sweep: 2026-09-11. Corrections since are dated inline and in
*What has changed since the sweep* at the end; the ranking and the inventory are
as they were found.

The bar is a claim about **external reality that cannot be checked from inside
this repo**, whose being wrong would change behaviour. Internal invariants a unit
test already proves are out of scope, and so is anything about our own code.

Ranked by **impact × silence**, not by count. An assumption whose wrong answer
degrades to "unknown" or an empty result is worse than one that errors, because
it never produces a bug report. Every row is marked in the code with
`// UNVALIDATED(#N)` naming the issue that owns it.

## The shape of the problem

The probe's entire contract with the host is eleven surfaces (the eleventh,
CHECK POWER MODE, added by #407):

| Surface | Read by | Capture |
|---|---|---|
| `smartctl --json --info` (identity only since #407) | `internal/drives/smartctl.go` | **have one** (rig, #356); row 1 retired |
| SG_IO CHECK POWER MODE, ATA Status Return sense (#407) | `internal/drives/powermode.go` | **have them** for 0xff, 0x81–0x83, 0x00; fixed-format sense owed (#355) |
| `zpool status -LP -t` | `internal/zfs/poolstatus.go` | **have one** (#271), row closed |
| `blkid -o export` | retired in #241 — `disk.query` (#231) | was captured (#271) |
| `/proc/1/mountinfo` (was `zfs mount -j`, #234) | `internal/drives/datasets.go`, `internal/mounttable/` | **have one** (25.10.7 and 27.0.0-RC.1, #234) |
| `journalctl --output json` | `internal/journal/journal.go` | owed |
| `openSeaChest_PowerControl --showEPCSettings` | `internal/drives/epc.go` | **have one** (#270) |
| sysfs, `/proc`, the txgs kstat | `sgmap.go`, `attribution/proc.go`, `txg/kstat.go` | **kstat + cgroup** (#271); sg layout owed by the array |
| `/proc/diskstats` | `internal/diskstats/diskstats.go` | **have one** (#271), unmarked — see below |
| TrueNAS middleware JSON-RPC | `internal/platform/` | **four envelopes** (#271); `api_key.query` owed |
| `zpool events -v` | `internal/zfs/zevents.go` | **have them** (#271, #335) — line shape, every scan class the follower maps, and ring overflow, on zfs 2.3.9 and 2.4.4; row closed |

`/proc/diskstats` (#301) landed after this sweep and is the one row that carries
no `UNVALIDATED` marker: its field offsets are documented kernel ABI, and
`parseDiskstats` reads them off a length check rather than an exact field count,
so a kernel adding columns cannot break it. It has a capture as of 2026-09-20
all the same, being the only sensor that watches the platter.

As of 2026-09-21 seven of ten carry a capture. The rest stay string literals in
their own tests — visibly guesses — until a sample lands. Writing plausible
fixtures for them would close the gap on paper and leave it exactly where it
was: a reconstruction
proves the parser agrees with whoever wrote it, which is the thing #270 found
after two releases of green CI. `docs/CAPTURE-REQUESTS.md` lists what to run on
the NAS for each, and which of them wake a drive.

## The inventory

### 1. smartctl's power-state vocabulary — #275, retired by #407

`drives.spinningStates` was an allowlist of smartctl spellings whose platters turn,
and three places in the repo disagreed about the vocabulary. #407 removed the
question rather than answering it: the probe decodes the CHECK POWER MODE byte
itself, the awake flag lives on each row of that table, and live captures from
two vendors confirmed 0xff reads `ACTIVE or IDLE`. The allowlist and its marker
are gone; what the table still guesses is row 13.

### 2. The `zpool status` config block — #276

`parseVdevs` identifies a leaf by its name being an absolute path, which `-LP`
guarantees for a device that is present. No captured config block exists for a
degraded, resilvering, raidz or spare-in-use pool — the shapes that matter are
exactly the ones never seen. (Partly answered since; see *What has changed since
the sweep*.)

An unmatched row yields no vdev, which downstream reads as "no opinion about this
drive" rather than as a parse failure. The pool's own `state:` line still reports
DEGRADED, so the condition is not silent; it just cannot be attributed.

`parseScanState` already carried this caveat in prose: scrub, resilver and trim
are verified, while `rebuild in progress`, `(initializing)` and
`expansion in progress` are wordings read from OpenZFS source. A running pool
expansion currently reads as an idle pool.

### 3. Pool and dataset discovery — #277

The two most silent failures in the tree.

`blkid` had this problem until #241 deleted it: an empty parse read as "ran,
found no ZFS members", indistinguishable from a misread format. Its replacement,
`disk.query`, refuses the same silence: guid-bearing rows with no pool named fail
the refresh (`ErrPoolsExtraIgnored`) rather than reading as a NAS with no pools.

`zfs mount -j` was worse, because it is JSON: a renamed key does not fail to
unmarshal, it decodes to the zero value. The probe would start, log nothing
unusual, discover no watch paths, and capture no events. Discovery reads the
kernel's mount table instead since #234, pinned by captures from two releases.

`parentDevice` exists twice — Go and TypeScript. Since 2026-11-25 both are tested
against one case list (`src/probe/internal/drives/parent-device-cases.json`),
and its SATA, virtio, NVMe and mmcblk shapes are each observed in a rig capture.

### 4. The journal's field names and daemon filter — #278

`daemonRe` was written from the daemon names we expected TrueNAS to run. It has
never been checked against a journal window spanning a real wake, which is the
only way to find out whether it is too narrow. Too narrow returns an empty list,
which looks exactly like a quiet window.

`journalctl --since/--until` is passed `@<epoch>` bounds, so the host's zone no
longer matters; the zoneless local-time layout it replaced was read in the host's
zone and missed by the UTC offset on any non-UTC NAS. The `@` form was run on
both rigs (non-UTC guests) on 2026-11-07 and returned exactly the records the
local-time bounds did; an unparsable value exits 1.

The field names are settled: `testdata/journalctl/` (2026-10-19, rig, #228)
pins them, and the `@<epoch>` bounds are settled with them. The filter is not.

### 5. TrueNAS middleware response shapes — #279, retired

Modelled from middleware source. The `roles` ejson `{"$set": […]}` wrapper is
this having already been got wrong once — decoding it as a plain `[]string`
yielded an empty list and made every key look under-privileged. The rest of the
shape has had no such correction.

Each failure is a feature switching itself off quietly: no expiry warning (#243's
whole purpose), attachments retired by core as though the operator deleted their
shares, the system-dataset finding gone, every capability marked unavailable.

Settled on the rigs (2026-11-07, both trains, over the probe's own key):
`api_key.query`'s `expires_at` is `{"$date": ms}` or null, and `.system`, `ix-apps`
and `.ix-virt` are hidden from `pool.dataset.attachments`; `ix-applications`, which
only a pre-25.04 migration has, followed on 2026-11-17, with `core.get_methods` on all
three trains: a map keyed by name, filtered to the key's roles, and missing itself on
25.04 (recorded on #279). The 25.04 captures followed on 2026-11-22 (#486), with one
difference: a bare `<pool>/ix-applications` answers there, and is skipped regardless.

### 6. sysfs, `/proc` and the txgs kstat — #280

`/sys/block/<dev>/device/scsi_generic/` and taking its first entry come from a
generic Linux layout, not from this array's HBA. `errNoSGHandle` is a *permanent*
verdict — a layout difference retires EPC for that drive until the probe
restarts.

`parseTxgs` returns nothing at all when `headerIndex` finds a required column
missing. A pool whose kstat we misread is indistinguishable from a pool with no
writes.

### 7. Placement's canonical mountpoints — #281, retired

Observed on 25.04.2.6, 25.10.7 and 27.0.0-RC.1 (`testdata/mountinfo`); the
marker is gone. What follows is the original risk.

`/mnt/.ix-apps` and `/var/db/system` are cited from middleware source and assumed
stable across 25.04, 25.10 and 27. A miss produces no fact and no log line, so
the app's highest-value advisory — this pool can never idle, by construction —
simply never appears.

### 8. Version banners and nsenter diagnostics — #282, retired

Bounded by design: an unparseable banner is a `warn`, never a `fail`. The nsenter
half is not cosmetic — `classifyHostErr` distinguishes "the host lacks this
binary" from "the probe lacks CAP_SYS_ADMIN", which have opposite remediations,
by matching two strings quoted from memory. `hostsim`'s stub reproduces those
strings from the same source, so the integration test proves only that the two
agree with each other.

`parseOpenSeaChestVersion` is anchored since #486: on the full banner the
unanchored scan read the copyright year, `2014`, as the version. Retired.

### 9. The core half — #283

**Retired by #687 on 2026-12-12.** The flush-scoring and tie-break rules below
describe the file-event pipeline. The [live capture queue](CAPTURE-REQUESTS.md#19-ebpf-pool-wake-evidence--649)
tracks the evidence still owed for eBPF wake attribution.

A txg flush is treated as the commit of a write seen on its pool by the flush's
first sample, so the writer is named and the flush marked as its mechanism
(`stages/explain.ts`, #299). An unseen writer sharing that flush — a path no
watch covers — is then blamed on the seen one. Silent: the wake still names
*a* writer, just possibly the wrong one.

A tie is an exact second (`stages/selectPrimary.ts`), though the txg sensor
samples every 5s and zfs status every 15s. A near-tie across those is ranked as
if the second meant something; ties are under-reported, and nothing says so.

The knowledge base is the exception worth noting: its entries are derived from
the TrueNAS source that actually ships (`knowledge/AGENTS.md` is the method).
That is real evidence — better than most of this list — but it is evidence about
what a program *should* report, not what `/proc` on this box does report. #173.

### 10. Txg polling and discovery — #284

If the kstat ring does not outlive the 5s poll under real write load, flushes
are dropped and the wake has no cause. The per-minute `disk.query` with
`extra.pools` (#231) is assumed to be cheap and to touch no drive. If it reads a
parked drive, it can wake the pool without attribution.

The atime walk was assumed to read from ARC. On real drives it did not always, and
it woke a parked pool, so it now runs only while a pool's hard drives are active.
The attachment sweep makes middleware do the same read on every imported pool. That
it wakes drives too is strongly suggested, not proven: eight wakes recorded against
`middlewared` on one NAS have no other explanation found, all on the pool where the
atime walk also missed. It now runs only while every hard drive is active.

### 11. Scan-event detail in the zevent stream — #335

**Closed 2026-10-22.** Every class the follower maps — scrub
start/finish/paused/resume/abort, resilver start/finish, trim
start/finish/suspend/resume/cancel — was captured on the rig on both zfs 2.3.9
(25.10.7) and 2.4.4 (27.0.0-RC.1), with identical class sequences. A resilver has
no abort class: a cancelled rebuild posts `resilver_finish`. Ring overflow was
forced by stalling a reader on a full pipe and posting more events than the ring
holds. It printed `dropped 1 events` when 588 and 774 events had been lost.
zpool's N counts how often the reader lost its place, plus any ereports rate-limited
before they got an eid (`fm.c`), not events lost, so the follower measures the loss
from the eid gap instead. A test now fails if the follower maps
a class no capture contains.

### 12. Transport classification behind an HBA — #355

`drives.Classify` (#356) calls a drive `ata` when sysfs shows vendor `ATA` or a
`vpd_pg89` page, both seen on libata (`testdata/sysfs/ata-ahci`). A SATA drive
behind a SAS HBA's firmware SATL (mpt3sas) is unseen: if it shows neither, it
reads `UNSUPPORTED` and its power state is never read again. Loud, not silent —
the drive says so on the dashboard — but it is every drive on such an array.

`parseStatusReturn` also reads fixed-format registers the way smartctl does
(SAT-3 12.2.2.7). Linux 6.11 libata honours D_SENSE for CK_COND replies,
so an HBA or SATL may send this format. Wrong offsets could silently report
the wrong power state. A fixed-format reply the parser cannot recognise reads
`UNREADABLE`.

### 13. CHECK POWER MODE raw sense bytes — retired (#415)

The probe decodes the CHECK POWER MODE count byte itself (`drives.powerModes`),
using smartctl 7.5's names for the ACS table. Live captures from an HGST and a
Seagate cover 0xff, 0x81, 0x82, 0x83 and 0x00. The ACS table supplies 0x01
STANDBY_Y and 0x80 IDLE. Only 0xff is awake (#416). A byte outside the table,
including the obsolete NV-cache pair 0x40/0x41, reads `UNKNOWN 0x<hex>`, is
never awake and is never tiered.

The captures contain sg_raw’s decoded register values, not a byte dump. None is
owed: wrong offsets would show a wrong or unreadable state on every drive.

### 14. A drive sleeps within the grace after its standby timer — retired (#419)

The timer-reset row (`src/core/server/src/inspection/timerReset.ts`) allows HDD
Standby plus a grace (T/3, clamped to 5–20 min), one poll interval and a minute.
The grace is now a stated tolerance, not an assumption about firmware: it is
generous on purpose, and a model that sleeps later still produces a loud, worded
finding rather than silence. Nothing is left to measure.

### 15. EPC read spacing never holds a drive awake — #422

`EPCCache` (`src/probe/internal/drives/epccache.go`) never reads a drive's EPC
timers twice within twice its standby timer (`readGap`). That timer is the larger of
TrueNAS' HDD Standby and the drive's enabled Standby Z. A retry is never sooner
than an hour (`epcRetryFloor`). Both are margins picked by construction: a read
that restarts the idle timer still leaves the drive a full period to sleep in. If
the timer a drive actually honours is longer than both reported values, the reads
hold it awake. That is **silent**: the drive simply never sleeps and nothing flags
it, so it ranks above the loud rows here.

### 16. Every writable zvol is linked under `/dev/zvol` — #677

`zfs.HasZvols` (`src/probe/internal/zfs/zvols.go`) decides a pool holds zvols from
the links OpenZFS's udev rule makes under `/dev/zvol/<pool>/`. A missing link makes
a pool with zvols read as having none, and core then names file writers for
flushes that may have carried zvol writes. That is **silent**: the System page
simply shows no zvol note.

## What this does not cover

- **#247**: CI builds the images and never boots one, so nothing here is even
  proven to run in the shipped container.
- **#5** and **#30**: the live suite and a real-data DB review, both P1, both
  open since May.
- **#148**: the minimal privilege profile on live TrueNAS.
- **#229**: whether TrueNAS really reads every drive's temperature every five
  minutes with no standby check — "evidence before advice".

All five predate this sweep, already carry `needs:live-validation`, and are the
same shape as everything above.

## What has changed since the sweep

**2026-09-19 — a second capture source exists.** The VM rig (#271) is a TrueNAS
guest over sparse files. It answers *shape* questions for free and on demand —
no wake column, and degraded or resilvering states inducible with `zpool
offline` rather than waited for — and it answers no *value* question at all,
because there is no platter under it. Rows 1 (smartctl's vocabulary), the
sg-handle half of 6, and 10 (timings) stay owed by the array. Everything else on
this list can start on the rig. `docs/CAPTURE-REQUESTS.md` marks the split per
request.

That does not weaken the fixture rule, it sharpens it: a rig fixture is a real
capture of a real shape, and a value read off it — a serial, a model, a rotation
rate — is not evidence of anything. `disk.query` on the rig returns a
structurally correct envelope whose `serial` is `""` and whose `model` is null.
The envelope is worth pinning. Nothing inside it is.

**Row 2 is nearly answered.** A live config block carrying raidz2, a mirrored
`log`, a `cache` and an `AVAIL` spare has been read, so the section headers and
leaf layout are no longer inferred.

**2026-09-21 — the transient states were induced rather than waited for.** Three
GB of incompressible data into the pools, then `zfs_scan_suspend_progress` to
brake a running scan, and every layout #276 called never-seen was captured:
degraded, resilvering, spare-`INUSE` with its three-level `spare-0` nesting,
sequential rebuild, initialize. Raidz expansion, a faulted leaf and a non-zero
counter followed the same day, and row 2 is closed.

It found a third defect, of the same species as the first two — the code was
sure of the question, not the answer. `parseScanState` matched `rebuild in
progress` for a sequential rebuild; OpenZFS 2.3 prints **`resilver (mirror-0) in
progress`** and no rebuild line at all, so every rebuild read as a healing
resilver and the `Rebuild` kind was unreachable. The dedup below it, written to
resolve a double-report that never happens, was dead code.

Finishing it turned up a fourth defect of the same shape. Raidz expansion
reports on its own **`expand:`** key — not `scan:` — and names the vdev it is
growing: `expansion of raidz1-0 in progress`. The documented "expansion in
progress" matched neither, so a running expansion read as an idle pool, exactly
as the row predicted it would. `expand` was also missing from `topLevelKeys`.

Two smaller findings the same captures settled: a leaf mid-resilver carries
**two** parenthesised groups (`(resilvering)  (untrimmed)`) and the #288 split
handles it; and a pool can print **two `scan:` lines at once**, a finished scrub
and a finished rebuild, because a rebuild is scoped to one vdev.

**2026-09-20 — six of the ten surfaces now have a capture.** One rig session
landed `zpool status -LP -t`, `blkid -o export`, `zfs mount -j`, the txgs kstat,
`/proc/diskstats`, `/proc/<pid>/cgroup`, both nsenter diagnostics, `zpool events
-v` and four middleware envelopes, and retired nine of the twenty-five
`UNVALIDATED` markers. What is still owed is what the rig structurally cannot
answer: smartctl's power vocabulary, a journal window spanning a real wake, the
array's own HBA layout, and every timing. Two findings came out of the reading
rather than the parsing, and both were live defects:

- `pool.dataset.attachments` resolves a dataset **name**; the sweep passed the
  mountpoint, which middleware answers `[ENOENT]`. One failed call abandons the
  whole sweep, so the attachments panel could never have populated (#235).
- `detectRuntime` matched the substring `docker` before checking for a systemd
  unit, so `docker.service` and `containerd.service` — the two daemons most
  likely to be writing to a pool — were labelled containers (#280).

Neither is a parser disagreeing with a fixture. Both are what a capture is
*for*: the first real answer disagreed with what the code assumed the question
was.

**The cache-leaf question the last session left open is closed**, and needed no
fixture. `parseVdevs` does emit the cache device, and core dropped it, because
`blkid` gave a cache or spare partition no `LABEL` and so it never became a
`pool_memberships` row. Log devices are labelled and resolve as the members they
are. *Superseded since #231:* `disk.query` names cache and spare members with
their pool (`testdata/midclt/disk-query-pools.json`), so an HDD spare or cache
device is now a member; an SSD cache is still dropped by the rotational filter.

**2026-11-01 — the power state no longer comes from smartctl (#407).** A live
NAS showed the probe's own per-tick `smartctl --info` keeping an HGST pool awake:
its IDENTIFY DEVICE restarts that model's idle timer. The probe now sends one
SG_IO CHECK POWER MODE per drive per tick and decodes it itself, and smartctl
reads identity only, from a cache, and only while the drive reads 0xff. That
retires row 1: 0xff is real on both vendors and smartctl names it `ACTIVE or
IDLE`, and "spinning" is now a flag on the decode table rather than a list of
spellings. The bytes then owed were row 13 (#415), since retired.

## How a row closes

Run the command in `docs/CAPTURE-REQUESTS.md`, send the raw output, derive a
fixture from it by hand — sanitising then, never by running a regex over the raw
sample, because column widths are what these parsers key on. Delete the
`UNVALIDATED` marker. Close the issue.
`scripts/check-validation-markers.sh` fails the build if a marker outlives its
issue, so the two cannot drift.

Until then the marker is the whole deliverable, and that is the point: "we know
this is unproven" is a different state from "we forgot".
