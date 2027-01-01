# `zpool status -LP -t` fixtures

Captured from a TrueNAS SCALE 25.10.7 guest on the VM rig (#271), zfs-2.3.9-1,
with the exact argv `hostcmd.zpoolStatusCmd` uses. Verbatim, tabs included — the
rig's pool names, serials and partitions are invented by construction, so
nothing here was sanitised.

What the rig cannot produce is a *value*: these are sparse files, so the shapes
are real and the devices are not. Rates, ETAs and byte counts in the scan lines
below are nonsense; the wording and the layout around them are not.

The `status-*` files were induced on 2026-09-21 against 3 GiB of incompressible
data written into the pools first — without it a scrub finishes in under a
second and there is no in-progress state to read. `zfs_scan_suspend_progress=1`
brakes a running scan hard enough to sample it at leisure (it is a brake, not a
freeze: progress still crept from 17.66% to 19.01% over 15s), and
`raidz_expand_max_reflow_bytes` does the same for an expansion.

Counters come from `zinject -d <member> -e corrupt -T read -f 100`, states from
`zpool offline [-f]`, and the expansion ran on a throwaway `pool3` built from
four spare vdev files so the real topology was never touched.

| File | What it pins |
|---|---|
| `status-LP-t-pool1.txt` | raidz2 + mirrored log + cache + AVAIL spare. `(untrimmed)` on every leaf including the spare, and `logs` carries a trailing TAB that `cache` and `spares` do not |
| `status-LP-t-pool2.txt` | Two-device mirror, the simplest whole-pool shape |
| `events-v.txt` | `zpool events -v`: the `TIME CLASS` header, one unindented line per event with a space-bearing timestamp, and indented `key = value` detail. Read by the probe's `zeventParser` (#227). Its header times are host-local and its `time` lines are the epoch — they differ by the rig's zone |
| `status-LP-t-boot-pool.txt` | A fresh install names its boot pool `boot-pool`, not the CORE-era `freenas-boot` every older fixture carries |
| `status-scrub-in-progress.txt` | The three-line scan paragraph with a percentage and an ETA |
| `status-scrub-finished.txt` | `scrub repaired 0B in …` — past tense, must not register as work in progress |
| `status-degraded.txt` | A DEGRADED pool with its `status:` and `action:` paragraphs, and an `OFFLINE` leaf |
| `status-spare-inuse-resilvering.txt` | A spare activated: `spare-0` nests leaves a level deeper than any other layout, and `spares` reads `INUSE     currently in use  (untrimmed)`. Braked at 0%, which is where `no estimated completion time` comes from |
| `status-resilvering.txt` | The same, mid-resilver: `(resilvering)  (untrimmed)` — two parenthesised groups on one leaf |
| `status-spare-inuse-resilvered.txt` | Resilver finished, pool still DEGRADED, spare still INUSE |
| `status-online-spare-still-attached.txt` | The member back ONLINE and the spare **not** released — a healthy pool whose raidz2 carries five leaves |
| `status-rebuild.txt` | A sequential rebuild: `resilver (mirror-0) in progress`. OpenZFS 2.3 prints no `rebuild in progress` line at all |
| `status-rebuild-finished.txt` | **Two `scan:` lines at once** — a finished scrub and a finished rebuild, tracked separately |
| `status-initializing.txt` | `(initializing)` per leaf, with no scan line of its own |
| `status-trim-active.txt`, `status-trim-suspended.txt`, `status-trim-completed.txt` | `zpool status -LP -t pool2` on the 27.0.0 GA rig (zfs-2.4.4-1), 2026-12-12 (#620). Both virtual mirror members supported discard. Captured five seconds after `zpool trim -r 1M pool2`, after `zpool trim -s pool2`, and after resuming with `zpool trim -r 1G pool2` and waiting with `zpool wait -t trim pool2`. Each state is printed per leaf. |
| `status-faulted.txt` | `zpool offline -f`, and ZED activating the spare by itself. The faulted leaf carries **unparenthesised** note text before the trim column: `FAULTED  0  0  0  external device fault  (untrimmed)` |
| `status-checksum-errors.txt` | Injected corruption, scrubbed three times: the only non-zero counter in the tree, printed abbreviated as `3.66K`, beside a `see:` line whose URL colons must read as continuation text |
| `status-expanding.txt` | Raidz expansion — its own `expand:` key, `expansion of raidz1-0 in progress`, and **whole-disk leaves** with no partition suffix |
| `status-expanded.txt` | The same finished, with `scan:` and `expand:` adjacent because `zfs_scrub_after_expand` fires a scrub on completion |
| `status-replacing-nested.txt`, `status-replacing-top-level.txt` | `zpool replace` held at 0% with `zfs_scan_suspend_progress` on a throwaway `pool4`, 25.10.7, 2026-11-23 (#310). Nested: `replacing-2` inside a three-way `mirror-0`. Top-level: `replacing-1` beside `mirror-0`, replacing a single-disk vdev, so its leaves belong to no named vdev. Whole-disk leaves |
| `status-special-dedup.txt` | A throwaway `pool3`: mirror + `dedup` + `special`. Both headers carry the trailing TAB `logs` does, and `dedup` prints **before** `special` whatever order `zpool create` named them in (#310) |
| `status-special-raidz.txt` | A throwaway `pool3` on 27.0.0 (zfs-2.4.4-1), 2026-12-31 (#488): mirror + a raidz1 `special`, which 27 allows. The vdev prints as `raidz1-1` under the `special` header. The same pool with no log vdev and `sync=always` sent its sync writes to the special vdev (`zil_special_is_slog`), and this text did not change |
| `status-scrub-paused.txt` | The same pool, after `zpool scrub -S <date> -E <date>` then `zpool scrub -p` (#488): `scrub paused since …`, with the start time on its own line. A date-range scrub reads like any other while running and when finished, and posts the same `scrub_start`/`scrub_paused`/`scrub_resume`/`scrub_finish`. The range picks blocks by birth date; it is not a schedule |
| `events-v-scrub-trim.txt` | `zpool events -v`, every event from one `zpool scrub pool1` then `zpool trim pool1`, captured 2026-10-18 (zfs-2.3.9-1), header line kept. Pins `pool` on scan events and that TRIM posts `trim_start`/`trim_finish` **per leaf vdev** (six of each), interleaved with `history_event` (#335) |
| `events-v-rebuild-resilver.txt` | `zpool events -v` from `zpool attach -s pool2` (sequential rebuild) then a plain `zpool attach` (healing resilver), 2026-10-18. `resilver_start`/`resilver_finish` carry `resilver_type = "sequential"` or `"healing"`, and ZFS **scrubs by itself** as soon as a sequential rebuild finishes (#335) |
| `events-v-scrub-trim-zfs-2.4.txt` | `zpool events -v` excerpt (by eid, no header) from `zpool scrub -w pool2` then `zpool trim -w pool2` on 27.0.0-RC.1 (zfs-2.4.4-1), 2026-10-22. The same `scrub_start`/`scrub_finish` and per-leaf `trim_start`/`trim_finish` as 2.3.9 (#335) |
| `events-v-scan-interruptions.txt`, `events-v-scan-interruptions-zfs-2.4.txt` | `zpool events -v` excerpts (by eid, no header) from one series on pool2, 2026-10-22: scrub start, `-p`, resume, `-s`; `trim -r 1M`, `-s`, resume, `-c`; a healing `zpool attach` whose new leaf was detached mid-resilver; and an `attach -s` rebuild detached mid-run. The first is 25.10.7 (zfs-2.3.9-1). The second is 27.0.0-RC.1 (zfs-2.4.4-1), read with `-H`, so a TAB follows the timestamp. Both releases post the same classes: `scrub_paused`/`scrub_resume`/`scrub_abort`, per-leaf `trim_suspend`/`trim_resume`/`trim_cancel`. A cancelled rebuild posts `resilver_finish` (`resilver_type = "sequential"`); there is no resilver abort class, and a detached healing resilver still runs to `resilver_finish`. `zpool scrub -e` with an empty error log posted nothing (#335) |
| `events-v-dropped.txt`, `events-v-dropped-zfs-2.4.txt` | Ring overflow on 25.10.7 and 27.0.0-RC.1, 2026-10-22: the event before, the `dropped 1 events` line, and the event after, verbatim from a `zpool events -f -v` whose stdout was a pipe whose reader slept for 35s, while a channel program set a user property `zfs_zevent_len_max + 700` times in one txg. The eid gaps are 774 and 588 — N counts lost cursors, not lost events. ZED misses the same burst and **doubles `zfs_zevent_len_max`** (512 → 1024) (#335) |
| `events-v-statechange.txt`, `events-v-statechange-zfs-2.4.txt` | `zpool events -v` from `zpool offline`, `online`, `offline -f`, `online`, `clear` of one leaf of `pool2`'s mirror, 2026-10-22, on 25.10.7 (zfs-2.3.9-1) and 27.0.0-RC.1 (zfs-2.4.4-1). Extracted by `eid` from a full-ring dump, so neither has a header line. Both releases post the same `resource.fs.zfs.statechange` shape — one per leaf transition, carrying `pool`, `vdev_state`, `vdev_laststate` and `vdev_path` — four in all, because `zpool online` of a FAULTED leaf posts nothing and leaves it FAULTED until `clear`. `offline -f` also starts a scrub in the same instant; on 2.4.4 the resilver `clear` starts supersedes it, so that file has a `scrub_start` with no `scrub_finish` (#339) |
| `events-v-initialize.txt` | `zpool events -v` from `zpool initialize pool2`, 2026-10-18. **No `initialize_*` class is posted** — only `history_event` with `history_internal_name = "initialize"` and `vdev=<path> activated` / `complete`, one per leaf |
| `events-v-raidz-expand.txt` | `zpool events -v` from `zpool attach pool3 raidz1-0 /dev/sdn` (a throwaway pool on the spare disks) through the scrub that follows, 2026-10-18. Expansion, like initialize, is visible only as `history_event` — `raidz vdev expansion started` / `completed` |
| `events-v-snapshot.txt` | `zpool events -v` from `zfs snapshot`, `zfs snapshot -r`, `zfs destroy`, `zfs destroy -r`, then middleware's `pool.snapshot.create`/`delete` (recursive) on a throwaway `pool1/sw338` with children `a` and `b`, three seconds apart, 2026-10-22 (#338). Snapshots post no class of their own: each is a `history_event` with `history_internal_name = "snapshot"` or `"destroy"` and the full `ds@snap` in `history_dsname`, **one per dataset** for a recursive call, all in one txg at one timestamp. No `history_who` and no `history_command` — the CLI and middleware are indistinguishable |
| `events-v-snapshot-task.txt` | `zpool events -v` from a periodic snapshot task on `pool1/sw338` (recursive, 1-hour lifetime) firing on its own schedule, with two snapshots named in its schema and two years old waiting, 2026-10-22 (#338). The run snapshots at `:00.04` and the retention prune follows within 0.2s: six `destroy` events, one txg per dataset, both expired snapshots of a dataset in the same txg |
| `events-v-snapshot-27.txt`, `events-v-snapshot-task-27.txt` | The same two series run on a TrueNAS 27.0.0-RC.1 guest (zfs-2.4.4-1), 2026-10-22 (#338): every event carries the same keys in the same order, so the shape holds across the OpenZFS 2.3 → 2.4 line |
| `status-nvme-partitioned.txt`, `status-nvme-whole.txt`, `status-mmcblk-partitioned.txt` | 25.10.7, 2026-11-25 (#277), with qemu NVMe (two controllers, two namespaces each) and SD-card disks added to the guest (`vm-up.sh` `NNVME`/`NVME_NS`/`NMMC`). Partitioned: `pool.create` mirror of `nvme0n1` + `nvme1n1`, which partitions each to `nvmeXnYp1`. Whole: `zpool create` on the raw `nvme0n2` and `nvme1n2` (kernel names; `nY` is not the nsid, see `midclt/disk-query-pools-nvme.json`). mmcblk: `pool.create` refuses `mmcblk0` ("not found in system"), so it was partitioned with `sgdisk` and pooled by hand as `mmcblk0p1`. Throwaway `pool4`/`pool5`/`pool6`, destroyed afterwards |
| `zpool-events-classes.txt` | The event classes a real fault-and-repair cycle emits, in order (#283) |

**25.04.2.6 (zfs-2.3.0-1), 2026-11-23 (#486):** a series of snapshot/destroy (CLI, recursive
and through middleware), a snapshot task run, `scrub -w` and `trim -w` on pool2, and
`offline`/`online`/`offline -f`/`online`/`clear` of one pool2 leaf gave the same classes with
the same keys as the 2.3.9 files above, and the same four `statechange`s. `zeventParser` read
all 48 events with no field missing. Not kept: it would add nothing these files do not pin.
