# eBPF capture for disk wake attribution

2026-12-07 · Source inventory at `2870a43`.

SpinWatch will use ZFS events to name the first read miss or write flush in a
pool's wake window. It will also show which processes issued misses or had
writes flushed while the pool was awake. A NAS capture gates per-drive wake
timing and passthrough command attribution. Once the replacement passes the
release matrix and NAS read and write cases, make it the default and retire
fanotify in the same change.

## Rig evidence

| TrueNAS | Kernel / OpenZFS | Rename hook | Cold 64 MiB read |
|---|---|---|---|
| 25.04.2.6 | 6.12.15 / 2.3.0 | `zpl_rename2` | 512 miss records, 84 in the caller and 428 in `z_rd_int`. The first miss was in the caller. |
| 25.10.7 | 6.12.105 / 2.3.9 | `zpl_rename` | 512 in the caller. |
| 27.0.0-RC.1 | 6.18.52 / 2.4.4 | `zpl_rename` | 512 in the caller. `zpl_page_mkwrite` was available on this release. |

The cilium/ebpf prototype loaded inside the deployed probe container on all
three releases with its existing capabilities and default seccomp. Hook surveys
found the ZFS symbols and block/SCSI tracepoints. Kernel BTF was available on
all three. ZFS module BTF was absent. The exec tracepoint saw all 200
short-lived test processes on each release. The prototype's scratch read
overlapped its miss-map key, so use the cold-read totals as evidence and verify
row-level grouping with the production collector. TrueNAS catalog validation
also accepts BPF/PERFMON, and Netdata uses the same SYS_ADMIN, host PID and
unconfined AppArmor settings as the current probe.

On the 25.10 rig, warm walks and a warm file read produced zero `zio_read`
records after filtering embedded blocks. Cold `find` and `du` produced 2,310
each. Cold `stat` produced 5–6 per process, with zero fanotify events even
with `FAN_ONDIR`. In a separate streaming-read run, fanotify put 13,000 entries
through a 10,000-entry ring in 3.8 s. Its effective lookback under sustained I/O
was about a second against a ±90 s query.

| 25.10 warm-cache workload | Added wall time against no capture |
|---|---|
| Directory walks with `FAN_ONDIR` | +51–69%, and +104% on small-buffer `getdents`. Four parallel walks overflowed the kernel queue once. |
| Directory walks with the current fanotify mask | +0.7–1.9%. Fanotify added +5.2% on the separate walk with streaming reads. |
| Directory walks with the full ZPL bpftrace stand-in | +4–6%. |
| Directory walks after dropping `getattr`, `lookup` and `iterate` | +0.3–2%. Cached 4 KiB reads added about +5% in the same hook-set benchmark. Filtering out 4 KiB reads in the full hook set cut the overhead to +2.7%. |

At about 27,000 direct 4 KiB reads per second, the `block_rq_issue` stand-in
added +2.6% wall time when counting and +1.7% when filtered out. The rigs use
virtual disks. Justo's NAS will supply the physical wake, spin-up and idle-timer
observations.

The loader's interleaved 25.10 run added 0.3–0.7% median wall time on the warm
directory walks and 12.4% on 4 KiB writes. On the small writes, completed bytes
added 15.0 percentage points over the base median and exact TXG writers added
17.9 points. Keep both optional units disabled by default. The deployed app
stayed up throughout this benchmark, and the baseline drifted between rounds.
An end-to-end comparison of either backend running alone remains open.

## What's replaced in P4

Paths and lines identify the current code. Remove the superseded paths and
their callers when the replacement takes over.

