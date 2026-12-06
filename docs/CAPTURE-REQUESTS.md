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
cat /proc/<pid>/cgroup                          # an Incus container's init, 25.04/25.10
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
but remains the array's question, since it is the HBA's; podman and kubernetes
paths remain unseen. A libvirt-LXC container path was captured on 27.0.0-RC.1 (#352);
an Incus container's on 25.04/25.10 (`virt.instance`) has not been.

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
`test/hostsim/testdata/zpool/events-v.txt`, read by the probe's `zeventParser`. The
attribution weights in #283's other two markers are not a capture question.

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

Not a capture, a measurement, and **the array's alone** — a sparse file answers
in microseconds, so a rig timing is not a slow answer's floor, it is noise.
Whenever any of the above is run there, `time` it. Every timeout, poll interval
and backoff in the probe was reasoned about and none was measured;
`openSeaChest --showEPCSettings` is the one whose real cost matters most.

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

## 11. Pool members napping in step — #331

| | |
|---|---|
| Source | **The array** — the rig's drives never sleep |
| Wakes drives | **No** — reads SpinWatch's own database |
| Run as | anyone who can read the app's data volume |

With every drive correctly configured, count each member's naps over the last week:

```sh
sqlite3 /data/spinwatch.db "
  SELECT pm.pool, pm.device, COUNT(*) AS naps FROM (
    SELECT disk_id, tier, recorded_at, LAG(tier) OVER (PARTITION BY disk_id ORDER BY recorded_at) AS prev
      FROM disk_states) s
  JOIN pool_memberships pm ON pm.disk_id = s.disk_id AND pm.left_at IS NULL
  WHERE s.tier = 'sleep' AND (s.prev IS NULL OR s.prev <> 'sleep') AND s.recorded_at > unixepoch() - 7 * 86400
  GROUP BY pm.pool, pm.device ORDER BY pm.pool, pm.device"
```

Settles whether `pool_member_not_sleeping` can treat a pool-mate's naps as every
member's opportunity (`src/core/server/src/poller/alerts/rules/poolMemberNotSleeping.ts`),
mirrors especially. A member at zero beside peers in double figures is the false
positive that rule would raise.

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
| Wakes drives | **No** — sysfs attributes the kernel cached at scan time |
| Run as | anyone |

```sh
for d in /sys/block/sd*; do echo $d $(cat $d/device/vendor) $([ -e $d/device/vpd_pg89 ] && echo pg89); done
```

Settles the `ata` rule in `drives.Classify` (`internal/drives/transport.go`): a
SATA drive behind the array's SAS HBA (mpt3sas) must print vendor `ATA` or
`pg89`. One that prints neither reads `UNSUPPORTED` and loses power-state
monitoring. Closes the marker on #355; send the full listing, since a SAS drive
on the same HBA is the counter-example the rule needs.

## 15. CHECK POWER MODE bytes not yet seen — #415

| | |
|---|---|
| Source | **The array** — QEMU answers 0xff whatever happens |
| Wakes drives | **Forcing a state does**: `--transitionPower` moves the drive, and `standby_y` spins it down. The read itself (`sg_raw` CHECK POWER MODE) wakes nothing |
| Run as | root |

```sh
# Force the state, then read the byte straight away: forced states did not hold long.
openSeaChest_PowerControl -d /dev/sgN --transitionPower standby_y
sg_raw -R /dev/sdX 85 06 20 00 00 00 00 00 00 00 00 00 00 00 e5 00
```

`-R` opens the device read-only, as the probe does. Settles the
`UNVALIDATED(#415)` rows of `drives.powerModes`
(`internal/drives/powermode.go`). Send sg_raw's whole output each time, and
smartctl's `power_mode` read at the same moment if the drive holds the state:

- **0x01 STANDBY_Y** needs an EPC drive whose `--showEPCSettings` table has a
  Standby Y row. The IronWolf Pro 18TB does not: it lists Idle A/B/C and Standby Z only.
- **0x80 IDLE** needs a non-EPC model that reports plain idle separately. The
  HGST Deskstar NAS 4TB does not: after IDLE IMMEDIATE (`e1` in place of `e5`)
  it still answered 0xff, four times at 0.25s intervals.
- **0x40 / 0x41** (NV-cache power mode, obsolete since ACS-3) need a drive old
  enough to have it. They are the least likely to ever appear.
- **Fixed-format sense**: any drive or HBA where sg_raw prints `Fixed format`
  rather than `Descriptor format` for this command. That shape is read the way
  smartctl reads it, and has never been seen.
- **A raw hex dump** of any reply (`sg_raw -R -vvv`), so one fixture pins the
  sense bytes themselves rather than the fields sg_raw decodes from them.

The captured replies and their provenance are in
`src/probe/test/hostsim/testdata/sgraw/`. #415 stays open until these land.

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

The lapse grace (`LAPSE_GRACE_SECONDS` in core's `remedies/spindown/status.ts`,
also `UNVALIDATED(#439)`) assumes the hourly run unloads a reloaded driver within
the hour, and that a boot's Post Init runs before the grace matters. On the rig,
with the remedy applied, reboot and compare:

```sh
journalctl -b -u ix-postinit -o short-iso | tail -3   # when Post Init finished
journalctl -b -t spindown -o short-iso | head -3      # the first run's log line
```

against the core app's first `remedy status` row after the boot. Running it
reboots the guest; on the array it would spin every drive up.

**Boot half answered 2026-11-07 on both rigs**, the remedy entered by hand: Post Init
logged `drivetemp unloaded` 41 s (27.0.0-RC.1) and 68 s (25.10.7) after boot, and the
SpinWatch containers started 4 s and 10 s after that, so a boot never shows core a
loaded driver. **Left:** the hourly half, a reload seen mid-uptime and unloaded by the
next cron run, which takes an hour to watch.

## 19. restic's argv for a scheduled Cloud Backup — #545

| | |
|---|---|
| Source | **The rig**: the argv is middleware's, and no platter is involved |
| Wakes drives | **No** on the rig. On the array a scheduled backup *is* the wake |
| Run as | root on the guest |

Schedule a Cloud Backup one minute out (an `rclone serve s3` stand-in on the guest
works, as in §10), then sample every restic process's argv as it runs:

```sh
while :; do for p in $(pgrep -x restic); do tr '\0' ' ' < /proc/$p/cmdline; echo; done; sleep 0.02; done | awk '!seen[$0]++'
```

Settles whether `unlock`, `cat config` and `backup` carry `--json -r`, which the
`task-run` signature in `knowledge/programs/platform/restic.ts` keys on. Send each
line; the repository URL can be replaced with a placeholder.

## 20. A jobs seed lists every running job — #551

| | |
|---|---|
| Source | **The rig**: job visibility is middleware's, and no platter is involved |
| Wakes drives | **No** |
| Run as | the probe's `READONLY_ADMIN` key, over the API (not root's `midclt`, which sees every job) |

