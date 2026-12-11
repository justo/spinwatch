# Captures owed

Every parser in `src/probe` that reads host output, what to run on the NAS to
settle its shape, and whether running it wakes a drive. Companion to
`docs/2026-09-11-unproven-assumptions.md`, which says what each one is assumed
to be and what breaks if the assumption is wrong.

**This is a live queue.** A change that lands an `UNVALIDATED(#N)` marker adds a
section here in the same commit; a capture that lands deletes one along with its
marker. `scripts/check-validation-markers.sh` fails the build on a marker whose
issue has no section here, so the two cannot drift — see the *Unproven
assumptions* section of the root `AGENTS.md`.

## Two places a capture can come from

A capture is either **from the array** — the real NAS, real platters — or **from
the VM rig** (#271), a TrueNAS guest with sparse-file-backed disks and no
hardware under them. They answer different questions and are not
interchangeable:

| | The array | The rig |
|---|---|---|
| Output *shapes* — section headers, column layout, JSON keys, wording | yes | **yes** |
| Output *values* — power states, serials, temperatures, timings | yes | **no** |
| Costs a drive spin-up | sometimes — see the wake column | never |
| Degraded / resilvering / spare-in-use states | only when one happens | **inducible on demand** |

The rig makes the whole wake column moot for anything captured there, and turns
the two hardest rows — a degraded config block and a resilvering one — from
"wait for a failure" into `zpool offline`. What it cannot do is stand in for a
drive: every row whose answer is a *value* a platter reports stays owed by the
array. A fixture derived from the rig must pin structure and never values, and
its README says which source it came from.

**Read this first:**

- **Send raw output.** Do not scrub it before sending. Column widths and field
  lengths are what these parsers key on, so a find-and-replace over a fixed-width
  table can destroy the thing under test and hand back mangled evidence.
  Sanitisation happens one step later, by hand, when the fixture is derived — see
  `src/probe/test/hostsim/testdata/README.md`. The raw sample is never committed.
- **Check the wake column** — on the array only. This is a disk-sleep monitor; a
  capture that spins the array up manufactures the very event the app exists to
  explain, and poisons whatever the timeline was showing. The two that wake
  drives are worth running deliberately, once, at a moment when the drives are
  already awake — or on the rig, where nothing spins.
- **Everything here is read-only.** Nothing below changes a setting, and nothing
  needs a write-scoped API key.

## 1. smartctl — retired (#407)

The power state no longer comes from smartctl: the probe sends CHECK POWER MODE
itself and decodes the byte (§15), so smartctl's vocabulary and exit-code
contract no longer decide anything. Captures from two vendors settled the
spelling (0xff is `ACTIVE or IDLE`), and the `UNVALIDATED(#275)` marker it carried
is gone. smartctl reads only identity, whose JSON shape the rig captured
(`testdata/smartctl/`, #356).

## 2. blkid — retired

Captured on the rig 2026-09-20 and retired with the parser in #241: pool
membership comes from `disk.query` (#231), whose capture is
`test/hostsim/testdata/midclt/disk-query-pools.json`. The partition shapes
`parentDevice` keys on are also in `testdata/zpool`: `sdX1` and `vdaN`, and since
2026-11-25 `nvmeXnYp1`, raw `nvmeXnY` and `mmcblk0p1` (#277).

## 3. Host mount table — #281, #234

| | |
|---|---|
| Source | Either — the format is the kernel's; whether `/mnt/.ix-apps` is *populated* is not |
| Wakes drives | **No** — a procfs read |
| Run as | anyone: `/proc/<pid>/mountinfo` is world-readable |

```sh
cat /proc/1/mountinfo
```

Dataset discovery reads the ZFS lines of PID 1's table directly since #234; it
used to run `zfs mount -j`, which lists the same table.

**Answered 2026-10-22** — `test/hostsim/testdata/mountinfo/`, from 25.10.7 and
27.0.0-RC.1 with Docker apps enabled, each beside the `zfs mount -j` taken at the
same moment; a test holds the table to reproducing every entry the command gave.
It settles #281 on both: `/var/db/system` is `<pool>/.system`, `/mnt/.ix-apps` is
`<pool>/ix-apps`, and the Docker data-root is a dataset of its own one level
inside it. **25.04.2.6 captured 2026-11-17** (#486) with the same three paths, so
#281's marker is gone.

## 4. journalctl — #278

| | |
|---|---|
| Source | **The array only** — the rig has no drive that ever parks, so it has no wake to span |
| Wakes drives | **No** — but the journal itself lives on the boot pool |
| Run as | root |

```sh
journalctl --since "<wake> - 5min" --until "<wake> + 5min" \
  --output json --no-pager
```

Wanted: a ten-minute window **spanning a drive wake you can point at** — pick one
off the SpinWatch timeline and capture its window. The shape matters less than
the contents: the real question is whether `daemonRe` names the daemons that
actually wake a parked drive here, and only a window with a known wake in it can
answer that.

**Partly answered 2026-10-19 on the rig** (#228) — `test/hostsim/testdata/journalctl/`
pins the record format (field names, microsecond `__REALTIME_TIMESTAMP`, the
`@cee:` sudo message) and the 25.04+ SMART-test shape. The rig guest's
`/etc/localtime` is `America/Los_Angeles`, which is why the probe moved to `@<epoch>`
bounds; those were run on both rigs on 2026-11-07 and returned the same records as
local-time bounds. What wakes a real array is still owed.

## 5. sysfs, /proc, kstat — #280

| | |
|---|---|
| Source | Mixed — the sg-handle layout is the HBA's, so that row is the array's; the rest is either |
| Wakes drives | **No** |
| Run as | root |

```sh
ls -l /sys/block/sda/device/scsi_generic/       # each monitored drive
cat /proc/spl/kstat/zfs/<pool>/txgs | head -40
cat /proc/self/mountinfo
cat /proc/<pid>/cgroup                          # a TrueNAS app, and a middlewared child
cat /proc/diskstats
```

The sg-handle path is the one with teeth: `errNoSGHandle` is a **permanent**
verdict, so if this array's HBA presents a different layout, EPC is retired for
that drive until the probe restarts.

`/proc/diskstats` carries no marker: the field offsets are documented kernel ABI
and `parseDiskstats` takes them off a length check, so an added column cannot
break it (#301). One line of real output is still worth having, since it is the
only sensor that watches the platter.

The `txgs` head is enough to settle the column header. A second capture a few
seconds later would also show how deep the ring is, which is what says whether
the 5s poll can miss a flush (#284).

**Partly answered 2026-09-20** — the kstat header, `/proc/diskstats` and four
`/proc/<pid>/cgroup` paths are in `test/hostsim/testdata/`. The cgroup capture
found a live defect: `detectRuntime` matched the substring `docker` before
checking for a systemd unit, so `docker.service` and `containerd.service` were
reported as containers. Fixed. The sg-handle layout is confirmed on virtio-scsi
but remains the array's question, since it is the HBA's. Podman and Kubernetes
paths remain unseen. A libvirt-LXC container path was captured on 27.0.0-RC.1 (#352).

## 6. TrueNAS middleware — #279

| | |
|---|---|
| Source | Either — the rig runs a real `middlewared`, so every envelope here is real |
| Wakes drives | **No** |
| Run as | the `READONLY_ADMIN` key the probe uses |

```sh
midclt call auth.me
midclt call api_key.query
midclt call systemdataset.config
midclt call pool.dataset.attachments '"tank/ix-apps"'       # expected [ENOENT], with Apps on tank (#401)
midclt call core.get_methods | head -c 2000
```

The `ix-apps` call settles the rest of `attachments.internalDataset`, which skips
what middleware's `is_internal_dataset` hides. `.system` and a plain dataset name
were confirmed on a live NAS (#405). **Answered 2026-11-07 on both rigs** for
`ix-apps` (and a child of it) and, on 25.10 with Incus configured, `.ix-virt`: each
is `[ENOENT]` to the `READONLY_ADMIN` key (`testdata/midclt/dataset-attachments-internal-*`).
`ix-applications`, which exists only on a system migrated from before 25.04, is
answered 2026-11-17 on both rigs: recreated with `zfs create`, it and its child
are `[ENOENT]` too (`testdata/midclt/dataset-attachments-ix-applications-*`). On
25.04.2.6 (2026-11-22, #486) only the child is: 25.04 filters `/ix-applications/`,
so the bare dataset answers, and the probe skips it anyway (see `internalDataset`).
`core.get_methods` is answered the same day on 25.04, 25.10 and 27 as the key: a
map keyed by name, filtered to what its roles may call, which on 25.04 omits
`core.get_methods` itself (recorded on #279, no fixture). Nothing
of #279 is left. `api_key.query` is answered the same day: a row with and without
an expiry, `expires_at` ejson `{"$date": ms}` on both trains
(`testdata/midclt/api-key-query-*`).

`auth.me`'s `roles` came back ejson-wrapped as `{"$set": [...]}` and we only
found that by being wrong about it once. The rest of the shape has had no such
correction. Each failure is a feature switching itself off quietly.

Two trains matter (25.10 and 27) but one is enough to start.

## 7. Version banners and nsenter — retired (#282)

The nsenter half landed 2026-09-20 (`test/hostsim/testdata/nsenter/`). The
openSeaChest banner, captured on the 25.04.2.6 rig 2026-11-17 (#486), showed the
unanchored scan reading the copyright year (`2014`) as the version; the parser
now anchors on `PowerControl Version:` and the marker is gone.

## 8. zpool events — #283

| | |
|---|---|
| Source | Either — and on the rig the interesting lines can be induced rather than waited for |
| Wakes drives | **No** — kernel ring |
| Run as | root |

```sh
zpool events -v | head -200
```

**Answered 2026-09-20** for the line shape —
`test/hostsim/testdata/zpool/events-v.txt`, read by the probe's `zeventParser`.

**Open — a write and the flush that commits it** (`stages/explain.ts`). A txg
flush is credited to a writer seen on the pool by the flush's first sample. That
claims the probe sees both halves of one write, and in that order. **The array
only**, since a rig disk never parks, and it **wakes a drive on purpose**: park
one pool, then write one file to it from a share or a shell and nothing else.

```sh
date +%s; echo test > /mnt/<pool>/<dataset>/spinwatch-flush-test; date +%s
```

The wake's attributions should hold the file write at or before the first
`ZFS txg sync` sample, the txg marked `flush` and the writer primary. A txg
whose first sample precedes the write means the rule misses the common case.

**Rig half answered 2026-11-18** (25.10.7, idle `pool2`, 21 single-file writes).
The flush carrying a write was always sampled after it, 2.2–9.3s later, so the
ordering holds. In half the trials the previous trial's `rm` flushed 1–1.5s
before the write: a delete is no fanotify write, so an unseen writer, and the
rule declined to credit the write, which is right on a pool that was asleep.
A `zfs snapshot` commits with `ndirty` 0; since #542 the probe records it as a `ZFS metadata sync`, which the snapshot explains. What is
left is the array's: that the first flush in the window is the one that woke it.

**Open — the tie band** (`stages/selectPrimary.ts`). A tie is an exact second.
This one wakes nothing: read the live database after a few weeks of wakes and
count how often a non-file runner-up sits 1–5s from the primary, against exact
ties. Many near-ties and few ties means the band is narrower than the sampling.

```sh
sqlite3 /path/to/spinwatch.db "SELECT p.source, r.source,
  abs(p.last_event_at - r.last_event_at) AS gap, count(*)
  FROM wake_attributions p JOIN wake_attributions r
    ON r.wake_event_id = p.wake_event_id AND r.id <> p.id
  WHERE p.is_primary = 1 AND r.confidence <> 'low'
  GROUP BY 1, 2, 3 HAVING gap <= 5 ORDER BY gap"
```

## 9. Timings — #284

Measure these on **the array**. Check whether the txg ring retains more than
one 5s poll of history under real write load using the kstat capture in §5.

`disk.query` with `extra.pools` joins them: since #231 it runs every minute
(`discovery.DefaultInterval`), so its cost is standing load on middlewared, and
it is assumed to touch no drive. Run it with a pool parked, and check the pool is
still parked afterwards — `-n standby` answers without waking it:

```sh
time midclt call disk.query '[]' '{"extra": {"pools": true}}' > /dev/null
smartctl -n standby -i /dev/sdX; echo "exit=$?"    # 2 means still in standby
```

The `GET /zfs/atime` walk (#77, `zfs.defaultAtimeTTL`) runs every ten minutes and
makes the same assumption: the rig's `/proc/diskstats` showed no reads, but on
sparse files. Same test, a pool parked, on the array:

```sh
time zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime <pool> > /dev/null
smartctl -n standby -i /dev/sdX; echo "exit=$?"    # 2 means still in standby
```

---

## 10. Scheduled-task matching — retired (#323)

Captured on both rigs (2026-11-07; cloud backup 2026-11-17, against an `rclone
serve s3` stand-in on the guest), sampling `/proc` at 20 ms with each kind scheduled
for one minute. The first process of every kind started
0–2.6 s after the minute: the scrub span, cron's command, `zfs send`/`zfs recv`
under `middlewared (ze` / `mw-zettarepl`, `rclone` in `middlewared.service`, the
`rsync` client in `middlewared.service` and its server in the SSH session. A
scheduled cloud sync is cron running `midclt call cloudsync.sync <id>`; a cloud
backup is `midclt call cloud_backup.sync <id>`, after which middleware starts
`restic` (`unlock`, `cat config`, then `backup .` in the source path) 1.2 s
(25.10.7) and 2.3 s (27.0.0-RC.1) after the minute, and 27 lists the remote with
`rclone lsjson` first. SpinWatch stored `rsync` sessions on both pools, and a
`restic` session on the source pool 3 s after the minute on both. Full argv was
not recorded. The rows are
`testdata/midclt/{rsynctask,cloudsync,cloud-backup}-query-{25.10,27}.json`.

## 13. Pool members spinning up behind a peer — #349

| | |
|---|---|
| Source | **The array** — the rig's drives never sleep |
| Wakes drives | **No** — reads SpinWatch's own database |
| Run as | anyone who can read the app's data volume |

```sh
sqlite3 /data/spinwatch.db "
  SELECT pool, woken_at - LAG(woken_at) OVER (PARTITION BY pool ORDER BY woken_at) AS gap
    FROM wake_events ORDER BY pool, woken_at"
```

Settles the bound `followedWake` uses to fold a member's spin-up into its peer's
wake (`src/core/server/src/poller/loop/index.ts`): one attribution window plus one
poll interval. Run it on rows from before that change. The small gaps are followers,
and how far they extend is the bound.

## 14. Transport classification behind an HBA — #355

| | |
|---|---|
| Source | **The array** — the rig has no HBA, so its libata capture says nothing about a firmware SATL |
| Wakes drives | **No** — cached sysfs attributes and CHECK POWER MODE |
| Run as | anyone for sysfs, root for CHECK POWER MODE |

```sh
for d in /sys/block/sd*; do echo $d $(cat $d/device/vendor) $([ -e $d/device/vpd_pg89 ] && echo pg89); done
```

Settles the `ata` rule in `drives.Classify` (`internal/drives/transport.go`): a
SATA drive behind the array's SAS HBA (mpt3sas) must print vendor `ATA` or
`pg89`. One that prints neither reads `UNSUPPORTED` and loses power-state
monitoring. Send the full listing, since a SAS drive on the same HBA is the
counter-example the rule needs.

- **Fixed-format sense**. On a drive or HBA where sg_raw prints `Fixed format`,
  send the full output of
  `sg_raw -R -vvv /dev/sdX 85 06 20 00 00 00 00 00 00 00 00 00 00 00 e5 00`
  (read-only, CHECK POWER MODE only, wakes nothing). The probe uses smartctl's
  fixed-format register offsets, which still need a capture.

## 15. CHECK POWER MODE raw sense bytes — retired (#415)

No capture is owed. If the parser read the wrong offsets, every drive would show a
wrong or unreadable state, so a mistake would be visible. The register values are
pinned by the captures in `src/probe/test/hostsim/testdata/sgraw/`.

## 16. Time from last command to standby — retired (#419)

No capture is owed. The grace in the timer-reset row (T/3 clamped to 5–20 min)
is a product tolerance rather than a claim about firmware: a drive that sleeps a
few minutes after its timer changes no guidance, so per-vendor timings would
settle nothing. The `UNVALIDATED(#419)` marker is gone.

## 17. EPC reads spaced at 2× standby never hold a drive awake — #422

| | |
|---|---|
| Source | **The array**: an **EPC-capable** drive. One that answers "EPC Settings not supported" cannot test this, and #407's HGSTs may be such drives |
| Wakes drives | **Yes, on purpose**: the test waits for the drive to sleep, and the next read wakes it. Run it on a drive that is already awake |
| Run as | root, with SpinWatch **running** |

```sh
# 1. In TrueNAS, set HDD Standby on the drive (S minutes, e.g. 30).
# 2. In SpinWatch's settings, set epc_recheck_hours to 1 (its minimum).
# 3. Raise the probe's log level to debug (POST /loglevel?level=debug) so each
#    EPC read is logged ("EPC read starting", with the device).
# 4. Stop anything else that polls the drive (netdata, smartd), then log its state.
while sleep 30; do echo "$(date +%s) $(sg_raw -R /dev/sdX 85 06 20 00 00 00 00 00 00 00 00 00 00 00 e5 00 2>&1 | grep -o 'count=0x[0-9a-f]*')"; done
```

Send the loop's log, plus the probe's log lines for that drive, over at least
two read gaps (2 × S, never under 1h). Settles `UNVALIDATED(#422)` on `readGap`
and `epcRetryFloor` (`src/probe/internal/drives/epccache.go`): the first
`count=0x0` should come within S plus one 30 s poll of the last openSeaChest run
before it. A drive that stays at 0xff across a whole gap, with no other I/O, is
being held awake by the reads, and the factor has to grow.

## 18. Remedy status facts — #439

Also capture `midclt call system.host_id` on the supported releases, before and
after a reboot/upgrade, and verify it is readable with READONLY_ADMIN. It must
stay stable for write keys and managed entry IDs to stay bound to their NAS.
This is a middleware read and does not wake drives. An unavailable ID disables
managed changes; it does not disable monitoring.

**Answered 2026-11-07 on both rigs** for the release string and `/sys/module`:
`system.info`'s `version` is the bare release (`25.10.7`, `27.0.0-RC.1`;
`testdata/midclt/system-info-*.json`), and the probe container's `/sys/module`
followed `modprobe -r drivetemp` and back exactly as the host's did
(`testdata/kmod/`). `system.host_id` answered the `READONLY_ADMIN` key on both
(`testdata/midclt/system-host-id-*.json`) and came back unchanged after a reboot of
each guest.

The boot half was timed by comparing these logs, after a reboot with the remedy
applied, with the core app's first `remedy status` row:

```sh
journalctl -b -u ix-postinit -o short-iso | tail -3   # when Post Init finished
journalctl -b -t spindown -o short-iso | head -3      # the first run's log line
```

**Boot timing answered 2026-11-07 on both rigs**, the remedy entered by hand: Post Init
logged `drivetemp unloaded` 41 s (27.0.0-RC.1) and 68 s (25.10.7) after boot, and the
SpinWatch containers started 4 s and 10 s after that, so a boot never shows core a
loaded driver.

**Still owed, on the array:**

- After undoing the remedy, `modprobe drivetemp` and confirm TrueNAS shows SATA
  disk temperatures again. The rig has no hwmon devices. Reloading it brings back
  the 5-minute temperature reads that can keep drives awake (#229), so unload it
  again afterwards if the remedy stays.
- While `alert.block_source SMART` holds, confirm the 90-minute `smartctl -x` stops:
  the wake count, or a hand-run `scsi_dispatch_cmd_start` trace. Middleware can't
  show its locks.

## 19. eBPF pool wake evidence — #649

With the opt-in dev image on a sleeping HDD, read a file from a disposable
dataset (`cat <test-file> >/dev/null`), repeat while warm, then test a buffered
write after the drive returns to standby. Keep the probe's power observations,
I/O feed, TXG samples and core wake rows for each trial. The cold read and write
flush can wake the test drive. Compare the recorded cause with the known
operation before enabling eBPF by default.

In the same trials, record how far each `txg_sync` row's `mono_us` falls from
its txg's kstat sync window before the ±1 s slack, including idle txgs, and
check that a stamp moved outside the slack gets no outcome. That settles whether
idle syncs can stop deferring the read that woke the pool. Free, wakes nothing:
compare `/io/query` with `/proc/spl/kstat/zfs/<pool>/txgs`.

The busy alert's eBPF bar (`MIN_ACTIVITY_SHARE` in `poolAppData.ts`) also needs
a controlled workload on that dataset: a continuous writer
(`while :; do date >> <test-file>; sleep 1; done`), an intermittent one (the
same loop for 20 minutes in every 2 hours), and a writer every 5 s. Run each for
12 hours with continuous attribution on, then compare the logical active seconds
with the drive's standby observations. These writers keep the drive awake.

| Validation | What to capture | Wakes a drive? |
|---|---|---|
| Runtime enhanced tracing (#649) | Toggle off → on → off on the 25.04, 25.10 and 27 rigs during cached and cold reads, buffered writes and a TXG opened before the toggle. Save the authenticated `/info` status, `/io/drain` rows and gaps, raw `txgs` kstats and `/zfs/txgs/outcomes` birth times. Compare baseline continuity, writer rows after disable, stale/duplicate writer rows and off/on workload cost. Repeat the write-wake case on the physical NAS. | The cold read and write flush can wake the test drive. |
| Likely TXG writers (#649) | With enhanced tracing off, then on, run a buffered write from a named process and a second writer on another dataset of the same pool, then a writer on another pool. Save `/io/drain` activity and `txg_writer` rows, `txg_sync` rows and `/zfs/txgs/outcomes` with `birth_ms`. Record each write-bearing TXG's sync start minus `birth_ms`, and compare the activity writers inside that window with the verified writers of the same TXG. That settles `LIKELY_WRITER_LOOKBACK_MS` in `attribution/ebpf.ts`. | The write flush can wake the test drive. |
| Late TXG writers (#649) | During a buffered write and a large single `write(2)` spanning a TXG sync, save `/io/drain` rows, `writers_settled_ms` and gaps with the matching `txg_sync` rows. Check that no `txg_writer` row for a TXG arrives once `writers_settled_ms` passes that TXG's sync start, and that each `birth_ms` precedes its TXG's first writer commit. | The write flush can wake the test drive. |

## 20. Zvol links in the probe's `/dev` — #677

| | |
|---|---|
| Source | Either: a rig with one zvol on a monitored pool |
| Wakes drives | **No** — a readdir on devtmpfs |
| Run as | root, inside the probe container |

```sh
zfs list -H -t volume -o name,volmode            # on the host, for comparison
ls -lR /dev/zvol                                 # in the probe container
```

`zfs.HasZvols` assumes every zvol a host process can write is linked under
`/dev/zvol/<pool>/` by OpenZFS's udev rule, and that the probe sees the host's
links through its `/dev` bind mount. Check that each listed zvol (other than
`volmode=none`) has a link, on 25.04, 25.10 and 27. If one is missing, its pool
reads as having no zvols and flushes there keep naming file writers.

## What happens to a sample

1. Raw output is read and discarded — not committed, not written to the tree.
2. A fixture is derived from it by hand, identifiers replaced, into
   `src/probe/test/hostsim/testdata/<tool>/`, with a README recording what it was
   captured from — **including which of the two sources**, since a rig fixture
   pins shape and may pin no value.
3. `hostsim` replays it instead of echoing an invented shape, and the parser
   tests read the same file.
4. The `UNVALIDATED(#N)` marker comes out and the issue closes.
   `scripts/check-validation-markers.sh` fails the build if a marker outlives its
   issue, so the two cannot drift.