| Current mechanism | P4 deletion or change | Source |
|---|---|---|
| Fanotify event FDs, receive-time stamps, duplicate throttle and 10,000-entry ring. Queue overflow and ring eviction both discard evidence. | Remove the fanotify reader, ring, capacity setting and file-event routes. Remove the in-flight per-second coalescer if it lands. | `src/probe/cmd/config.go:10`, `src/probe/internal/events/capture/fanotify_linux.go:106`, `:181`, `:269`, `src/probe/internal/events/buffer.go:54`, `src/probe/openapi.yaml:146`, `:246`, `src/probe/internal/events/capture/coalesce.go:5` (in flight) |
| FD mount IDs and namespace translation locate paths. Watch grants and bind mounts make them reachable. Core scopes events by watch path and resolves datasets by longest path prefix. | Remove file FD translation, attribution-only mounts, watch grants and their alerts. Use host mount discovery and HDD-pool allowlists. Keep API authentication. | `src/probe/internal/events/capture/fanotify_linux.go:231`, `src/probe/internal/events/capture/nspath.go:62`, `src/probe/internal/events/capture/access.go:32`, `src/probe/internal/server/events.go:51`, `src/core/server/src/poller/loop/attribution-sources.ts:51`, `src/core/server/src/poller/attribution/dataset.ts:1` |
| A 10 s PID cache reads `/proc` for identity and rechecks comm on hits. Short-lived tasks can lose labels and reuse of the same PID and comm can inherit metadata. | Remove per-event lookup and PID-only caching. Keep container naming, secret masking and KB matching. | `src/probe/internal/events/attribution/attribution.go:82`, `:108`, `src/probe/internal/events/attribution/cache.go:8`, `src/probe/internal/events/capture/fanotify_linux.go:284` |
| Core asks for ±90 s around wake detection, then scores file groups by proximity, a write bonus and dataset match. | Remove the file window, its settings, scoring and superseded ranking. Keep maintenance, journal and snapshot context. | `src/core/server/src/db/schema.sql:354`, `src/core/server/src/poller/loop/index.ts:866`, `src/core/server/src/poller/attribution/stages/score.ts:22`, `src/core/server/src/poller/attribution/stages/selectPrimary.ts:24` |
| The 5 s kstat sampler dates flushes at sample time. `flushExplainers` credits writers active early enough on the same pool. | Remove the time-based writer heuristic. Keep kstats to confirm writes by TXG ID. | `src/probe/internal/txg/sensor.go:12`, `:71`, `src/core/server/src/poller/attribution/causes/txg.ts:15`, `src/core/server/src/poller/attribution/stages/explain.ts:7`, `:22` |
| Wake time follows core's poll tick. Same-pool members group by tick or a recent wake with a peer still awake. | Base the attribution window on probe power timestamps. Use P3 request timestamps for validated per-drive onset. Keep power polling and pool wake grouping. | `src/probe/internal/server/drives.go:107`, `src/core/server/src/poller/loop/index.ts:689`, `:763`, `:840` |
| Zero diskstats movement suggests a command wake. A long quiet stretch suggests a timer reset. Sessions estimate activity from drained file events. | Use observed commands where P3 proves the issuer and the effect. Feed activity from eBPF. Keep diskstats and quiet-stretch diagnostics for their independent uses. | `src/core/server/src/poller/loop/disk-io.ts:54`, `src/core/server/src/inspection/index.ts:912`, `src/core/server/src/inspection/quietStretch.ts:73`, `src/core/server/src/poller/alerts/rules/timerReset.ts:30`, `src/core/server/src/poller/sessions.ts:136` |

## Accuracy improvements

| Improvement | Phase and result |
|---|---|
| 1. First read miss | P1 captures non-embedded `zio_read` by pool and process. P2 can name the first eligible reader in the wake window. |
| 2. Cached reads out of wake candidates | P2 uses misses for read causes. Cached ZPL reads still contribute to process activity. |
| 3. Exact TXG writers | P1 captures sync starts and observed writer membership by assigned TXG. P2 names a write-bearing flush and its verified contributors. |
| 4. Identity at the event | P1 captures process lifetime, comm and cgroup in kernel. P2 uses them for wakes and sessions, including short-lived processes. |
| 5. Keep-awake contributors | P2 shows identities with misses or writes flushed during the pool's awake span. |
| 6. Millisecond onset and spin-up | P3 adds first request onset and issue-to-completion latency per drive on validated paths. |
| 7. Passthrough command attribution | P3 gives Events and Sleep Inspection the observed command and its issuer on validated paths. |