Start a replication or cloud sync that runs for over a minute (`replication.run` and
`cloudsync.sync` are the two kinds a `READONLY_ADMIN` key can see, #237). While it
runs, call `core.get_jobs` with `[["method","in",["replication.run","cloudsync.sync"]]]`
over `wss://<rig>/api/current`, authenticated with the probe's key, and send the
answer. The job must be listed and `RUNNING`. That is what `jobs.Store.Seeded`
relies on when it marks an unlisted job `LOST` on each reconnect.

## 21. Background work that writes metadata-only txgs — #595

`causes/txg.ts` names a committed txg that writes with `ndirty` 0 a `ZFS metadata
sync`. The rig showed that snapshots, dataset changes and scrubs write such txgs.
The array capture can identify which background ZFS work produces the same pattern.
Use **the array**, on a pool that is asleep. **The loop wakes
nothing** (procfs and the in-memory zevent ring). **`zpool history` may wake the
array**, since the history object is on the pool: run it afterwards, once the
drives are awake anyway.

```sh
P=<pool>; seen=$(awk 'NR>1&&$3=="C"{t=$1} END{print t}' /proc/spl/kstat/zfs/$P/txgs)
zpool events -f -v $P > events-$P.txt &
while :; do
  awk -v s=$seen -v t=$(date +%s) 'NR>1&&$3=="C"{if($1>s&&$4==0&&$6>0)print t,$1,$6; if($1>m)m=$1} END{print "seen",m}' \
    /proc/spl/kstat/zfs/$P/txgs > /tmp/t595
  grep -v '^seen' /tmp/t595; seen=$(awk '/^seen/{print $2}' /tmp/t595); sleep 5
done
```

Leave it a day, then send its output with `events-$P.txt` and, once the drives
are awake, `zpool history -il $P` for the same hours. Look for flushes with no
command or event nearby to investigate as possible background work.

## 22. `zpool status -t` during a trim — #620

| | |
|---|---|
| Source | **The rig** — a trim can be started on demand |
| Wakes drives | **No** on the rig. On the array a trim is disk I/O by definition |
| Run as | root |

The probe always runs `zpool status -LP -t`, and `parseScanState` matches an
active trim by `trimmed, started at`, the wording in the OpenZFS source. Capture
it running, suspended and finished:

```sh
zpool trim -r 1M pool2; sleep 5; zpool status -LP -t pool2
zpool trim -s pool2; zpool status -LP -t pool2
zpool trim pool2; zpool wait -t trim pool2; zpool status -LP -t pool2
```

Only leaves that support TRIM print the annotation, so the rig's virtual disks
may need discard enabled.

## 23. fanotify queue under a directory walk — #620

| | |
|---|---|
| Source | A representative watched ZFS tree. Use the rig to rehearse and a busy HDD pool to measure production load. |
| Wakes drives | **Yes** — the walk reads directory entries. Run it on a pool whose wake is acceptable. |
| Run as | root |

`markEvents` adds `FAN_ONDIR` (#613), so every `readdir` now posts a `FAN_ACCESS`
on the directory. If event delivery outpaces the probe, the kernel discards
events and the probe increments `queue_overflows`. On the NAS, set
`probe_container` to the running probe container and use a path on a watched pool:

```sh
socket_dir=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/spinwatch"}}{{.Source}}{{end}}{{end}}' "$probe_container")
curl -fsS --unix-socket "$socket_dir/probe.sock" http://probe/metrics
time find /mnt/pool2 -type d -printf '.' | wc -c
curl -fsS --unix-socket "$socket_dir/probe.sock" http://probe/metrics
```

Record the directory count, elapsed time, and any change in `queue_overflows`
and `dropped_events`. A rise in `queue_overflows` calls for measuring the
kernel queue drain rate and per-event work. Listing batching happens after the
kernel queue and only limits entries written to the probe buffer.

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