## P1 · Kernel sensors and probe API

Keep the hooks attached continuously so activity is visible before and after
the wake. Filter in kernel to monitored HDD pools and their ZFS datasets. Go
converts the major and minor from PID 1 mountinfo to the kernel's `s_dev`
encoding for the allowlist and resolves dataset names at drain time. It also loads pool name filters and keeps pool
IDs unique for the collector's lifetime.

| Stream | Hook and aggregation |
|---|---|
| File activity | `zpl_iter_read` and `zpl_iter_write`, plus create, mkdir, unlink, rmdir, rename, setattr, link and symlink. Optional hooks cover `user.*` and `trusted.*` xattrs, POSIX and NFSv4 ACLs, fallocate, FICLONE/FICLONERANGE and `copy_file_range`. Aggregate by process, dataset and `read` or `write`; Go maps each watched `s_dev` to a dataset ID it never reuses. Metadata writes count as `write`. `zpl_page_mkwrite` extends activity where available and verified. |
| Read misses | `zio_read`, skipping embedded block pointers. Count by process and pool. A miss identifies a ZFS pool and goes to its vdevs. On a pool with an SSD cache or special vdev, that need not be a spinning disk. |
| TXG syncs | `spa_sync` records the start by pool and TXG ID. |
| TXG writers | A per-thread stash entry opened at every watched ZPL entry that has a return probe (reads included: atime) carries the dataset ID. `dmu_tx_commit` fills exact commit counts across a 64-ID window starting at the first observed TXG. The paired return deletes the entry and credits only the recorded TXGs of a successful call. Aggregate by process, dataset and TXG. Go resolves the pool, marks rows verified per pool, and disables this optional stream if a pool's IDs diverge from nearby `spa_sync` TXGs. |
| Completed bytes | Experimental loader capability from `zpl_iter_read` and `zpl_iter_write` return probes paired through the thread stash. Count positive return values, including short I/O, and account for missed returns as drops. The capability exceeded the 1–2 point overhead gate on 4 KiB I/O. Byte totals cover completed logical I/O through these hooks. |
| Exec | `sched_process_exec` records bounded argv (256 B; a cut-off last argument is dropped before masking) by TGID and leader start time. Go applies the existing `secretmask` rules before serving it for KB matching. |

Capture TGID, leader start time and comm with each process key, and cgroup ID
in the value. Resolve containers at drain using existing naming. Verify the
process lifetime and event cgroup before using `/proc` to label a container. Keep the event comm for an exited
process, with masked exec argv when available. Keep TGID and start time out of
the durable display identity hash so repeated invocations can share a label.

C filters, counts and timestamps. Go rotates the double-buffered maps about
once per second, drains the retired maps and reads loss counters. Retain
per-hook call counts for diagnostics. Convert event times to integer wall-clock
milliseconds at drain. Each activity row claims only the seconds of its first and last event
(`ebpf.Seconds`), never the seconds between. A drain is about a second long, so
there rarely are any.

Serve authenticated `GET /io/query` (`from`, `to`) and `GET /io/drain`
(`since_seq`) over one bounded buffer of drained rows. Follow the existing
`/events/query` and `/events/drain` patterns. Retain enough data for the longest
supported poll interval with margin. The feed carries `next_seq`, `dropped`,
the retained time range, and capture gaps. A drain signals `cursor_reset`
when the caller's cursor is outside the retained sequence. Rows carry the
resolved pool or dataset and process identity. Drive `checked_at` uses the
CHECK POWER MODE submission time for standby and reply time for awake. Report the
backend, attach verdict, missing optional hooks and failure reason under
`/info.capture`. [Probe API](../src/probe/openapi.yaml)

Gaps are inclusive and can name the affected stream. An unscoped gap applies
to the whole feed. Adding or removing a pool affects that pool alone, as does a
pool that cannot be classified, such as one TrueNAS does not report. A new
dataset or a reused device number affects only activity and writer coverage
on the affected pools. A plain unmount costs no coverage. The common watermark
still bounds wake queries. A read-miss or sync gap can change which operation
came first. An exec gap limits command enrichment. A writer gap can leave the
flush observable while the contributor set remains incomplete.

Load the C programs with cilium/ebpf and CO-RE. `file.f_inode` moved from byte
40 to byte 32 on 27, so resolve kernel fields with BTF. Check ZFS hook arguments
and raw layouts against the matching builds, including `spa_name` at offset 0,
`blk_prop` at byte 48 with embedded bit 39, `dmu_tx.tx_objset` and `tx_txg`, and
`zfsvfs.z_os`. Attach the first available rename variant. Check loader decoding
without reading pool data and confirm a watched activity row or the latest ZPL
device sample against host mountinfo. A quiet system leaves that runtime check
pending.

The optional units start off. Each return hook requests 256 in-flight slots
through tracefs, using a detached mount if needed. The loader reports the
mechanism and capacity, including when it uses the kernel default. The same
return path separates successful TXG writers from failed calls that still
commit, such as removing a non-empty directory.

Generate objects with `task probe:bpf-generate` using clang-16 and libbpf-dev
1.1.2 in the pinned Bookworm toolchain. Check in generated `bpf2go` artifacts so
release builds need only Go. The package README documents hook arguments, raw
offset derivation, exact toolchain versions and self-checks. Add a short Key files
row in the probe agent guide pointing to the README and this design.

**Acceptance.** Normal Go builds and unprivileged tests cover decoding, API
routes, loss and shutdown. On all three rigs, check in-container attachment,
warm/cold and embedded controls, included and excluded datasets without bind
mounts, pressure, short-lived exec and PID churn. Verify TXG writer sets with
two distinct writers spanning overlapping TXGs, a shared TXG and a failed
metadata control. Compare the shipped collector with no capture and fanotify.
Check known-size and short reads and writes plus the overhead gate for bytes.

## P2 · Core wake causes and awake spans

For each waking drive, retain its last reliable standby `checked_at` and first
awake `checked_at`. Bracket the pool's wake with the earliest of each across
the waking members. Refresh the standby observation even when state stays the
same. Keep a dated standby through one unreadable check or failed
`/info` or `/drives` request if the same disk in the same pool next answers
awake within two poll intervals plus 60s. Use the dated awake check and
preserve the gap. A late member can join its sibling's wake.

- **Read.** The earliest eligible miss `first_ms`. Store `disk_read` in
  `wake_attributions.source` and name the captured actor. Cached ZPL reads
  stay in activity. A completion worker can follow a miss that was waiting
  at the last standby check. Look back up to 10s for that pool's first
  application miss. Other anonymous I/O needs continuous read coverage,
  no awake peer and no alternate vdev for this inference. Keep worker names
  in the evidence only. NFS server threads remain named workloads.
- **Write.** The earliest `spa_sync` start with kstat `nwritten > 0` for the
  same pool and TXG ID. Name the first verified application writer, using
  logical write times for the same process instance and dataset when available.
  A gap, missing writer hook or zvol makes the writer set incomplete.
  Keep the observed writer and explain the limit in the flush evidence.
  If no application writer is verified for a data flush, use logical writes to
  that pool's datasets between TXG birth and sync start, looking back up to 10s.
  With incomplete writer capture and no writer, also check for the same process
  instance reading that dataset in the last second before sync and writing
  within 10s after sync, by the first awake observation. This timing match
  needs physical validation (#649).
  Store verified writers as `txg_writer` and timing matches as `txg_candidate`.
  Order each set by first write in milliseconds. The first writer gets the wake,
  additional writers get `relation: 'tie'`, and the flush gets `relation: 'flush'`.
  Without a named writer, keep the data or metadata flush as the cause.
  Keep the cause unavailable
  if an earlier sync has no kstat confirmation. ZIL-first wakes without a
  qualifying TXG stay unresolved.

Attribute at detection with the existing wake rows, source and confidence
fields. The cause is pool-level. If loss or a missing power observation leaves
the bracket unusable, show attribution as unavailable. If rig replay finds
late evidence, retry once on the next tick. Revisit a write cause until the
probe reports its writers settled, since a writer row arrives when its call
returns. Retain ZFS, journal, SMB and
platform context for their existing uses.

Feed the existing activity-seconds and `io_sessions` pipeline. Union seconds
per identity, pool and operation across datasets and process instances. For
keep-awake contributors, use miss activity and verified writer activity at sync
time. Query their session overlap with the span from wake to next standby and
count sibling drives once per pool. Keep the initial cause distinct from later
contributors. The continuous-attribution setting controls session recording.
Reuse existing tables. Completed bytes stay outside the default activity feed.

Use one environment opt-in through P2 validation. An active eBPF collector
feeds wake attribution and sessions on that install. While fanotify is still
present, an eBPF attach failure closes partial links, reports its reason and
keeps fanotify active.

**Acceptance.** Replay first miss, cache-only, adjacent TXGs, missing writer
coverage, competing pools and awake spans in CI. Run probe-to-core replays
on all three rigs with injected power observations. Confirm read and write
causes on Justo's NAS before making eBPF the default.

## P3 · Per-drive timing and passthrough commands

After P2, build a dev image for Justo to load on one HDD that reliably sleeps.
Use a disposable dataset. Capture a cold read from standby, its warm repeat,
a buffered write followed by its TXG flush, and separate SMART and IDENTIFY
trials from known processes (`smartctl -i` and `hdparm -I`). Record normal
CHECK POWER MODE polls during a quiet control. Compare quiet intervals with
and without the suspect command to see whether it resets the idle timer. The
cold read and flush wake the test drive. The command trials may wake it or
reset its timer.

Use the capture to verify `block_rq_issue` and `block_rq_complete` pairing on
the sleeping drive, and `scsi_dispatch_cmd_start` for target and command. If
dispatch runs on a worker, verify the submission point that identifies the
issuer. Decode only the SCSI opcode and ATA passthrough fields needed for the
validated commands. Use the first eligible request issue for onset and its
successful completion for the spin-up estimate, which includes request
service time. Store per-drive timing in `wake_event_disks`. CHECK POWER MODE
continues to report drive state and spin-down. Pool causes stay at pool scope.
Show poll-time onset or unknown command attribution when the trace can't
establish more. Exclude the routine power poll from command candidates once
the quiet control verifies its effect.

**Acceptance.** The NAS capture shows the expected drive, request pairing and
cold/warm latency, and names the actual issuer in both command trials. Use
rigs for load, filtering and overhead, and replay derived cases in CI. Ship
only the timing and command paths the NAS evidence supports.

The read/write wake bracket and per-drive request timing need the NAS capture.
Keep the marker and capture request until the live cases have fixtures derived
from real captures. [#649](https://github.com/justo/spinwatch/issues/649) ·
[Capture requests](CAPTURE-REQUESTS.md) · [Validation rules](../AGENTS.md#unproven-assumptions)

Coordinate command issuer and idle-timer evidence with the existing feasibility
spike. [#404](https://github.com/justo/spinwatch/issues/404)

## P4 · Retire fanotify

Make eBPF the default and remove fanotify and the superseded code in the
inventory in the same change. Keep power monitoring running when eBPF fails
and surface attribution as unavailable. Preserve kstats, diskstats, ZFS events,
journal, SMB and platform feeds for their independent uses.

**Acceptance.** After P2 passes on all three rigs and the NAS read/write
cases pass, exercise a fresh default install on the release matrix without
attribution bind mounts. Check Events, timeline, alerts, and power monitoring
with attribution unavailable.

## Decision for Justo

**Should P4 remove per-file paths and the Events “sample path” cell?** The
value review recommends dropping both. Current KB signatures use no path
matches, and dataset, process and container name the actor. Confirm whether
the display is worth keeping before adding any path capture. `src/core/server/src/poller/attribution/knowledge/match.ts:139`,
`src/core/server/src/db/schema.sql:132`
